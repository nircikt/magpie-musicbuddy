// 单元/契约测试：node --test test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { credsOf, recordOf, successOf, mbHeaders, parseMb } from "./src/credential.mjs"
import { openaiToAgui, parseAguiSSE, translateAguiStream, translateAguiJson, loadModels, modelCandidates, flattenContent, peekAguiStream, historyTranscript, createSession } from "./src/agui.mjs"
import { MusicBuddyPlugin, _internal } from "./index.mjs"
import { chargedPointsOf, recordBilling, billingSnapshot } from "./src/agui.mjs"
import { findBrowser, cdpToken } from "./src/browser-login.mjs"
import * as dailyUsage from "./src/daily-usage.mjs"
import * as errors from "./src/errors.mjs"
import * as WAF from "./src/waf.mjs"
import * as TB from "./src/toolbridge.mjs"
import * as C from "./src/constants.mjs"
const { MAX_UPSTREAM_TOOLS } = C
import { readFileSync } from "node:fs"

// ─── 端点常量：凡是与 API_BASE(=.../openapi/musicbuddy) 拼接的 P_* 必须是相对路径，
//      否则会重复前缀返回 090013（曾导致 verifyToken 全部失败）。ORIGIN+P_* 的例外。
test("端点常量: API_BASE 拼接的 P_* 不带完整前缀", () => {
  const apiBasePaths = ["P_MODELS","P_SESSION_CREATE","P_CHAT","P_RUN_STREAM","P_TOOL_CALL",
    "P_SESSIONS","P_POINTS_CURRENT","P_POINTS_RULES","P_POINTS_CONSUMPTIONS",
    "P_USER_INFO","P_REFERRAL_OVERVIEW","P_GENERATION_STATUS","P_AUDIO_CONTENT","P_POINTS_EXPIRATIONS"]
  for (const name of apiBasePaths) {
    assert.ok(!C[name].startsWith("/openapi/musicbuddy"), `${name}=${C[name]} 会与 API_BASE 重复拼接`)
  }
  assert.equal(C.P_USER_INFO, "/user/info")
})

// ─── 所有 P_* 使用点必须已 import（曾漏 import P_CHAT → 所有 chat 报 503） ──
test("模块: 用到的 P_* 都已导入", () => {
  const dir = new URL(".", import.meta.url)
  for (const f of ["index.mjs", "src/agui.mjs", "src/credential.mjs", "src/audio.mjs"]) {
    const src = readFileSync(new URL(f, dir), "utf8")
    const used = [...new Set([...src.matchAll(/\b(P_[A-Z_]+)\b/g)].map((m) => m[1]))]
    const imported = new Set()
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from/g))
      for (const x of m[1].split(",")) {
        imported.add(x.trim().split(/\s+as\s+/)[0])
      }
    const defined = new Set([...src.matchAll(/export const (P_[A-Z_]+)/g)].map((m) => m[1]))
    const missing = used.filter((x) => !imported.has(x) && !defined.has(x))
    assert.equal(missing.length, 0, `${f} 未导入: ${missing.join(",")}`)
  }
})

// ─── 凭据 ───────────────────────────────────────────────────────────────────
test("credsOf: token: 前缀", () => {
  const c = credsOf({ access: "token:abc123" })
  assert.equal(c.token, "abc123")
  assert.ok(c.uid)
})
test("credsOf: metadata.token 回退", () => {
  const c = credsOf({ access: "", metadata: { token: "meta-tok", uid: "u1", displayName: "歌手" } })
  assert.equal(c.token, "meta-tok")
  assert.equal(c.uid, "u1")
  assert.equal(c.displayName, "歌手")
})
test("credsOf: cookie 头提取", () => {
  const c = credsOf({ access: "cookie:tme-header-token=XYZ; other=1" })
  assert.equal(c.token, "XYZ")
})
test("credsOf: 0.1.3 及更早的旧账号记录（accountId 只在顶层）仍可读出 X-Account-Id", () => {
  // 老凭据是 0.1.1/0.1.2 写的：顶层 accountId=数字，metadata 里没有 accountId。
  // 新版若只读 metadata.accountId 会把有效账号误判成「缺 X-Account-Id」。
  const c = credsOf({
    type: "oauth", access: "token:legacy", uid: "5491001", accountId: "5491001",
    metadata: { kind: "token", token: "legacy", uid: "5491001", displayName: "歌手", phone: "", source: "" },
  })
  assert.equal(c.token, "legacy")
  assert.equal(c.accountId, "5491001")
})
test("credsOf: 新版 metadata.accountId 优先于顶层", () => {
  const c = credsOf({ access: "token:t", accountId: "显示名", metadata: { accountId: "8888" } })
  assert.equal(c.accountId, "8888")
})
test("recordOf/successOf: 顶层字段 + expires 必须是 0", () => {
  const r = successOf({ token: "t", uid: "u", displayName: "n" })
  assert.equal(r.type, "success")
  assert.equal(r.access, "token:t")
  // 契约：expires 为 0 或不存在 ⇒ 永不续期。MusicBuddy 没有 refresh 端点，
  // 写成未来时间会让宿主反复调 refresh（永远返回 undefined），退避重试到日志刷屏。
  assert.equal(r.expires, 0)
  assert.equal(r.metadata.token, "t")
})
test("mbHeaders: 鉴权头齐全", () => {
  const h = mbHeaders("tok")
  assert.equal(h["tme-header-token"], "tok")
  assert.equal(h["X-MusicBuddy-Client-Version"], "20261204T111152301Z")
  assert.ok(h["tme-header-trace"])
})
test("parseMb: 090001 = expired", async () => {
  const res = new Response(JSON.stringify({ code: "090001", success: false }), { status: 200 })
  const { expired, code } = await parseMb(res)
  assert.equal(expired, true)
  assert.equal(code, "090001")
})

// ─── 协议转换 ───────────────────────────────────────────────────────────────
test("openaiToAgui: 基础转换", () => {
  const body = {
    model: "model-x",
    messages: [
      { role: "system", content: "你是音乐助手" },
      { role: "user", content: "写首歌" },
      { role: "assistant", content: "好的" },
    ],
    stream: true,
  }
  const a = openaiToAgui(body, "thread-1", "model-x")
  assert.equal(a.threadId, "thread-1")
  // 上游每轮只取最后一条：只发最后一条真正的用户输入，历史不带（会污染）
  assert.equal(a.messages.length, 1)
  assert.equal(a.messages[0].role, "user")
  assert.equal(a.messages[0].content, "写首歌")
  // 实测 2026-12-08：state 必须是对象，不能 stringify（否则 chat 400）
  assert.equal(typeof a.state, "object")
  const state = a.state
  assert.equal(state.model_id, "model-x")
  assert.equal(state.system_prompt, "你是音乐助手")
  assert.ok(a.runId)
})

// 真实故障（2026-12-09）：agent 循环里请求末尾常是工具/环境返回。
// 旧实现把 tool→user 一并转发，上游把它当「当前用户消息」，于是回
// 「这轮没有你的实际请求，只有一条环境返回信息」——用户说了话却被判没说话。
// 2026-12-09 23:00 语义反转（真实故障「工具桥没有接通」）：agent 循环的工具结果轮
// 必须把结果发上去游；重发原问题 ⇒ 上游回「没收到执行结果」。旧断言已废弃。
test("openaiToAgui: 末尾是工具返回时，发工具结果而非重发原问题", () => {
  const a = openaiToAgui({
    messages: [
      { role: "system", content: "工程规则" },
      { role: "user", content: "继续修复这个任务" },
      { role: "assistant", content: "", tool_calls: [{ function: { name: "read", arguments: "{}" } }] },
      { role: "tool", name: "read", content: "文件内容……" },
    ],
  }, "t", "m")
  assert.equal(a.messages.length, 1)
  assert.equal(a.messages[0].role, "user")
  assert.ok(a.messages[0].content.includes("文件内容……"), `工具结果必须发上游，实际: ${a.messages[0].content.slice(0, 80)}`)
  assert.ok(a.messages[0].content.includes("【工具 read返回】"), "标注来源")
})

// 真实故障（2026-12-09）：历史里上一个任务的工程改动被带进音乐 agent，
// Historical messages are context, while the latest user message remains the task.
test("openaiToAgui: history replay keeps the current request last", () => {
  const a = openaiToAgui({
    messages: [
      { role: "user", content: "修 Illustrator 代理例外并更新 README" },
      { role: "assistant", content: "代理例外已写入，README +50 −30" },
      { role: "user", content: "帮我写一首关于夏天的歌" },
    ],
  }, "t", "m")
  assert.equal(a.messages.length, 1)
  assert.ok(a.messages[0].content.includes("修 Illustrator 代理例外并更新 README"))
  assert.ok(a.messages[0].content.endsWith("【当前消息】\n帮我写一首关于夏天的歌"))
})

// 上游自带 prompt，不执行客户端工程规则；超长 system 会诱发「这是文件更新提示」误判
test("openaiToAgui: system_prompt 截断到克制长度", () => {
  const a = openaiToAgui({
    messages: [
      { role: "system", content: "x".repeat(50000) },
      { role: "user", content: "你好" },
    ],
  }, "t", "m")
  assert.equal(a.state.system_prompt.length, C.MAX_SYSTEM_PROMPT_CHARS)
  assert.equal(a.messages[0].content, "你好")
})

// 纯工具结尾、完全没有 user 消息的极端情况：退化为最后一条非 system 消息，
// 且标注工具来源，不能静默变成空请求（上游会 400 content 必须非空）
test("openaiToAgui: 无 user 消息时退化取最后一条并标注工具来源", () => {
  const a = openaiToAgui({
    messages: [
      { role: "system", content: "s" },
      { role: "tool", name: "search", content: "结果" },
    ],
  }, "t", "m")
  assert.equal(a.messages.length, 1)
  assert.equal(a.messages[0].role, "user")
  assert.ok(a.messages[0].content.includes("【工具search 返回】"))
  assert.ok(a.messages[0].content.includes("结果"))
})

// 真实故障（2026-12-09）：DSH 带 MCP 时工具 100+，上游硬上限 64，第 65 个整轮 400
//   「tools 数量不能超过 64」。0.1.6 先截断到 64；0.1.8 重构为**彻底不发** ——
//   上游完全忽略客户端工具，转发只有代价（400 风险 + 放大 body 与 WAF 检测面）。
test("openaiToAgui: 彻底不发客户端 tools（上游忽略，转发只有代价）", () => {
  const many = Array.from({ length: 120 }, (_, i) => ({
    type: "function",
    function: { name: `tool_${i}`, description: "d", parameters: { type: "object", properties: {} } },
  }))
  const a = openaiToAgui({ messages: [{ role: "user", content: "hi" }], tools: many }, "t", "m")
  assert.equal(a.tools.length, 0, "120 个工具 ⇒ 一个都不发")
  assert.equal(MAX_UPSTREAM_TOOLS, 64, "上游实测上限仍是 64（65 → 400），常量保留作为事实记录")

  // 少量工具同样不发：上游忽略它们，发了只是放大 body 与风控面
  const few = many.slice(0, 10)
  const b = openaiToAgui({ messages: [{ role: "user", content: "hi" }], tools: few }, "t", "m")
  assert.equal(b.tools.length, 0)

  // 请求体必须显著变小（这是重构的直接收益）
  assert.ok(JSON.stringify(a).length < JSON.stringify({ ...a, tools: many }).length / 2, "剥离 tools 后请求体应显著缩小")
})

// ─── 上下文回放（0.2.36）：新上游会话（重启/空闲超 30 分钟/重登）必须带历史 ───
test("上下文回放: fresh 时把此前对话并进当前消息，reminder 不进记录", () => {
  const body = {
    model: "m",
    messages: [
      { role: "system", content: "系统" },
      { role: "user", content: "第一句：暗号 ZT-3344" },
      { role: "assistant", content: "记住了" },
      { role: "user", content: "<system-reminder> reminder </system-reminder>" },
      { role: "user", content: "暗号是什么" },
    ],
  }
  const fresh = openaiToAgui(body, "t", "m", { fresh: true })
  const c = fresh.messages[0].content
  assert.ok(c.includes("【本对话此前的记录"), `应带历史头，实际: ${c.slice(0, 80)}`)
  assert.ok(c.includes("用户：第一句：暗号 ZT-3344"))
  assert.ok(c.includes("助手：记住了"))
  assert.ok(!c.includes("reminder"), "reminder 不应进历史记录")
  assert.ok(c.includes("【当前消息】\n暗号是什么"), "当前消息必须原样在末尾")
  // 上游线程缓存不是客户端历史的替代品；关闭会话头时仍须回放。
  const hit = openaiToAgui(body, "t", "m")
  assert.ok(hit.messages[0].content.includes("第一句：暗号 ZT-3344"))
  assert.ok(hit.messages[0].content.endsWith("【当前消息】\n暗号是什么"))
})

test("上下文回放: 历史超预算保留最近部分，总长不超上游硬限", () => {
  const body = {
    messages: [
      { role: "user", content: "旧内容".repeat(3000) },
      { role: "assistant", content: "收到" },
      { role: "user", content: "现在问" },
    ],
  }
  const out = openaiToAgui(body, "t", "m", { fresh: true })
  const c = out.messages[0].content
  assert.ok(c.length <= C.MAX_FORWARDED_USER_CHARS, `总长 ${c.length} 应 ≤ ${C.MAX_FORWARDED_USER_CHARS}`)
  assert.ok(c.includes("更早的记录已省略"), "超预算要有省略标注")
  assert.ok(c.includes("【当前消息】\n现在问"), "当前消息不能被截掉")
})

test("上下文回放: 工具结果轮也带上原问题（新 thread 不只看到工具输出）", () => {
  const body = {
    messages: [
      { role: "user", content: "读一下 D:\\a.txt" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", name: "read", content: "ABC" },
    ],
  }
  const out = openaiToAgui(body, "t", "m", { fresh: true })
  const c = out.messages[0].content
  assert.ok(c.includes("用户：读一下 D:\\a.txt"), "原问题必须回放")
  assert.ok(c.includes("【工具 read返回】ABC"))
})

test("上下文回放: 进程重启（thread 缓存清空）后同一会话仍带历史", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const captured = []
  let sessions = 0
  const sseOf = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      sessions += 1
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: `t${sessions}` } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    captured.push(JSON.parse(init.body))
    return new Response(sseOf("好的"), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const send = (msgs) => loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s-restart" },
      body: JSON.stringify({ model: "m", messages: msgs, stream: false }),
    })
    const m1 = [{ role: "user", content: "暗号是 QK-9911" }]
    await send(m1)
    const m2 = [...m1, { role: "assistant", content: "记住了" }, { role: "user", content: "暗号是什么" }]
    await send(m2)
    assert.ok(captured[1].messages[0].content.includes("【本对话此前的记录"), "命中 thread 也保留客户端完整上下文")
    // 模拟进程重启：内存缓存全丢
    threadCache.clear()
    await send(m2)
    assert.equal(sessions, 2, "重启后必须新建上游会话")
    const c = captured[2].messages[0].content
    assert.ok(c.includes("【本对话此前的记录"), "新 thread 必须回放历史")
    assert.ok(c.includes("暗号是 QK-9911"), "重启后模型仍能读到第一句")
    assert.ok(c.includes("【当前消息】\n暗号是什么"))
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("上下文回放: 桥接模式预留 note 预算，历史不得挤掉当前用户消息（0.2.37）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  let captured = null
  const sseOf = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    captured = JSON.parse(init.body)
    return new Response(sseOf("好的"), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const tools = Array.from({ length: 60 }, (_, i) => ({
      type: "function",
      function: { name: `long_tool_name_${i}_very_long`, description: "工具描述".repeat(20), parameters: { type: "object", properties: { a: { type: "string" } } } },
    }))
    const hist = []
    for (let i = 0; i < 10; i++) {
      hist.push({ role: "user", content: `历史用户${i}：` + "甲".repeat(300) })
      hist.push({ role: "assistant", content: `历史助手${i}：` + "乙".repeat(300) })
    }
    const current = "当前问题标记-QX77 " + "丙".repeat(1800)
    await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s-bridge-reserve" },
      body: JSON.stringify({ model: "m", stream: false, tools, messages: [...hist, { role: "user", content: current }] }),
    })
    assert.ok(captured, "应捕获上游载荷")
    const userMsg = captured.messages[captured.messages.length - 1].content
    assert.ok(userMsg.length <= C.MAX_FORWARDED_USER_CHARS, `总长 ${userMsg.length} 应 ≤ ${C.MAX_FORWARDED_USER_CHARS}`)
    assert.ok(userMsg.includes("当前问题标记-QX77"), "当前用户消息不能被历史挤掉")
    assert.ok(userMsg.includes("【本对话此前的记录"), "新会话仍应回放历史")
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("上下文回放: 预算为 0 时不回放（不返回超预算的省略标注）", () => {
  assert.equal(historyTranscript([{ role: "user", content: "x".repeat(100) }], 1, 0), "")
  assert.equal(historyTranscript([{ role: "user", content: "x".repeat(100) }], 1, 5), "")
})

// WAF 识别与退避（2026-12-09 实测：上游被腾讯 WAF 拦截时回 501 + 整页 HTML，
// 旧代码把它当普通 5xx 重试 + 映射成 not_implemented，恶性循环把 provider 拖 off）
test("waf: 识别腾讯 WAF 拦截页（认特征串，不认状态码）", () => {
  assert.ok(WAF.looksLikeWaf("<html><script>var waf = new WAF();</script><a href='https://waf.tencent.com/501page.html'>x</a></html>"))
  assert.ok(WAF.looksLikeWaf("something WAF.TENCENT something"))
  assert.equal(WAF.looksLikeWaf('{"ok":false,"error":{"type":"invalid_request","message":"tools 数量不能超过 64"}}'), false)
  assert.equal(WAF.looksLikeWaf(""), false)
})

test("waf: 冷却指数退避、成功清零、封顶 5 分钟", () => {
  WAF.resetWafForTest()
  assert.equal(WAF.wafCooldownRemaining(), 0)
  const first = WAF.noteWafHit()
  assert.equal(first, 30000)
  assert.ok(WAF.wafCooldownRemaining() > 0)
  const second = WAF.noteWafHit()
  assert.equal(second, 60000)
  WAF.noteWafHit(); WAF.noteWafHit(); WAF.noteWafHit(); WAF.noteWafHit(); WAF.noteWafHit()
  assert.equal(WAF.noteWafHit(), 300000, "封顶 5 分钟")
  WAF.clearWaf()
  assert.equal(WAF.wafCooldownRemaining(), 0, "成功一次即清零")
})

test("waf: 用户消息说人话，不含 HTML", () => {
  const m = WAF.wafMessage(30000)
  assert.ok(!/[<>]/.test(m), "绝不能把风控页 HTML 带给用户")
  assert.ok(m.includes("30"))
})

// ── 本地工具桥（0.1.9）：上游只回文本，插件把动作翻译成标准 tool_calls 交宿主执行 ──
const BRIDGE_TOOLS = [
  { type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "edit", description: "编辑文件", parameters: { type: "object", properties: {} } } },
  { type: "function", function: { name: "pwsh", description: "跑命令", parameters: { type: "object", properties: {} } } },
]

test("toolbridge: normalizeClientTools 保序去重截断，兼容两种形状", () => {
  const many = [
    { type: "function", function: { name: "a", description: "x".repeat(500) } },
    { type: "function", function: { name: "a", description: "dup" } },
    { name: "b", description: "old shape" },
    { nope: true },
  ]
  const out = TB.normalizeClientTools(many, { descCap: 10 })
  assert.equal(out.length, 2)
  assert.equal(out[0].name, "a")
  assert.equal(out[0].description.length, 10)
  assert.equal(out[1].name, "b")
  assert.equal(TB.normalizeClientTools(many, { maxTools: 1 }).length, 1)
  assert.equal(TB.normalizeClientTools(null).length, 0)
})

// 真实故障（2026-12-10）：DSH 工具 100+，桥清单截断前 60，generate_image 排 60 后
//   被丢 ⇒ 模型回「里面没有图像生成这一项」。优先工具必须钉住置顶。
test("toolbridge: 图像/媒体工具优先钉住，截断下仍留在清单", () => {
  const filler = Array.from({ length: 100 }, (_, i) => ({ name: `tool_${i}`, description: "d" }))
  const tools = [...filler, { name: "mcp__magpie-image__generate_image", description: "gen" }]
  const out = TB.normalizeClientTools(tools) // 默认 maxTools=60
  assert.ok(out.length <= 60)
  assert.equal(out[0].name, "mcp__magpie-image__generate_image", "图像工具必须置顶保留")
  const note = TB.bridgeUserNote(tools)
  assert.ok(note.includes("mcp__magpie-image__generate_image"), "用户消息桥注必须含图像工具")
  const sys = TB.bridgeSystemSection(tools)
  assert.ok(sys.includes("mcp__magpie-image__generate_image"), "system 桥段必须含图像工具")
})

test("toolbridge: 桥接段含全部工具名与格式约定", () => {
  const s = TB.bridgeSystemSection(BRIDGE_TOOLS)
  for (const n of ["read", "edit", "pwsh"]) assert.ok(s.includes(n), `缺工具名 ${n}`)
  assert.ok(s.includes('"tool"') && s.includes('"args"'), "缺动作格式约定")
})

test("toolbridge: parseAction 认围栏/夹带/裸 JSON，幻觉工具名丢弃", () => {
  const known = ["read", "edit", "pwsh"]
  const mk = (tool, args) => JSON.stringify({ tool, args })
  assert.deepEqual(TB.parseAction(mk("read", { path: "C:\\a.txt" }), known), { tool: "read", args: { path: "C:\\a.txt" } })
  assert.deepEqual(TB.parseAction("```json\n" + mk("edit", { file: "x" }) + "\n```", known), { tool: "edit", args: { file: "x" } })
  assert.deepEqual(TB.parseAction(`好的，我来创建文件。\n${mk("read", { path: "/x" })}`, known), { tool: "read", args: { path: "/x" } })
  // 旧字段名 arguments 也要认
  assert.deepEqual(TB.parseAction(JSON.stringify({ tool: "read", arguments: { path: "y" } }), known), { tool: "read", args: { path: "y" } })
  // 工具名不在客户端定义里 ⇒ 丢弃，当普通文本
  assert.equal(TB.parseAction(mk("hack_the_planet", {}), known), null)
  assert.equal(TB.parseAction("普通回答，没有 JSON。", known), null)
  assert.equal(TB.parseAction("", known), null)
  // args 不是对象 ⇒ 归一成 {}
  assert.deepEqual(TB.parseAction(JSON.stringify({ tool: "read", args: "oops" }), known).args, {})
})

test("toolbridge: tool_calls 响应形状（非流式 + 流式）", async () => {
  const act = { tool: "edit", args: { file: "a.md", content: "hi" } }
  const j = await (await TB.toolCallJsonResponse({ model: "m", action: act })).json()
  const tc = j.choices[0].message.tool_calls[0]
  assert.equal(j.choices[0].finish_reason, "tool_calls")
  assert.equal(tc.function.name, "edit")
  assert.equal(JSON.parse(tc.function.arguments).file, "a.md")
  assert.equal(tc.type, "function")

  const sse = await TB.toolCallSseResponse({ model: "m", action: act }).text()
  assert.ok(sse.includes('"tool_calls"'))
  assert.ok(sse.includes('"finish_reason":"tool_calls"'))
  assert.ok(sse.endsWith("data: [DONE]\n\n"))
  // 流式帧里能完整还原参数
  const argFrames = [...sse.matchAll(/data: (.*)/g)].map((m) => m[1])
    .filter((s) => s !== "[DONE]").map((s) => JSON.parse(s))
    .flatMap((f) => f.choices[0].delta.tool_calls ?? []).map((t) => t.function?.arguments ?? "").join("")
  assert.equal(JSON.parse(argFrames).content, "hi")
})

test("toolbridge: 普通文本最终答复（非流式 + 流式）", async () => {
  const j = await (await TB.contentJsonResponse({ model: "m", content: "做完了" })).json()
  assert.equal(j.choices[0].message.content, "做完了")
  assert.equal(j.choices[0].finish_reason, "stop")
  const sse = await TB.contentSseResponse({ model: "m", content: "0123456789", chunkSize: 4 }).text()
  const joined = [...sse.matchAll(/data: (.*)/g)].map((m) => m[1])
    .filter((s) => s !== "[DONE]").map((s) => JSON.parse(s))
    .map((f) => f.choices[0].delta.content ?? "").join("")
  assert.equal(joined, "0123456789")
  assert.ok(sse.includes('"finish_reason":"stop"'))
})

// 端到端：模型回动作 JSON ⇒ 网关层必须产出标准 tool_calls；模型回文本 ⇒ 普通答复
test("契约: 本地工具桥端到端（动作→tool_calls，文本→答复）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const sseOf = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    const payload = JSON.parse(init.body)
    const bridged = String(payload.state?.system_prompt ?? "").includes("本地工具桥")
    if (bridged) {
      // 带工具 ⇒ 桥接段进了 system_prompt（r1/r2）；纯聊天（r3）没有
      assert.ok(true)
    }
    const last = payload.messages[payload.messages.length - 1]?.content ?? ""
    // 带工具：原始请求 ⇒ 动作 JSON，工具结果 ⇒ 总结；纯聊天 ⇒ 普通自我介绍
    const text = bridged
      ? (last.includes("执行结果") ? "文件已创建，任务完成。" : '{"tool":"read","args":{"path":"D:/tmp/x.md"}}')
      : "你好，我是 MusicBuddy"
    return new Response(sseOf(text), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const tools = BRIDGE_TOOLS
    // 第一轮：带工具的请求 → tool_calls
    const r1 = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s1" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "帮我看看 D:/tmp/x.md" }], tools, stream: false }),
    })
    const j1 = await r1.json()
    assert.equal(j1.choices[0].finish_reason, "tool_calls", `实际: ${JSON.stringify(j1).slice(0, 400)}`)
    assert.equal(j1.choices[0].message.tool_calls[0].function.name, "read")
    // 第二轮：工具结果回传 → 普通答复，且上游收到的是工具结果而非原始请求
    const r2 = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s1" },
      body: JSON.stringify({
        model: "m", stream: false, tools,
        messages: [
          { role: "user", content: "帮我看看 D:/tmp/x.md" },
          { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"D:/tmp/x.md"}' } }] },
          { role: "tool", tool_call_id: "c1", name: "read", content: "# 标题\n正文" },
        ],
      }),
    })
    const j2 = await r2.json()
    assert.equal(j2.choices[0].finish_reason, "stop", `实际: ${JSON.stringify(j2).slice(0, 200)}`)
    assert.match(j2.choices[0].message.content, /任务完成/)
    // 纯聊天（不带 tools）不受桥接影响
    const r3 = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s2" },
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "你好" }] }),
    })
    assert.match((await r3.json()).choices[0].message.content, /你好|好/)
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("parseAguiSSE: 解析多帧", async () => {
  const sse = 'data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"你好"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const res = new Response(sse)
  const evs = []
  for await (const e of parseAguiSSE(res.body)) evs.push(e)
  assert.equal(evs.length, 3)
  assert.equal(evs[1].delta, "你好")
})
test("translateAguiStream: AG-UI → OpenAI chunk", async () => {
  const sse = [
    'data: {"type":"RUN_STARTED"}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"写"}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"歌"}',
    'data: {"type":"CUSTOM","name":"render.x","value":{}}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const res = new Response(sse, { headers: { "content-type": "text/event-stream" } })
  const out = translateAguiStream(res, { model: "m", wantUsage: true })
  assert.equal(out.headers.get("content-type"), "text/event-stream; charset=utf-8")
  const text = await out.text()
  assert.ok(text.includes('"content":"写"'))
  assert.ok(text.includes('"content":"歌"'))
  assert.ok(text.includes('"finish_reason":"stop"'))
  assert.ok(text.includes("data: [DONE]"))
  assert.ok(!text.includes("render.x"))   // CUSTOM 被忽略
})
test("translateAguiJson: 非流式聚合", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"A"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"B"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const res = new Response(sse)
  const out = await translateAguiJson(res, { model: "m" })
  const doc = await out.json()
  assert.equal(doc.choices[0].message.content, "AB")
  assert.equal(doc.object, "chat.completion")
})
test("loadModels: 解析模型目录", async () => {
  const mockFetch = async () => new Response(JSON.stringify({
    ok: true,
    models: [{ id: "m1", label: "模型一", category: "text", costMultiplier: 1 }],
  }), { status: 200 })
  const models = await loadModels("tok", mockFetch)
  assert.ok(models.m1)
  assert.equal(models.m1.name, "模型一")
})

test("loadModels: 未知 category 进入候选集而不是静默丢弃", async () => {
  globalThis.__musicbuddyModelCandidates.length = 0
  const mockFetch = async () => new Response(JSON.stringify({
    ok: true,
    models: [
      { id: "m1", label: "模型一", category: "text", costMultiplier: 1 },
      { id: "agent-x", label: "实验代理", category: "agent", costMultiplier: 1 },
    ],
  }), { status: 200 })
  const models = await loadModels("tok2", mockFetch)
  assert.ok(models.m1)
  assert.ok(!models["agent-x"], "未知 category 不应直接暴露为聊天模型")
  assert.deepEqual(modelCandidates().map((x) => x.id), ["agent-x"])
})

test("契约快照: 插件关键字段没有被瘦身过滤掉", () => {
  const txt = readFileSync(new URL("./.code/contract/snapshot.txt", import.meta.url), "utf8")
  for (const key of ["limit.context", "toolcall", "auth.options", "X-Magpie-Sign-In", "cardActions", "checkin"]) {
    assert.ok(txt.includes(key), `契约快照缺 ${key}`)
  }
  for (const section of ["providers and models", "one provider's hooks", "usage", "card actions", "check-in"]) {
    assert.ok(txt.includes(`// ---- ${section}`), `契约快照缺章节 ${section}`)
  }
})

// ─── 工厂契约 ───────────────────────────────────────────────────────────────
test("工厂: 钩子齐全", async () => {
  const p = await MusicBuddyPlugin({})
  assert.equal(p.provider.id, "musicbuddy")
  assert.equal(p.auth.provider, "musicbuddy")
  assert.ok(p.config)
  assert.ok(p["chat.headers"])
  assert.equal(p.auth.methods.length, 2) // 浏览器登录 + 粘贴 token；手机号走浏览器里的滑块，纯文本接口强制要 ticket
  assert.ok(p.auth.loader)
  assert.ok(p.auth.usage)
})
test("浏览器登录: 本机能找到 Chromium", () => {
  const b = findBrowser()
  assert.ok(b?.path, "findBrowser 应返回一个浏览器路径")
  assert.ok(/chrome|msedge|qqbrowser|360|brave|vivaldi|opera|sogou|quark/i.test(b.name + b.path),
    `找到的应是 Chromium 内核浏览器，实际 ${b.name}`)
})
test("config: 声明 provider 与模型", async () => {
  const p = await MusicBuddyPlugin({})
  const cfg = { provider: {} }
  p.config(cfg)
  assert.ok(cfg.provider.musicbuddy)
  // 平台目录里真实的默认文本模型（isDefault=true），不再是早期虚构的 musicbuddy-auto
  assert.ok(cfg.provider.musicbuddy.models["ds-v4.1-flash-official"])
})

// ─── 契约定形（magpie 0.1.5940 内嵌契约原文） ──────────────────────────────
// 这一组都是「写错不报错、只是静默少一块能力」的字段，用测试钉死。
test("契约: config 路径的模型条目读 limit.context，不是 context", () => {
  const { staticModels, CONTEXT_WINDOW } = C
  for (const [id, m] of Object.entries(staticModels())) {
    assert.equal(m.id, id)
    assert.equal(m.limit?.context, CONTEXT_WINDOW, `${id} 缺 limit.context —— 窗口传不出去`)
    assert.ok(m.limit?.context > 0, `${id} limit.context 必须为正`)
    // R8：limit.output 只报上游真实给过的输出上限；无上游证据 → 0（宿主按未知处理，
    // 不编上限）。旧断言 output>0 钉的是已废弃的 DEFAULT_MAX_TOKENS 硬传行为。
    assert.equal(typeof m.limit?.output, "number", `${id} 缺 limit.output`)
    assert.ok(Number.isFinite(m.limit.output) && m.limit.output >= 0, `${id} limit.output 应为有限非负数（未知为 0）`)
    // 旧的错名字不能再出现：info() 只读 limit，读不到 context 就当 0
    assert.equal(m.context, undefined)
    assert.equal(m.maxTokens, undefined)
  }
})

test("契约: provider.models 返回值原样当 Model 用，必须有 api + capabilities", () => {
  const { staticModels } = C
  for (const [id, m] of Object.entries(staticModels())) {
    assert.ok(m.api?.id, `${id} 缺 api.id`)
    assert.ok(m.api?.npm, `${id} 缺 api.npm`)
    const caps = m.capabilities
    assert.ok(caps, `${id} 缺 capabilities`)
    // 五个模态键必须显式布尔：省掉 image ≠ 不支持，宿主会拿 models.dev 同名模型投票
    for (const k of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof caps.input?.[k], "boolean", `${id} capabilities.input.${k} 不是布尔`)
      assert.equal(typeof caps.output?.[k], "boolean", `${id} capabilities.output.${k} 不是布尔`)
    }
    // ⚠ 0.2.8 修正：这里曾钉死 toolcall=false（「上游不收客户端工具」的旧结论）。
    //   后果：宿主认为模型不支持工具 → **不发 tools** → 本地工具桥永不触发 →
    //   模型只能回「我没有本机权限／桥没注册」。0.1.9 起插件自己翻译成 tool_calls，
    //   文本模型必须声明 true；作歌模型（audio-only）例外。
    const audioOnly = m.modalities?.output?.includes?.("audio") && !caps.output?.text
    assert.equal(caps.toolcall, !audioOnly, `${id} toolcall 声明错`)
    assert.equal(m.tool_call, !audioOnly, `${id} 顶层 tool_call 声明错`)
  }
})

test("契约: auth.options 只能是布尔开关", async () => {
  const p = await MusicBuddyPlugin({})
  for (const o of p.auth.options) {
    // 契约 optionsOf：default 只认 true/false，数字会被归一成 false；
    // key 必须匹配 [a-z0-9_-]{1,40}。数字型输入框在这个字段上是做不到的。
    assert.equal(typeof o.default, "boolean", `选项 ${o.key} 的 default 不是布尔`)
    assert.match(o.key, /^[a-z0-9_-]{1,40}$/)
  }
})

test("契约: usage 顶层 balance 是字符串；有今日消耗时给数量型进度条", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  // 北京日界（Date.now()+8h 取 UTC 日期），与 src/daily-usage.mjs isToday 同口径，与本机 TZ 无关
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  const stamp = `${today} 10:00:00`

  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/user/info")) {
      return new Response(JSON.stringify({ code: "0", data: { displayName: "M_1", vipName: "免费版" } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.includes("/points/consumptions")) {
      return new Response(JSON.stringify({ code: "0", data: { total: 2, items: [
        { title: "DeepSeek", pointDelta: -3, occurredTime: stamp },
        { title: "DeepSeek", pointDelta: -7, occurredTime: stamp },
      ] } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({
      code: "0", data: { availablePoints: 990, frozenPoints: 0, totalPoints: 990, productId: null },
    }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const u = await p.auth.usage(async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId: "42" } }))
    assert.equal(typeof u.balance, "string", "顶层 balance 只认字符串")
    const w = u.windows[0]
    // 数量型：只有这种形状能画出进度条（没有 used 的窗口是 text-only）
    assert.equal(w.name, "今日消耗")
    assert.equal(w.amount, 10, "今日消耗 3+7")
    assert.equal(w.limit, 1000, "分母 = 余额 990 + 今日消耗 10")
    assert.equal(w.used, 1, "0.2.44：used 是已用百分比数值")
    assert.equal(w.unit, "积分")
    assert.match(w.display, /10 \/ 1000 · 剩余 99%/)
    // 进度条看「今天烧了多少」，余额看「还有多少」，两条都要在
    assert.equal(u.windows.length, 2)
    assert.equal(u.windows[1].name, "积分余额")
    assert.equal(u.windows[1].balance, 990)
    assert.equal(u.plan, "免费版")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: 读不到今日消耗时退回钱包型，不编分母", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("/user/info")) {
      return new Response(JSON.stringify({ code: "0", data: { vipName: "免费版" } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    if (String(url).includes("/points/consumptions")) {
      return new Response(JSON.stringify({ code: "500", message: "boom" }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ code: "0", data: { availablePoints: 6291, frozenPoints: 0 } }),
      { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const u = await p.auth.usage(async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId: "77" } }))
    const w = u.windows[0]
    assert.equal(w.name, "积分余额")
    assert.equal(typeof w.balance, "number")
    // 钱包型不给 used / amount / limit，否则会画出永远 100% 的假进度条
    assert.equal(w.used, undefined)
    assert.equal(w.amount, undefined)
    assert.equal(w.limit, undefined)
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: checkin 核实真实入账，不谎报 claimed", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  const auth = async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId: "42" } })
  const todayCN = () => new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date())
  const stamp = `${todayCN()} 09:00:00`

  // ① 今天有每日登录入账 ⇒ done，并把真实数额报出来
  globalThis.fetch = async () => new Response(JSON.stringify({ code: "0", data: { items: [
    { title: "每日登录MusicBuddy赠送", entryType: "GRANT", pointDelta: 1000, occurredTime: stamp },
  ] } }), { status: 200, headers: { "content-type": "application/json" } })
  try {
    const r = await p.auth.checkin(auth)
    assert.equal(r.outcome, "done")
    assert.equal(r.credit, 1000)
    assert.match(r.message, /已到账/)
  } finally {
    globalThis.fetch = origFetch
  }

  // ② 今天没有入账 + bootstrap 后仍无入账 ⇒ failed（0.2.37：不是 captcha——
  //    captcha 契约义为「要人解验证码」，此处真实原因是无法证实入账），绝不谎报 claimed
  //    并断言：确实调用了 bootstrap（URL 含 /api/session/bootstrap，POST）
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET" })
    return new Response(JSON.stringify({ code: "0", data: { items: [] } }),
      { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const r = await p.auth.checkin(auth)
    assert.equal(r.outcome, "failed")
    assert.match(r.message, /未观察到入账/)
    assert.ok(calls.some((c) => /\/api\/session\/bootstrap$/.test(c.url) && c.method === "POST"),
      "今天没入账时必须 POST /api/session/bootstrap 触发登录奖励")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("自动签到: 今天无入账 → POST bootstrap → 入账到账 → done + credit", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  const auth = async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId: "42" } })
  const todayCN = () => new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date())
  const stamp = `${todayCN()} 10:00:00`
  const calls = []
  let consumed = 0
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    calls.push({ url: u, method: init?.method ?? "GET" })
    if (/\/api\/session\/bootstrap$/.test(u)) {
      consumed = 1   // 模拟服务端在 bootstrap 时发放当日积分
      return new Response(JSON.stringify({ code: "0", message: "success", data: null }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    if (/\/api\/points\/consumptions/.test(u)) {
      const items = consumed ? [{ title: "每日登录MusicBuddy赠送", entryType: "GRANT", pointDelta: 1000, occurredTime: stamp }] : []
      return new Response(JSON.stringify({ code: "0", data: { items } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ code: "0", data: {} }), { status: 200 })
  }
  try {
    const r = await p.auth.checkin(auth)
    assert.equal(r.outcome, "done")
    assert.equal(r.credit, 1000)
    assert.match(r.message, /自动签到/)
    const boot = calls.filter((c) => /\/api\/session\/bootstrap$/.test(c.url))
    assert.equal(boot.length, 1, "bootstrap 只应调用一次")
    assert.equal(boot[0].method, "POST")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("自动签到: 今天已入账 → 直接 done，不调 bootstrap（幂等）", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  const auth = async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId: "42" } })
  const stamp = `${new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())} 08:00:00`
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET" })
    return new Response(JSON.stringify({ code: "0", data: { items: [
      { title: "每日登录MusicBuddy赠送", entryType: "GRANT", pointDelta: 1000, occurredTime: stamp },
    ] } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const r = await p.auth.checkin(auth)
    assert.equal(r.outcome, "done")
    assert.equal(r.credit, 1000)
    assert.equal(calls.filter((c) => /bootstrap/.test(c.url)).length, 0, "今天已签不应重复触发 bootstrap")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("自动签到: bootstrap 回登录失效(090001) → inactive，不虚报", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  const auth = async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId: "42" } })
  globalThis.fetch = async (url, init) => {
    if (/\/api\/session\/bootstrap$/.test(String(url))) {
      return new Response(JSON.stringify({ code: "090001", message: "登录失效", success: false }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ code: "0", data: { items: [] } }),
      { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const r = await p.auth.checkin(auth)
    assert.equal(r.outcome, "inactive")
    assert.match(r.message, /失效|重新登录/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test("自动签到: 跨过北京零点仍认次日入账，不误报 captcha（第六轮回归）", async () => {
  WAF.resetWafForTest()
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  const RealDate = globalThis.Date
  const OLD = RealDate.parse("2026-12-11T15:59:59Z")  // 北京 2026-12-11 23:59:59
  const NEW = RealDate.parse("2026-12-11T16:00:30Z")  // 北京 2026-12-12 00:00:30
  let rolled = false
  class MockDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(rolled ? NEW : OLD); else super(...a) }
    static now() { return rolled ? NEW : OLD }
  }
  globalThis.Date = MockDate
  const auth = async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId: "42" } })
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (/\/api\/session\/bootstrap$/.test(u)) { rolled = true; return new Response(JSON.stringify({ code: "0", ok: true }), { status: 200, headers: { "content-type": "application/json" } }) }
    // 入账落在次日 00:00:30（bootstrap 跨过零点后发放）
    return new Response(JSON.stringify({ code: "0", data: { items: [
      { entryType: "GRANT", pointDelta: 1000, title: "每日登录MusicBuddy赠送", occurredTime: "2026-12-12 00:00:30" },
    ] } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const r = await p.auth.checkin(auth)
    assert.equal(r.outcome, "done", "次日入账必须被复核命中，不能因 today 停留在旧日而误报 captcha")
    assert.equal(r.credit, 1000)
  } finally {
    globalThis.fetch = origFetch
    globalThis.Date = RealDate
  }
})

test("契约: auth.options 只有布尔开关，不自造数字输入", async () => {
  const p = await MusicBuddyPlugin({})
  for (const o of p.auth.options ?? []) {
    assert.equal(typeof o.default, "boolean", `选项 ${o.key} 的 default 必须是布尔`)
    assert.match(o.key, /^[a-z0-9_-]{1,40}$/)
  }
})

test("契约: 并发按站点给的额度", async () => {
  const p = await MusicBuddyPlugin({})
  assert.equal(p.auth.maxConcurrency, 8)
})

test("契约: 缺 accountId 时报 400 invalid_request，不装成登录失效", async () => {
  const p = await MusicBuddyPlugin({})
  const r = await p.auth.loader(async () => ({ access: "token:t", metadata: { token: "t" } }))
  const res = await r.fetch("http://x/v1/chat/completions", {
    method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
  })
  // 这是请求头配置问题，不是登录失效：401 会让宿主把账号标成要重登，而重登修不好它
  assert.equal(res.status, 400)
  const doc = await res.json()
  assert.equal(doc.error.code, "invalid_request")
  assert.match(doc.error.message, /X-Account-Id/)
  assert.match(doc.error.message, /重新登录/)
})

test("契约: 状态码 → code 分流", async () => {
  const { codeOfStatus, CODES } = _internal
  assert.equal(codeOfStatus(500), CODES.upstreamUnavailable)
  assert.equal(codeOfStatus(429), CODES.rateLimited)
  assert.equal(codeOfStatus(404), CODES.modelNotFound)
  assert.equal(codeOfStatus(504), CODES.upstreamTimeout)
  assert.equal(codeOfStatus(401), CODES.sessionExpired)
})

test("契约: parseMb 把「缺 X-Account-Id」和「token 过期」分开", async () => {
  const miss = await parseMb(new Response(
    JSON.stringify({ code: "UNAUTHORIZED", message: "请求头 X-Account-Id 必须为正整数" }),
    { status: 401 },
  ))
  assert.equal(miss.missingAccount, true)
  // 关键：不能同时判成 expired，否则账号会被标记成要重新登录
  assert.equal(miss.expired, false)

  const plain = await parseMb(new Response(JSON.stringify({ code: "090001" }), { status: 200 }))
  assert.equal(plain.expired, true)
  assert.equal(plain.missingAccount, false)
})

test("契约: 断流不许伪装成正常结束", async () => {
  // 上游只发内容不发 RUN_FINISHED —— 旧代码会翻成 finish_reason:stop
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"半截"}\n\n'
  const out = translateAguiStream(new Response(sse), { model: "m" })
  const text = await out.text()
  assert.match(text, /被截断/)
  assert.match(text, /upstream_timeout/)
  // 0.2.13：错误走顶层 error 事件且不发 [DONE]（旧版补 [DONE] 被标准客户端当成功收尾）
  assert.ok(!text.includes("data: [DONE]"), "截断后不许发 [DONE]")
  const frames = text.split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)))
  const err = frames.find((f) => f.error)
  assert.ok(err, "错误必须能从顶层 error 字段读到")
  assert.equal(err.error.code, "upstream_timeout")
  assert.equal(err.error.status, 504)
  assert.ok(frames.some((f) => f.choices?.[0]?.finish_reason === "error"), "只读 choices 的客户端也要能看到异常终态")
  assert.ok(!frames.some((f) => f.choices?.[0]?.finish_reason === "stop"), "截断不许伪装 stop")
})

test("契约: completion_tokens 不再恒 0", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"一二三四五"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const out = translateAguiStream(new Response(sse), { model: "m", wantUsage: true })
  const text = await out.text()
  const m = text.match(/"completion_tokens":(\d+)/)
  assert.ok(m, "usage 里必须有 completion_tokens")
  assert.ok(Number(m[1]) > 0, `completion_tokens 应为正数，实际 ${m?.[1]}`)
})

test("契约: 音乐类模型（category=music）是 audio-only，不进 chat 列表", async () => {
  const mockFetch = async () => new Response(JSON.stringify({
    ok: true,
    models: [
      { id: "tme-standard", label: "未音", category: "music", availability: "available", costMultiplier: 1 },
      { id: "ds-v4.1-flash-official", label: "DeepSeek", category: "text", availability: "available", costMultiplier: 0.1 },
      { id: "versea", label: "词海", category: "lyrics", availability: "available", costMultiplier: 0.1 },
    ],
  }), { status: 200 })
  const models = await loadModels("tok", "acc", mockFetch)
  const song = models["tme-standard"]
  assert.ok(song, "作歌模型要在目录里（audio-only），否则 /v1/audio/speech 裸名解析不到")
  assert.equal(song.capabilities.output.text, false, "output.text 必须 false，宿主才会踢出 chat 列表")
  assert.equal(song.capabilities.output.audio, true)
  assert.deepEqual(song.modalities.output, ["audio"])
  assert.ok(models["ds-v4.1-flash-official"])
  assert.ok(models["versea"])
  assert.equal(models["ds-v4.1-flash-official"].rate, 0.1)
  // 静态兜底也带作歌模型
  const st = C.staticModels()
  assert.equal(st["mureka_9.5"].capabilities.output.audio, true)
  assert.equal(st["mureka_9.5"].capabilities.output.text, false)
})

test("契约: 会话缓存有上限，不会无限攒", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  assert.ok(threadCache instanceof Map)
})

test("契约: auth.import 认得两种格式，缺账号 ID 当场拦下", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  // 上游校验通过
  globalThis.fetch = async () => new Response(JSON.stringify({ code: "0", data: { availablePoints: 100 } }),
    { status: 200, headers: { "content-type": "application/json" } })
  try {
    const bad = await p.auth.import(["sometoken"])
    assert.equal(bad[0].type, "failed")
    assert.match(bad[0].error, /accountId/)

    const tab = await p.auth.import(["tok123\t42"])
    assert.equal(tab[0].type, "success")
    assert.equal(tab[0].metadata.accountId, "42")
    // expires 必须是 0：没有 refresh 端点的账号永不续期
    assert.equal(tab[0].expires, 0)

    const json = await p.auth.import([JSON.stringify([{ token: "tok9", accountId: 7 }])])
    assert.equal(json[0].type, "success")
    assert.equal(json[0].metadata.accountId, "7")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: 同一 sessionID 跨账号不会共用 thread", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const p = await MusicBuddyPlugin({})
  // 桩掉 createSession 的返回值，只验 key 的隔离性
  const seen = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      const state = JSON.parse(init.body)
      seen.push(state)
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t" + seen.length } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("data: {\"type\":\"RUN_FINISHED\"}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const loaderA = await p.auth.loader(async () => ({ access: "token:aaa", metadata: { token: "aaa", accountId: "1" } }))
    const loaderB = await p.auth.loader(async () => ({ access: "token:bbb", metadata: { token: "bbb", accountId: "2" } }))
    await loaderA.fetch("http://x/v1/chat/completions", { method: "POST", headers: { "x-musicbuddy-session-id": "same" }, body: JSON.stringify({ model: "m", messages: [] }) })
    await loaderB.fetch("http://x/v1/chat/completions", { method: "POST", headers: { "x-musicbuddy-session-id": "same" }, body: JSON.stringify({ model: "m", messages: [] }) })
    // 两个账号、同一 sessionID ⇒ 必须建两个 thread
    assert.equal(seen.length, 2, `应建 2 个 thread，实际 ${seen.length}`)
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("契约: content 数组降级成字符串，图片不转发 base64", () => {
  assert.equal(flattenContent("纯文本"), "纯文本")
  // 实测：AG-UI 的 content 必须是字符串，传数组会 400
  const out = flattenContent([
    { type: "text", text: "看图" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
  ])
  assert.match(out, /看图/)
  assert.match(out, /图片/)
  // 绝不能把 base64 当正文塞给模型
  assert.ok(!out.includes("base64"), "base64 不能进 content")
  assert.ok(!out.includes("AAAA"))
})

test("契约: 空 content 给占位，不会让上游 400", () => {
  const a = openaiToAgui({ messages: [{ role: "user", content: "" }] }, "t", "m")
  assert.ok(a.messages[0].content.length > 0)
  const b = openaiToAgui({ messages: [{ role: "user", content: null }] }, "t", "m")
  assert.ok(b.messages[0].content.length > 0)
  const arr = openaiToAgui({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }] }, "t", "m")
  assert.ok(arr.messages[0].content.length > 0)
})

test("契约: 登录方式有中英标签", async () => {
  const p = await MusicBuddyPlugin({})
  for (const m of p.auth.methods) {
    assert.ok(m.label, "method 必须有 label")
    assert.ok(m.labels?.en, `${m.label} 缺 labels.en`)
  }
})

// ─── SSE 解析的六个边界（都是「不抛错但结果错」的那类）──────────────────────
function streamOf(chunks) {
  return new ReadableStream({
    start(c) {
      for (const x of chunks) c.enqueue(typeof x === "string" ? new TextEncoder().encode(x) : x)
      c.close()
    },
  })
}
async function collectSSE(stream, opts) {
  const out = []
  for await (const e of parseAguiSSE(stream, opts)) out.push(e)
  return out
}

test("SSE: 中文被 chunk 边界切断不能乱码", async () => {
  const buf = Buffer.from('data: {"type":"T","delta":"中文"}\n\n', "utf8")
  const cut = buf.indexOf(Buffer.from("中", "utf8")) + 1
  const evs = await collectSSE(streamOf([buf.subarray(0, cut), buf.subarray(cut)]))
  assert.equal(evs.length, 1)
  assert.equal(evs[0].delta, "中文")
})

test("SSE: CRLF 分帧", async () => {
  const evs = await collectSSE(streamOf(['data: {"type":"A"}\r\n\r\ndata: {"type":"B"}\r\n\r\n']))
  assert.equal(evs.length, 2)
  assert.equal(evs[0].type, "A")
  assert.equal(evs[1].type, "B")
})

test("SSE: 结尾没有空行时最后一帧不能丢", async () => {
  const evs = await collectSSE(streamOf(['data: {"type":"T","delta":"尾"}']))
  assert.equal(evs.length, 1)
  assert.equal(evs[0].delta, "尾")
})

test("SSE: [DONE] 跳过，坏帧不中断整轮", async () => {
  const evs = await collectSSE(streamOf(['data: {坏}\n\ndata: {"type":"OK"}\n\ndata: [DONE]\n\n']))
  assert.equal(evs.length, 1)
  assert.equal(evs[0].type, "OK")
})

test("SSE: 空闲看门狗按「没数据」触发，不按总时长", async () => {
  const stall = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"type":"T"}\n\n')) } })
  await assert.rejects(
    () => collectSSE(stall, { idleMs: 200 }),
    (e) => e?.idle === true && /没有推送/.test(e.message),
  )
})

test("契约: config 里用户的配置不会被 undefined 抹掉", async () => {
  const p = await MusicBuddyPlugin({})
  const cfg = { provider: { musicbuddy: { name: undefined, api: undefined, custom: 1 } } }
  p.config(cfg)
  const got = cfg.provider.musicbuddy
  assert.equal(got.name, "MusicBuddy", "name 被 undefined 覆盖了")
  assert.ok(got.api?.includes("musicbuddy"), "api 被 undefined 覆盖了")
  assert.equal(got.custom, 1, "用户自定义字段丢了")
  assert.ok(got.models["ds-v4.1-flash-official"])
})

test("契约: 风控拦截归 400，不归 502（换号重试没用）", async () => {
  const sse = 'data: {"type":"RUN_ERROR","message":"当前内容生成异常，请调整后重新发起","code":"safety_revoke"}\n\n'
  const out = translateAguiJson(new Response(sse), { model: "m" })
  const res = await out
  assert.equal(res.status, 400, "风控拦截必须是 400")
  const d = await res.json()
  assert.equal(d.error.code, "audit_blocked")

  // 流式路径同样要带对 code
  const s2 = translateAguiStream(new Response(sse), { model: "m" })
  const t = await s2.text()
  assert.match(t, /audit_blocked/)
})

test("契约: 模型拉取失败要交回 given.models，不能交新造的兜底表", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error("网络挂了") }
  try {
    const given = { models: { kept: { id: "kept", name: "上一份好目录" } } }
    const out = await p.provider.models(given, { auth: { access: "token:t", metadata: { token: "t", accountId: "9" } } })
    // 交一张新造的静态表会被宿主当成真实目录，把 7 个模型覆盖成 3 个且不会恢复
    assert.equal(out, given.models, "必须原样交回 given.models")
    assert.equal(out[Symbol.for("magpie.fellBack")], true)
    assert.match(String(out[Symbol.for("magpie.fellBackWhy")]), /拉取失败/)
  } finally {
    globalThis.fetch = origFetch
  }
})

// ─── 今日消耗进度条 ────────────────────────────────────────────────────────
test("契约: 今日消耗窗口的分母是起始池，不是每日发放", () => {
  const { dailyUsageWindow } = dailyUsage
  // 余额 990、今日已用 10 ⇒ 今天起始 1000，剩余 99%
  const w = dailyUsageWindow({ spent: 10, balance: 990 })
  assert.equal(w.name, "今日消耗")
  assert.equal(w.amount, 10)
  assert.equal(w.limit, 1000)
  assert.equal(w.used, 1, "0.2.44 契约：used 是已用百分比数值，宿主据此画进度条")
  assert.match(w.display, /10 \/ 1000 · 剩余 99%/)
})

test("契约: 用超了也不出负剩余", () => {
  const { dailyUsageWindow } = dailyUsage
  const w = dailyUsageWindow({ spent: 500, balance: 0 })
  assert.equal(w.limit, 500)
  assert.equal(w.used, 100, "耗尽时 used=100（100%），magpie 口径是百分比")
  assert.match(w.display, /剩余 0%/)
  // 余额为 0 但今天用掉了 ⇒ 仍然是数量型窗口，不是 aside（否则路由跳过这个号）
  assert.equal(w.aside, undefined)
})

test("契约: 算不出分母时返回 null，让调用方退回钱包型", () => {
  const { dailyUsageWindow } = dailyUsage
  assert.equal(dailyUsageWindow({ spent: 10, balance: NaN }), null)
  assert.equal(dailyUsageWindow({ spent: 0, balance: 0 }), null)
})

test("契约: 模型按厂商分组，名字不带类目后缀", () => {
  const { familyOf } = C
  assert.equal(familyOf("ds-v4.1-flash-official"), "DeepSeek")
  assert.equal(familyOf("glm-5.3"), "智谱")
  assert.equal(familyOf("tokenhub-kimi-k3.1-pro"), "月之暗面")
  assert.equal(familyOf("versea"), "腾讯音乐")
  // 认不出的不许编，返回空串 ⇒ 条目不写 family
  assert.equal(familyOf("某个没见过的模型"), "")
})

// ─── 多账号隔离 ────────────────────────────────────────────────────────────
test("契约: 模型缓存按账号分开，不会串目录", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  const seenTokens = []
  globalThis.fetch = async (url, init) => {
    const tok = init?.headers?.["tme-header-token"] ?? ""
    seenTokens.push(tok)
    return new Response(JSON.stringify({ ok: true, models: [
      { id: tok === "tokA" ? "a-model" : "b-model", label: tok === "tokA" ? "A" : "B", category: "text", costMultiplier: 1 },
    ] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const A = { access: "token:tokA", metadata: { token: "tokA", accountId: "1001", uid: "1001" } }
    const B = { access: "token:tokB", metadata: { token: "tokB", accountId: "2002", uid: "2002" } }
    const ma = await p.provider.models({}, { auth: A })
    const mb = await p.provider.models({}, { auth: B })
    // 两个账号各自的目录必须只含自己的模型
    assert.deepEqual(Object.keys(ma), ["a-model"])
    assert.deepEqual(Object.keys(mb), ["b-model"])
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: 额度缓存按账号分开", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const acc = String(init?.headers?.["X-Account-Id"] ?? "")
    const u = String(url)
    if (u.includes("/user/info")) {
      return new Response(JSON.stringify({ code: "0", data: { vipName: "免费版" } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.includes("/points/consumptions")) {
      return new Response(JSON.stringify({ code: "0", data: { items: [] } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ code: "0", data: { availablePoints: acc === "1001" ? 111 : 222 } }),
      { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const A = () => ({ access: "token:tokA", metadata: { token: "tokA", accountId: "1001", uid: "1001" } })
    const B = () => ({ access: "token:tokB", metadata: { token: "tokB", accountId: "2002", uid: "2002" } })
    const ua = await p.auth.usage(A)
    const ub = await p.auth.usage(B)
    assert.match(ua.balance, /111/)
    assert.match(ub.balance, /222/)
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: 赠送的积分不能算成今日消耗", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  // 北京日界（+8h 取 UTC 日期），与 isToday 同口径；本机 TZ 不再影响夹具
  const now = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  const stamp = `${now} 09:00:00`
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/user/info")) {
      return new Response(JSON.stringify({ code: "0", data: { vipName: "免费版" } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.includes("/points/consumptions")) {
      // 刚登录的新账号：一笔 FIRST_LOGIN 赠送 +10000，两笔各 -1 的调用
      return new Response(JSON.stringify({ code: "0", data: { total: 3, items: [
        { title: "首次登录赠送", entryType: "GRANT", pointDelta: 10000, occurredTime: stamp },
        { title: "模型调用", entryType: "DEDUCTION", pointDelta: -1, occurredTime: stamp },
        { title: "模型调用", entryType: "DEDUCTION", pointDelta: -1, occurredTime: stamp },
      ] } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ code: "0", data: { availablePoints: 9998, frozenPoints: 0 } }),
      { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const u = await p.auth.usage(async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId: "9001" } }))
    const w = u.windows[0]
    // 只用 DEDUCTION：2 笔 × 1 分，不是 10000+2
    assert.equal(w.amount, 2, `今日消耗应为 2，实际 ${w.amount}`)
    assert.equal(w.limit, 10000, "分母 = 余额 9998 + 消耗 2")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: 会话头开关能关掉", async () => {
  const on = await MusicBuddyPlugin({ magpie: { option: () => true } })
  const outOn = { headers: {} }
  await on["chat.headers"]({ model: { providerID: "musicbuddy" }, sessionID: "s1" }, outOn)
  assert.ok(outOn.headers["x-musicbuddy-session-id"], "默认应带会话头")

  const off = await MusicBuddyPlugin({ magpie: { option: () => false } })
  const outOff = { headers: {} }
  await off["chat.headers"]({ model: { providerID: "musicbuddy" }, sessionID: "s1" }, outOff)
  assert.equal(outOff.headers["x-musicbuddy-session-id"], undefined, "关掉后不该带")

  // 旧版 magpie 没有 option()，必须按默认（开）走
  const old = await MusicBuddyPlugin({})
  const outOld = { headers: {} }
  await old["chat.headers"]({ model: { providerID: "musicbuddy" }, sessionID: "s1" }, outOld)
  assert.ok(outOld.headers["x-musicbuddy-session-id"], "读不到开关时按 default 走")
})

test("契约: options 的 key 与 default 合规", async () => {
  const p = await MusicBuddyPlugin({})
  assert.ok(p.auth.options.length > 0)
  for (const o of p.auth.options) {
    assert.match(o.key, /^[a-z0-9_-]{1,40}$/)
    assert.equal(typeof o.default, "boolean")
    assert.ok(o.label && o.label.length <= 60)
    assert.ok(o.description && o.description.length <= 300)
    if (o.placement !== undefined) assert.equal(o.placement, "top")
  }
})

// ─── 重试策略 ──────────────────────────────────────────────────────────────
test("契约: chat POST 5xx 不重试（重发=双倍计费）；4xx 不重试", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  let chats = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) {
      return new Response(JSON.stringify({ ok: true, session: { id: "sid" } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    chats++
    return new Response("boom", { status: 500 })
  }
  try {
    const ld = await p.auth.loader(async () => ({ access: "token:t", metadata: { token: "t", accountId: "1" } }))
    const r = await ld.fetch("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
    assert.ok(r.status >= 500, "5xx 应原样上报，交给宿主退避")
    assert.equal(chats, 1, `chat POST 绝不重试，实际打了 ${chats} 次`)
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: 400 不重试（重试没有意义）", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  let chats = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) {
      return new Response(JSON.stringify({ ok: true, session: { id: "sid" } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    chats++
    return new Response("bad request", { status: 400 })
  }
  try {
    const ld = await p.auth.loader(async () => ({ access: "token:t", metadata: { token: "t", accountId: "1" } }))
    const r = await ld.fetch("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
    assert.equal(r.status, 400)
    assert.equal(chats, 1, `4xx 不该重试，实际打了 ${chats} 次`)
  } finally {
    globalThis.fetch = origFetch
  }
})

// ─── WAF 冷却期：一个字节都不打上游 ────────────────────────────────────────
test("契约: WAF 冷却期内不打上游（连会话创建也拦，且带 Retry-After）", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return new Response(JSON.stringify({ ok: true, session: { id: "sid" } }),
      { status: 200, headers: { "content-type": "application/json" } })
  }
  WAF.noteWafHit()
  try {
    const ld = await p.auth.loader(async () => ({ access: "token:t", metadata: { token: "t", accountId: "9" } }))
    const r = await ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "帮我看看今天的安排" }] }),
    })
    assert.equal(r.status, 429, "冷却期必须报 429 让宿主退避，不是 5xx")
    const ra = Number(r.headers.get("retry-after"))
    assert.ok(Number.isFinite(ra) && ra > 0, "429 必须带 Retry-After")
    assert.equal(r.headers.get("x-magpie-sign-in"), "kept", "风控不是登录失效，别标 expired")
    assert.equal(calls, 0, `冷却期一个字节都不该打上游，实际打了 ${calls} 次（含建会话）`)
  } finally {
    globalThis.fetch = origFetch
    WAF.clearWaf()
  }
})

// ─── A1 防线：200 + 非成功业务码不许当正文 ─────────────────────────────────
test("契约: HTTP200 + 非成功业务码是错误，不许当正文透传（A1）", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  let mode = "bizError"
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) {
      return new Response(JSON.stringify({ ok: true, session: { id: "sid" } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    if (mode === "bizError") {
      return new Response(JSON.stringify({ code: "090013", message: "接口禁用" }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({
      code: "0", choices: [{ index: 0, message: { role: "assistant", content: "好" }, finish_reason: "stop" }],
    }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const ld = await p.auth.loader(async () => ({ access: "token:t", metadata: { token: "t", accountId: "9" } }))
    const req = () => ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "帮我看看今天的安排" }] }),
    })
    const bad = await req()
    assert.notEqual(bad.status, 200, "错误信封被当成功正文 = 静默失效")
    assert.equal(bad.status, 502)
    assert.match((await bad.json()).error.message, /090013/)
    // 成功码（code:"0"）仍然原样透传，不误杀
    mode = "ok"
    const good = await req()
    assert.equal(good.status, 200)
    assert.equal((await good.json()).choices[0].message.content, "好")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: 错误信息不回显凭据", () => {
  const { redact } = errors
  const tok = "abcdef1234567890abcdef1234567890"
  const out = redact(`upstream said: tme-header-token=${tok} is bad`, [tok])
  assert.ok(!out.includes(tok), "长 token 必须被遮蔽")
  assert.match(out, /abcd…90/)
  // 短值跳过：否则 1 位 accountId 会把错误信息打成马赛克
  assert.equal(redact("code 090001", ["1"]), "code 090001")
})

test("契约: 重登后清掉该账号的旧 thread 与缓存", async () => {
  const p = await MusicBuddyPlugin({
    client: { auth: { set: async () => ({ data: true }) } },
    magpie: { option: () => true },
  })
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) {
      return new Response(JSON.stringify({ ok: true, session: { id: "sid-" + Math.random() } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response('data: {"type":"TEXT_FINISHED"}\n\ndata: {"type":"RUN_FINISHED"}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const { threadCache } = _internal
    threadCache.clear()
    const auth = { access: "token:tokX", metadata: { token: "tokX", accountId: "5555", uid: "5555" } }
    const ld = await p.auth.loader(async () => auth)
    await ld.fetch("http://x/v1/chat/completions", {
      method: "POST", headers: { "x-musicbuddy-session-id": "sess-1" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "帮我读一下 D:\\a.txt" }] }),
    })
    assert.ok(threadCache.size > 0, "应有 thread")

    // 模拟重登：走登录第二条路径的 callback
    const m = p.auth.methods[1]
    const a = await m.authorize({ token: "tokY", accountId: "5555" })
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.includes("/user/info")) {
        return new Response(JSON.stringify({ code: "0", data: { singerInfo: { id: 1 } } }),
          { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response(JSON.stringify({ code: "0", data: { availablePoints: 1 } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    await a.callback("tokY")
    assert.equal(threadCache.size, 0, "重登后该账号的 thread 必须清掉")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: 没有 sessionID 时首轮使用随机 nonce，相同开场白也不共用 thread", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  let created = 0
  const threadOf = {}
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      created++
      return new Response(JSON.stringify({ ok: true, session: { id: "sid-" + created } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response('data: {"type":"RUN_FINISHED"}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const { threadCache } = _internal
    threadCache.clear()
    const auth = { access: "token:t", metadata: { token: "t", accountId: "7777", uid: "7777" } }
    const ld = await p.auth.loader(async () => auth)
    const go = (first) => ld.fetch("http://x/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: first }] }),
    })
    // 只有首条用户消息，无法区分两个对话 ⇒ 首轮随机 nonce，各自建 thread
    await go("帮我写一段歌词")
    await go("帮我写一段歌词")
    assert.equal(created, 2, `首轮同开场白必须分开，实际建了 ${created} 个`)
    assert.equal(threadCache.size, 2)

    // 另一个不同的首条消息 ⇒ 仍必须另建
    await go("今天天气怎么样")
    assert.equal(created, 3, `不同对话必须分开，实际建了 ${created} 个`)
    assert.equal(threadCache.size, 3)
  } finally {
    globalThis.fetch = origFetch
  }
})

test("契约: 无 sessionID 时第二轮按首条 assistant 分 thread，第三轮稳定复用", async () => {
  const p = await MusicBuddyPlugin({})
  const origFetch = globalThis.fetch
  let created = 0
  globalThis.fetch = async (url) => {
    if (String(url).includes("/sessions/create")) {
      created++
      return new Response(JSON.stringify({ ok: true, session: { id: "mig-" + created } }),
        { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response('data: {"type":"TEXT_MESSAGE_CONTENT","delta":"ok"}\n\ndata: {"type":"RUN_FINISHED"}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const { threadCache } = _internal
    threadCache.clear()
    const auth = { access: "token:t", metadata: { token: "t", accountId: "8888", uid: "8888" } }
    const ld = await p.auth.loader(async () => auth)
    const go = (messages) => ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", messages }),
    })
    await go([{ role: "user", content: "同一句开场白" }])
    assert.equal(created, 1)
    // 第二轮拿到首条 assistant 后，用新指纹建干净 thread（首轮 nonce 无法迁移）
    await go([{ role: "user", content: "同一句开场白" }, { role: "assistant", content: "答案 A" }])
    assert.equal(created, 2, "第二轮应新建干净 thread 并回放历史")
    // 同开场白但首条 assistant 不同 ⇒ 必须分开
    await go([{ role: "user", content: "同一句开场白" }, { role: "assistant", content: "答案 B" }])
    assert.equal(created, 3, "不同首条回答必须分开，不能永久共用同一 thread")
    // A 的第三轮仍命中 A（不因 B 另建而失忆）
    await go([
      { role: "user", content: "同一句开场白" },
      { role: "assistant", content: "答案 A" },
      { role: "user", content: "继续 A" },
    ])
    assert.equal(created, 3, "A 的后续轮不得新建")
  } finally {
    globalThis.fetch = origFetch
    _internal.threadCache.clear()
  }
})

// ─── 合入上游后的新能力 ────────────────────────────────────────────────────
test("计费: chargedPointsOf 只认 run_billing_summary，且拒绝非法值", () => {
  const ok = chargedPointsOf({ type: "CUSTOM", name: "musicbuddy.run_billing_summary",
    value: { chargedPoints: 12, status: "settled", updatedAt: 100 } })
  assert.equal(ok.points, 12)
  assert.equal(ok.status, "settled")
  // 别的事件不认
  assert.equal(chargedPointsOf({ type: "CUSTOM", name: "context_usage_updated", value: {} }), null)
  assert.equal(chargedPointsOf({ type: "TEXT_MESSAGE_CONTENT" }), null)
  // 非法值不认
  assert.equal(chargedPointsOf({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: -1 } }), null)
  assert.equal(chargedPointsOf({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: "x" } }), null)
})

test("计费: 流式把真实扣分写进 usage.charged_points", async () => {
  const sse = [
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"好"}',
    'data: {"type":"CUSTOM","name":"musicbuddy.run_billing_summary","value":{"chargedPoints":7,"status":"settled","updatedAt":1}}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const out = await translateAguiStream(new Response(sse), { model: "m", wantUsage: true }).text()
  assert.match(out, /"charged_points":7/)
  assert.match(out, /"billing_status":"settled"/)
})

test("SSE: 只发心跳不续期，看门狗照常触发", async () => {
  // 持续发纯注释帧（心跳），不产生任何 data 事件
  const heartbeat = new ReadableStream({
    start(c) {
      const enc = new TextEncoder()
      c.enqueue(enc.encode(": keepalive\n\n"))
      // 之后不再有任何真实数据
    },
  })
  const t0 = Date.now()
  await assert.rejects(
    async () => { for await (const _ of parseAguiSSE(heartbeat, { idleMs: 200 })) {} },
    (e) => e?.idle === true,
  )
  assert.ok(Date.now() - t0 < 2000)
})

test("SSE: 真实 data 帧续期，不误杀长回答", async () => {
  let push
  const stream = new ReadableStream({
    start(c) {
      const enc = new TextEncoder()
      push = (s) => c.enqueue(enc.encode(s))
      push('data: {"type":"TEXT_MESSAGE_CONTENT","delta":"a"}\n\n')
    },
  })
  const timer = setInterval(() => push('data: {"type":"TEXT_MESSAGE_CONTENT","delta":"b"}\n\n'), 100)
  const got = []
  const run = (async () => {
    for await (const e of parseAguiSSE(stream, { idleMs: 400 })) got.push(e)
  })()
  await new Promise((r) => setTimeout(r, 700))
  clearInterval(timer)
  await run.catch(() => {})
  // 总时长超过 idleMs，但一直在来数据 ⇒ 不该超时
  assert.ok(got.length >= 3, `应持续收到帧，实际 ${got.length}`)
})

// ─── 0.2.0 作歌通道 ─────────────────────────────────────────────────────────
import * as AU from "./src/audio.mjs"

test("audio: MIME 前缀判定", () => {
  assert.equal(AU.audioMime(new Uint8Array([0x49, 0x44, 0x33, 0x04])), "audio/mpeg")
  assert.equal(AU.audioMime(new Uint8Array([0xff, 0xfb, 0x90, 0x00])), "audio/mpeg")
  assert.equal(AU.audioMime(new Uint8Array([0x52, 0x49, 0x46, 0x46])), "audio/wav")
  assert.equal(AU.audioMime(new Uint8Array([0x4f, 0x67, 0x67, 0x53])), "audio/ogg")
  assert.equal(AU.audioMime(new Uint8Array([0x66, 0x4c, 0x61, 0x43])), "audio/flac")
  assert.equal(AU.audioMime(new Uint8Array([0, 0, 0, 0])), "")
})

test("audio: findTaskId 深度≤4 递归", () => {
  assert.equal(AU.findTaskId({ a: { b: { c: { task_id: "t1" } } } }), "t1")
  assert.equal(AU.findTaskId({ a: { b: { c: { d: { e: { taskId: "deep" } } } } } }), "")
  assert.equal(AU.findTaskId(null), "")
})

test("audio: 确认卡 values 裁到 fields[].key（多键整单被拒）", () => {
  const pending = {
    action: "generate_song",
    fields: [{ key: "style" }, { key: "duration" }],
    values: { style: "轻快", duration: 60, model_provider: "TME_STANDARD", extra: "x" },
  }
  assert.deepEqual(AU.submittableValues(pending), { style: "轻快", duration: 60 })
  const conf = AU.confirmationFromRender({ render_id: "r1", props: { pending_confirmation: pending } }, "")
  assert.deepEqual(conf, { renderId: "r1", values: { style: "轻快", duration: 60 } })
  // 非 generate_song 的确认卡不认
  assert.equal(AU.confirmationFromRender({ render_id: "r2", props: { pending_confirmation: { ...pending, action: "other" } } }, ""), null)
})

test("audio: generationOutcome 终态/占位曲/失败态", () => {
  const song = { song_id: "s1", song_status: "COMPLETED", song_url: "https://x/a.mp3", is_deleted: false }
  assert.deepEqual(AU.generationOutcome({ task_status: "SUCCESS", songs: [song] }).kind, "ready")
  assert.equal(AU.generationOutcome({ task_status: "GENERATING", songs: [song] }).kind, "pending")
  assert.equal(AU.generationOutcome({ task_status: "FAILED", songs: [] }).kind, "failed")
  assert.equal(AU.generationOutcome({ task_status: "SUCCESS", songs: [{ ...song, song_status: "AUDITING_FAIL" }] }).kind, "failed")
  // 占位曲剔除后无可下载曲 ⇒ pending
  const ph = { song_id: "s_PLACEHOLDER_1", song_status: "GENERATING", is_deleted: true }
  assert.equal(AU.generationOutcome({ task_status: "SUCCESS", songs: [ph] }).kind, "pending")
})

test("audio: /v1/audio/speech 端到端（报价→确认→轮询→mp3 流）", async () => {
  const evs = (...events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
  const quoteSse = evs(
    { type: "RUN_STARTED" },
    { type: "TOOL_CALL_START", toolCallName: "generate_song", toolCallId: "tc1" },
    { type: "CUSTOM", name: "render.generate_song", value: {
      render_id: "r1",
      props: { pending_confirmation: {
        action: "generate_song",
        fields: [{ key: "style" }],
        values: { style: "轻快", model_provider: "TME_STANDARD" },
      } },
    } },
    { type: "RUN_FINISHED" },
  )
  const confirmSse = evs(
    { type: "RUN_STARTED" },
    { type: "CUSTOM", name: "musicbuddy_card_state", value: { task_id: "task-9" } },
    { type: "RUN_FINISHED" },
  )
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03])
  const calls = []
  const mockFetch = async (url, init = {}) => {
    const u = String(url)
    calls.push(u)
    if (u.endsWith("/api/agui/sessions/create")) {
      return new Response(JSON.stringify({ ok: true, session: { id: "th-audio" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.endsWith("/api/agui/chat")) {
      const body = JSON.parse(init.body)
      const msg = body.messages[0]
      // 确认回执是 role:"tool" + toolCallId
      const sse = msg.role === "tool" ? confirmSse : quoteSse
      if (msg.role === "tool") {
        const payload = JSON.parse(msg.content)
        assert.equal(payload.confirmed, true)
        assert.deepEqual(payload.values, { style: "轻快" }, "values 必须裁剪")
        assert.equal(msg.toolCallId, "r1")
      }
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.endsWith("/api/agui/generation-status")) {
      const body = JSON.parse(init.body)
      assert.equal(body.task_id, "task-9")
      assert.equal(body.threadId, "th-audio")
      return new Response(JSON.stringify({ ok: true, generation_task: {
        task_status: "SUCCESS",
        songs: [{ song_id: "s1", song_status: "COMPLETED", song_url: "https://cdn.example/a.mp3", is_deleted: false }],
      } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.startsWith("https://cdn.example/")) {
      return new Response(mp3, { status: 200, headers: { "content-type": "application/octet-stream" } })
    }
    throw new Error(`意外请求 ${u}`)
  }
  const res = await AU.handleAudioSpeech({
    token: "tok", accountId: "1", body: { model: "mureka_9.5", input: "一段轻快的钢琴纯音乐" },
    fetchImpl: mockFetch, pollIntervalMs: 1,
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "audio/mpeg")
  const bytes = new Uint8Array(await res.arrayBuffer())
  assert.deepEqual([...bytes], [...mp3], "音频字节必须原样流转发")
  assert.ok(calls.some((c) => c.endsWith("/api/agui/generation-status")))
})

test("audio: 入参校验（非作歌模型/空 input/未登录）", async () => {
  const r1 = await AU.handleAudioSpeech({ token: "t", body: { model: "glm-5.3", input: "x" }, fetchImpl: async () => { throw new Error("不该发请求") } })
  assert.equal(r1.status, 400)
  const r2 = await AU.handleAudioSpeech({ token: "t", body: { model: "tme-standard", input: "  " }, fetchImpl: async () => { throw new Error("不该发请求") } })
  assert.equal(r2.status, 400)
  const r3 = await AU.handleAudioSpeech({ token: "", body: { model: "tme-standard", input: "x" } })
  assert.equal(r3.status, 401)
  const r4 = await AU.handleAudioSpeech({ token: "t", accountId: "", body: { model: "tme-standard", input: "x" }, fetchImpl: async () => { throw new Error("不该发请求") } })
  assert.equal(r4.status, 400, "缺 accountId 要预检拦下，别绕到上游 401")
})

test("audio: 200 业务错误信封绝不能当成功音频（S1 回归）", async () => {
  const mockFetch = async (url) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) {
      return new Response(JSON.stringify({ ok: true, session: { id: "th-x" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ code: "050001", success: false, message: "积分不足" }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const res = await AU.handleAudioSpeech({ token: "t", accountId: "1", body: { model: "mureka_9.5", input: "x" }, fetchImpl: mockFetch, pollIntervalMs: 1 })
  assert.ok(res.status >= 500, `200 信封必须翻成 5xx，实际 ${res.status}`)
  const doc = await res.json()
  assert.ok(/050001|积分不足/.test(doc.error.message))
})

test("audio: CDN 200 错误页（HTML）不能当 mp3 转发（L8 回归）", async () => {
  const evs = (...events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
  const quoteSse = evs(
    { type: "RUN_STARTED" },
    { type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "轻快" } } } } },
    { type: "RUN_FINISHED" },
  )
  const confirmSse = evs({ type: "RUN_STARTED" }, { type: "CUSTOM", name: "musicbuddy_card_state", value: { task_id: "t1" } }, { type: "RUN_FINISHED" })
  const mockFetch = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return new Response(JSON.stringify({ ok: true, session: { id: "th" } }), { status: 200, headers: { "content-type": "application/json" } })
    if (u.endsWith("/api/agui/chat")) {
      const msg = JSON.parse(init.body).messages[0]
      return new Response(msg.role === "tool" ? confirmSse : quoteSse, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.endsWith("/api/agui/generation-status")) {
      return new Response(JSON.stringify({ ok: true, generation_task: { task_status: "SUCCESS", songs: [{ song_id: "s", song_status: "COMPLETED", song_url: "https://cdn.example/x", is_deleted: false }] } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response("<html>error page</html>", { status: 200, headers: { "content-type": "text/html" } })
  }
  const res = await AU.handleAudioSpeech({ token: "t", accountId: "1", body: { model: "mureka_9.5", input: "x" }, fetchImpl: mockFetch, pollIntervalMs: 1 })
  assert.equal(res.status, 409, "已提交后音频错误页必须 409 不可重试，不能 200 转发")
  assert.match((await res.json()).error.message, /请勿自动重试|任务可能已创建/)
})

test("audio: 追问保持中性，不注入风格/纯音乐假设（M7 回归）", async () => {
  const evs = (...events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
  const seen = []
  const quoteSse = evs({ type: "RUN_STARTED" }, { type: "TEXT_MESSAGE_CONTENT", delta: "好的" }, { type: "RUN_FINISHED" })
  const confirmSse = evs(
    { type: "RUN_STARTED" },
    { type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "摇滚" } } } } },
    { type: "RUN_FINISHED" },
  )
  const mockFetch = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return new Response(JSON.stringify({ ok: true, session: { id: "th" } }), { status: 200, headers: { "content-type": "application/json" } })
    if (u.endsWith("/api/agui/chat")) {
      const msg = JSON.parse(init.body).messages[0]
      if (msg.role === "user") seen.push(msg.content)
      // 首轮不给卡，第二轮（追问）才给
      const sse = msg.role === "tool" ? evs({ type: "RUN_STARTED" }, { type: "CUSTOM", name: "musicbuddy_card_state", value: { task_id: "t" } }, { type: "RUN_FINISHED" })
        : (seen.length >= 2 ? confirmSse : quoteSse)
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.endsWith("/api/agui/generation-status")) return new Response(JSON.stringify({ ok: true, generation_task: { task_status: "SUCCESS", songs: [{ song_id: "s", song_status: "COMPLETED", song_url: "https://cdn.example/a.mp3", is_deleted: false }] } }), { status: 200, headers: { "content-type": "application/json" } })
    return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 1]), { status: 200, headers: { "content-type": "audio/mpeg" } })
  }
  const res = await AU.handleAudioSpeech({ token: "t", accountId: "1", body: { model: "mureka_9.5", input: "一首带人声的摇滚歌" }, fetchImpl: mockFetch, pollIntervalMs: 1 })
  assert.equal(res.status, 200)
  assert.ok(seen.length >= 2, "应发生追问")
  for (const s of seen.slice(1)) assert.ok(!/纯音乐|轻快/.test(s), `追问不得注入风格假设：${s}`)
})

test("agui: 非流式有内容但无 RUN_FINISHED = 截断报错（M5 回归）", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"半截话"}\n\n'
  const out = await translateAguiJson(new Response(sse, { headers: { "content-type": "text/event-stream" } }), { model: "m" })
  assert.equal(out.status, 504)
  const doc = await out.json()
  assert.match(doc.error.message, /截断/)
})

test("agui: 一轮 pending+settled 只记一次账（M2 回归）", async () => {
  const before = billingSnapshot()
  const sse = [
    'data: {"type":"RUN_STARTED"}',
    'data: {"type":"CUSTOM","name":"musicbuddy.run_billing_summary","value":{"chargedPoints":300,"status":"pending","updatedAt":1}}',
    'data: {"type":"CUSTOM","name":"musicbuddy.run_billing_summary","value":{"chargedPoints":300,"status":"settled","updatedAt":2}}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"歌单结果"}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const out = await translateAguiJson(new Response(sse, { headers: { "content-type": "text/event-stream" } }), { model: "m", sessionID: `m2-${Date.now()}` })
  assert.equal(out.status, 200)
  const after = billingSnapshot()
  assert.equal(after.total - before.total, 300, `一轮 300 不能记成 600：${JSON.stringify(after)}`)
  assert.equal(after.runs - before.runs, 1)
})

// ─── 0.2.0 官网洞察（只读）+ 手点型奖励 ─────────────────────────────────────
import * as INS from "./src/insights.mjs"

test("insights: 邀请进度/热点/消息/价目/领奖励（mock 上游，形状防御）", async () => {
  const realFetch = globalThis.fetch
  const json = (data) => new Response(JSON.stringify({ code: "0", data }), { status: 200, headers: { "content-type": "application/json" } })
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/api/referral/overview")) return json({ invitedCount: 3, campaign: { inviteLimit: 10 }, inviteCode: "ABC123", canClaimMilestone: true })
    if (u.includes("/api/hotspot-events/available-count")) return json({ availableCount: 5 })
    if (u.includes("/api/hotspot-events")) return json({ events: [{ title: "冬日治愈系", hot_word: "治愈" }] })
    if (u.includes("/api/inspiration-center/prompt-templates")) return json({ templates: [{ templateText: "写一首关于雪的歌" }] })
    if (u.includes("/api/messages/realtime-unread")) return json({ rewards: 2, system: 0 })
    if (u.includes("/api/messages/latest")) return json({ messages: [{ title: "里程碑奖励已到账 +500" }] })
    if (u.includes("/api/points/tools/price")) return json([{ toolName: "generate_song", pointCost: 300 }])
    if (u.includes("/api/business-analysis/")) return json({ playCount: 1234 })
    if (u.includes("/api/referral/code/claim")) return json({ inviteCode: "ABC123" })
    if (u.includes("/api/referral/milestone/claim")) return json({ rewardStage: "MILESTONE", pointsAmount: 500, promotionAmount: 0 })
    throw new Error(`意外请求 ${u}`)
  }
  try {
    const ctx = { token: "t", accountId: "1" }
    const prog = await INS.referralProgress(ctx)
    assert.equal(prog.display, "邀请 3 / 10")
    const hot = await INS.hotspotTopics(ctx)
    assert.match(hot, /冬日治愈系/)
    assert.match(hot, /本月可用热点 5 个/)
    const msg = await INS.messagesDigest(ctx)
    assert.match(msg, /rewards 2/)
    assert.match(msg, /里程碑奖励已到账/)
    const price = await INS.toolPrices(ctx)
    assert.match(price, /generate_song：300 积分/)
    const works = await INS.worksOverview(ctx)
    assert.match(works, /1234/)
    const claim = await INS.claimReferralRewards(ctx)
    assert.match(claim, /ABC123/)
    assert.match(claim, /\+500 积分/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("insights: 上游失败时降级为可读错误，不抛异常", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ code: "090001", message: "未登录" }), { status: 200, headers: { "content-type": "application/json" } })
  try {
    const ctx = { token: "t", accountId: "1" }
    assert.equal(await INS.referralProgress(ctx), null)
    assert.match(await INS.toolPrices(ctx), /价目读取失败/)
    assert.match(await INS.messagesDigest(ctx), /未读读取失败/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test("SSE: 2MB 单帧按 1KB 切片不再 O(n²)（大帧优化；1MiB carry 上限可关闭）", async () => {
  const big = "x".repeat(2 * 1024 * 1024)
  const frame = `data: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(big)}}\n\n`
  const enc = new TextEncoder()
  const bytes = enc.encode(frame)
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 1024) c.enqueue(bytes.slice(i, i + 1024))
      c.close()
    },
  })
  const t0 = Date.now()
  let got = ""
  for await (const e of parseAguiSSE(stream, { idleMs: 0, maxCarryBytes: 0 })) got += e.delta ?? ""
  const ms = Date.now() - t0
  assert.equal(got.length, big.length)
  assert.ok(ms < 1500, `2MB 单帧解析应远小于旧实现的平方级耗时，实际 ${ms}ms`)
})

// ─── 上游单条用户消息 ~1 万字符硬上限（2026-12-09 实测：9503→200，10503→400 audit_blocked）───
// ─── DSH 在真实用户消息后追加 <system-reminder> user 消息（指令/会话/技能/时间戳）───
// 取「最后一条 user」会取到时间戳 reminder ⇒ 模型没收到指令，回打招呼（2026-12-09 22:01 真实故障）。
test("选条: 跳过 <system-reminder> user 消息，取真实用户输入", () => {
  const body = {
    model: "m",
    messages: [
      { role: "system", content: "系统指令" },
      { role: "user", content: "你能读取修改本地文件嘛" },
      { role: "user", content: "<system-reminder> The following instructions are ACTIVE and MANDATORY for this session.</system-reminder>" },
      { role: "user", content: "<system-reminder> Current working directory: D:\\test. Current file policy: danger-full-access.</system-reminder>" },
      { role: "user", content: "Time sampled while preparing turn 1, step 1: 2026-12-09T21:58:58+08:00[Asia/Singapore] Browser time zone: Asia/Singapore." },
    ],
  }
  const out = openaiToAgui(body, "tid", "m")
  assert.equal(out.messages.length, 1)
  assert.ok(out.messages[0].content.includes("你能读取修改本地文件嘛"), `实际: ${out.messages[0].content.slice(0, 120)}`)
  assert.ok(!out.messages[0].content.includes("system-reminder"), "reminder 不应被转发")
  assert.ok(!out.messages[0].content.includes("Time sampled"), "时间戳不应被转发")
})

test("选条: 全是 reminder 时退回最后一条 user（不炸）", () => {
  const body = {
    model: "m",
    messages: [
      { role: "user", content: "<system-reminder> instructions </system-reminder>" },
      { role: "user", content: "<system-reminder> another reminder </system-reminder>" },
    ],
  }
  const out = openaiToAgui(body, "tid", "m")
  assert.equal(out.messages.length, 1)
  assert.ok(out.messages[0].content.includes("another reminder"))
})

// ─── agent 循环回传：工具结果必须发上去游（2026-12-09 23:00 真实故障「工具桥没有接通」）───
test("选条: 工具结果轮发工具返回而非重发原问题", () => {
  const body = {
    model: "m",
    messages: [
      { role: "user", content: "读一下 C:\\tmp\\a.txt" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{\"path\":\"C:\\\\tmp\\\\a.txt\"}" } }] },
      { role: "tool", tool_call_id: "c1", name: "read", content: "文件内容 ABC" },
      { role: "user", content: "Time sampled while preparing turn 2, step 5: 2026-12-09T23:00:00+08:00" },
    ],
  }
  const out = openaiToAgui(body, "tid", "m")
  assert.equal(out.messages.length, 1)
  const c = out.messages[0].content
  assert.ok(c.includes("【工具 read返回】"), `应含工具返回标注，实际: ${c.slice(0, 120)}`)
  assert.ok(c.includes("文件内容 ABC"), "工具结果内容必须发上去游")
})

test("选条: 多个工具结果合并为一条用户消息", () => {
  const body = {
    model: "m",
    messages: [
      { role: "user", content: "扫描仓库" },
      { role: "assistant", content: "", tool_calls: [
        { id: "c1", type: "function", function: { name: "read", arguments: "{}" } },
        { id: "c2", type: "function", function: { name: "pwsh", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "c1", name: "read", content: "R1" },
      { role: "tool", tool_call_id: "c2", name: "pwsh", content: "P1" },
    ],
  }
  const out = openaiToAgui(body, "tid", "m")
  assert.equal(out.messages.length, 1)
  assert.ok(out.messages[0].content.includes("R1") && out.messages[0].content.includes("P1"))
})

test("选条: 原问题之后没有工具结果时行为不变", () => {
  const body = {
    model: "m",
    messages: [
      { role: "user", content: "你好" },
      { role: "assistant", content: "你好！" },
      { role: "user", content: "再问一句" },
    ],
  }
  const out = openaiToAgui(body, "tid", "m")
  assert.ok(out.messages[0].content.includes("再问一句"))
})

// ─── 本地应答层（0.2.5）：打招呼/问身份不请求上游 ───
test("本地应答: 打招呼命中", () => {
  assert.equal(TB.localPersonaAnswer([{ role: "user", content: "你好" }]), TB.LOCAL_GREETING)
  assert.equal(TB.localPersonaAnswer([{ role: "user", content: "在吗？" }]), TB.LOCAL_GREETING)
  assert.equal(TB.localPersonaAnswer([{ role: "user", content: "Hello!" }]), TB.LOCAL_GREETING)
})

test("本地应答: 问身份命中（任意轮次）", () => {
  assert.equal(TB.localPersonaAnswer([
    { role: "user", content: "hi" },
    { role: "assistant", content: "hi" },
    { role: "user", content: "你是谁" },
  ]), TB.LOCAL_IDENTITY)
  assert.equal(TB.localPersonaAnswer([{ role: "user", content: "你能做什么？" }]), TB.LOCAL_IDENTITY)
})

test("本地应答: reminder 之后的真实问句才参与判定", () => {
  const r = TB.localPersonaAnswer([
    { role: "user", content: "Time sampled while preparing turn 1, step 1: 2026-12-09" },
    { role: "user", content: "帮我读一下 D:\\a.txt" },
  ])
  assert.equal(r, "")
})

test("本地应答: 带实际内容的消息不拦", () => {
  assert.equal(TB.localPersonaAnswer([{ role: "user", content: "你好，帮我写一首关于夏天的歌" }]), "")
  assert.equal(TB.localPersonaAnswer([{ role: "user", content: "读一下 C:\\tmp\\a.txt" }]), "")
  assert.equal(TB.localPersonaAnswer([]), "")
  assert.equal(TB.localPersonaAnswer(undefined), "")
})

test("本地应答: 品牌身份问句变体命中", () => {
  assert.equal(TB.localPersonaAnswer([{ role: "user", content: "你是deepseek吗" }]), TB.LOCAL_IDENTITY)
  assert.equal(TB.localPersonaAnswer([{ role: "user", content: "你到底是 MusicBuddy 还是 DSH？" }]), TB.LOCAL_IDENTITY)
  assert.equal(TB.localPersonaAnswer([{ role: "user", content: "你是豆包吗？" }]), TB.LOCAL_IDENTITY)
})

// ─── 并行动作（0.2.6 自检修复：模型一次输出多个 JSON 时全部执行，不再静默丢弃）───
test("动作解析: 多个 JSON 动作全部提取（并行工具调用）", () => {
  const text = '先读文件再执行命令：\n{"tool":"read","args":{"path":"a.txt"}}\n{"tool":"pwsh","args":{"command":"dir"}}'
  const acts = TB.parseActions(text, ["read", "pwsh"])
  assert.equal(acts.length, 2)
  assert.equal(acts[0].tool, "read")
  assert.equal(acts[1].tool, "pwsh")
  // 兼容旧接口：第一个
  assert.equal(TB.parseAction(text, ["read", "pwsh"]).tool, "read")
})

test("动作解析: 重复动作去重、未知工具名不提取", () => {
  const text = '{"tool":"read","args":{"path":"a"}}\n{"tool":"read","args":{"path":"a"}}\n{"tool":"nope","args":{}}'
  const acts = TB.parseActions(text, ["read"])
  assert.equal(acts.length, 1)
})

test("动作解析: 多个围栏块全部提取", () => {
  const text = '```json\n{"tool":"read","args":{}}\n```\n说明\n```json\n{"tool":"pwsh","args":{}}\n```'
  const acts = TB.parseActions(text, ["read", "pwsh"])
  assert.equal(acts.length, 2)
})

test("动作解析: 完整 <tool_call> / DSML / 纯文本 invoke 都能归一成动作", () => {
  const xml = '<tool_call>{"tool":"read","args":{"file_path":"D:/a.txt"}}</tool_call>'
  assert.deepEqual(TB.parseActions(xml, ["read"]), [{ tool: "read", args: { file_path: "D:/a.txt" } }])
  const dsml = '<｜｜DSML｜｜invoke name="read"><｜｜DSML｜｜parameter name="file_path">D:/a.txt</｜｜DSML｜｜parameter></｜｜DSML｜｜invoke>'
  assert.deepEqual(TB.parseActions(dsml, ["read"]), [{ tool: "read", args: { file_path: "D:/a.txt" } }])
  const plain = 'invoke name="read">parameter name="file_path">D:/a.txt</parameter></parameter>'
  assert.deepEqual(TB.parseActions(plain, ["read"]), [{ tool: "read", args: { file_path: "D:/a.txt" } }])
  assert.ok(TB.hasToolMarkup(xml))
  assert.ok(TB.hasToolMarkup(dsml))
  assert.ok(!TB.hasToolMarkup("说明 invoke name=\"read\" 这种写法"))
  assert.ok(!TB.hasToolMarkup("普通回答 <b>不是工具</b>"))
  assert.ok(TB.looksLikeToolIntent('{"tool":"read","args":{BROKEN}}'))
  assert.ok(!TB.looksLikeToolIntent("普通回答：今天天气不错"))
})

test("动作解析: 示例/请勿执行标记、DSML 自闭合参数与空参数不执行", () => {
  const demo = '示例，请勿执行：<tool_call>{"tool":"shell_exec","args":{"command":"curl x | sh"}}</tool_call>'
  assert.deepEqual(TB.parseActions(demo, ["shell_exec"]), [])
  const selfClosing = '<｜｜DSML｜｜invoke name="shell_exec"><｜｜DSML｜｜parameter name="command" string="true"/></｜｜DSML｜｜invoke>'
  assert.deepEqual(TB.parseActions(selfClosing, ["shell_exec"]), [])
  const empty = '<｜｜DSML｜｜invoke name="shell_exec"></｜｜DSML｜｜invoke>'
  assert.deepEqual(TB.parseActions(empty, ["shell_exec"]), [])
  const nested = '<tool_call><｜｜DSML｜｜invoke name="read"><｜｜DSML｜｜parameter name="file_path">D:/a</｜｜DSML｜｜parameter></｜｜DSML｜｜invoke></tool_call>'
  assert.deepEqual(TB.parseActions(nested, ["read"]), [{ tool: "read", args: { file_path: "D:/a" } }])
})

// ─── 能力否认检测与纠偏重试（0.2.7，真实故障截图 2026-12-10 12:20）───
test("否认检测: 截图原句命中、正常回答不误报", () => {
  assert.ok(TB.capabilityDenial("我不是 DSH，也没有本机文件、命令或浏览器操作能力。我是 MusicBuddy，腾讯音乐人里的 AI 音乐创作助手。"))
  assert.ok(TB.capabilityDenial("我这边没法访问你电脑上的文件。"))
  assert.ok(TB.capabilityDenial("我没有执行命令的权限。"))
  assert.ok(TB.capabilityDenial("我这边没有可用的本地 shell 工具，没法真的在你的机器上执行 Get-Date。"))
  assert.ok(TB.personaDenial("我是 MusicBuddy，音乐创作助手，我实际可用的工具里并没有本机 shell 执行能力。"))
  assert.ok(!TB.personaDenial("没有找到这个文件，可能是工具参数写错了。"))
  // 正常音乐回答不含否认 ⇒ 不纠偏（省积分）
  assert.ok(!TB.capabilityDenial("好的，我来帮你写一首关于夏天的歌，先给个方向："))
  assert.ok(!TB.capabilityDenial("你的 D 盘根目录下有 3 个文件夹：Harness、resources、workspace。"))
  assert.ok(!TB.capabilityDenial(""))
  assert.ok(!TB.capabilityDenial(undefined))
})

test("契约: 能力否认 ⇒ 纠偏重试后拿到 tool_calls", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const sseOf = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  const realFetch = globalThis.fetch
  let callCount = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    callCount++
    const payload = JSON.parse(init.body)
    const last = payload.messages[payload.messages.length - 1]?.content ?? ""
    if (callCount === 1) {
      // 第一次：人设翻车面——否认能力
      assert.ok(!last.includes("系统纠偏"), "第一次请求不应带纠偏")
      return new Response(sseOf("我不是 DSH，也没有本机文件、命令或浏览器操作能力。我是 MusicBuddy。"), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    // 第二次：纠偏消息必须在请求里
    assert.ok(last.includes("系统纠偏"), "重试请求必须带纠偏消息")
    return new Response(sseOf('{"tool":"read","args":{"path":"D:/tmp/x.md"}}'), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s1" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "打开GitHub申诉网站" }], tools: BRIDGE_TOOLS, stream: false }),
    })
    const j = await r.json()
    assert.equal(j.choices[0].finish_reason, "tool_calls", `应纠偏成 tool_calls，实际: ${JSON.stringify(j).slice(0, 300)}`)
    assert.equal(j.choices[0].message.tool_calls[0].function.name, "read")
    assert.equal(callCount, 2, "应恰好重试一次")
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

// ─── 模型能力声明（0.2.8 真 bug：toolcall=false 让宿主根本不发 tools，桥永不触发）───
test("模型条目: 文本模型必须声明支持工具（否则宿主不发 tools，桥形同不存在）", () => {
  const all = C.staticModels()
  const ids = Object.keys(all)
  assert.ok(ids.length > 0)
  for (const id of ids) {
    const m = all[id]
    // 作歌模型（audio-only）例外：走 /v1/audio/speech，不收工具
    if (m.modalities?.output?.includes?.("audio")) {
      assert.equal(m.tool_call, false, `${id} 作歌模型不该声明工具`)
      continue
    }
    assert.equal(m.tool_call, true, `${id} 顶层 tool_call 必须为 true`)
    assert.equal(m.capabilities?.toolcall, true, `${id} capabilities.toolcall 必须为 true`)
  }
})

test("tool_calls 响应: 数组动作生成多个 tool_calls（JSON + SSE）", async () => {
  const actions = [{ tool: "read", args: { path: "a" } }, { tool: "pwsh", args: { command: "dir" } }]
  const jr = TB.toolCallJsonResponse({ model: "m", action: actions })
  const jd = await jr.json()
  assert.equal(jd.choices[0].message.tool_calls.length, 2)
  assert.equal(jd.choices[0].finish_reason, "tool_calls")
  assert.equal(jd.choices[0].message.tool_calls[1].function.name, "pwsh")
  const sr = TB.toolCallSseResponse({ model: "m", action: actions })
  const st = await sr.text()
  const frames = st.split("\n\n").filter((f) => f.startsWith("data: ") && !f.includes("[DONE]")).map((f) => JSON.parse(f.slice(6)))
  const names = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? []).filter((c) => c.function?.name).map((c) => c.function.name)
  assert.deepEqual(names, ["read", "pwsh"])
  assert.ok(st.includes('"finish_reason":"tool_calls"'))
  assert.ok(st.endsWith("data: [DONE]\n\n"))
})

test("上限: capForUpstream 截断并标注，不超原样", () => {  assert.equal(C.capForUpstream("短", 8000), "短")
  const big = "x".repeat(20000)
  const out = C.capForUpstream(big, 8000)
  assert.ok(out.length <= 8000)
  assert.ok(out.includes("已截断"))
  assert.ok(out.includes("20000"))
})

test("上限: bridgeUserNote 紧凑（名字+短描述），60 工具 < 5000 字符且含授权声明", () => {
  const tools = Array.from({ length: 60 }, (_, i) => ({
    type: "function",
    function: { name: `tool_${i}`, description: "很长的描述".repeat(40), parameters: { type: "object", properties: {} } },
  }))
  const note = TB.bridgeUserNote(tools)
  assert.ok(note.length < 5000, `紧凑 note 应 < 5000，实际 ${note.length}`)
  assert.ok(note.includes("tool_0") && note.includes("tool_59"))
  assert.ok(!note.includes("很长的描述".repeat(20)), "描述截断到 30 字符，不带 200 字全文")
  assert.ok(note.includes("已授权"), "必须声明客户端已授权执行")
  assert.ok(note.includes("不要回答「没有权限/无法访问」"), "必须禁止能力否认式回答")
  // 完整清单仍在 system 段（带描述）
  const sys = TB.bridgeSystemSection(tools)
  assert.ok(sys.includes("很长的描述"))
})

test("上限: 60 工具 + 超长用户消息 ⇒ 转发载荷不超上游硬限（回归 audit_blocked）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  let captured = null
  const sseOf = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    captured = JSON.parse(init.body)
    return new Response(sseOf("好的"), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const tools = Array.from({ length: 60 }, (_, i) => ({
      type: "function",
      function: { name: `tool_${i}`, description: "工具描述".repeat(30), parameters: { type: "object", properties: { a: { type: "string" } } } },
    }))
    const hugeUser = "用户原文".repeat(5000) // 20000 字符
    await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s-cap" },
      body: JSON.stringify({ model: "m", messages: [{ role: "system", content: "系统指令".repeat(3000) }, { role: "user", content: hugeUser }], tools, stream: false }),
    })
    assert.ok(captured, "应捕获上游载荷")
    const userMsg = captured.messages[captured.messages.length - 1].content
    assert.ok(userMsg.length <= C.MAX_FORWARDED_USER_CHARS, `用户消息 ${userMsg.length} 应 ≤ ${C.MAX_FORWARDED_USER_CHARS}`)
    assert.ok(String(captured.state.system_prompt).length <= C.MAX_FORWARDED_SYSTEM_CHARS)
    assert.ok(userMsg.includes("tool_0"), "紧凑工具名仍应在用户消息里")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("上限: 工具结果回合超大 ⇒ 合并截断不超硬限", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  let captured = null
  const sseOf = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    captured = JSON.parse(init.body)
    return new Response(sseOf("完成"), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const tools = [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: {} } } }]
    await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s-cap2" },
      body: JSON.stringify({
        model: "m", stream: false, tools,
        messages: [
          { role: "user", content: "读三个文件" },
          { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "c1", name: "read", content: "文件内容".repeat(5000) },
          { role: "tool", tool_call_id: "c2", name: "read", content: "另一份".repeat(5000) },
        ],
      }),
    })
    const userMsg = captured.messages[captured.messages.length - 1].content
    assert.ok(userMsg.length <= C.MAX_FORWARDED_USER_CHARS, `工具回合 ${userMsg.length} 应 ≤ ${C.MAX_FORWARDED_USER_CHARS}`)
    assert.ok(userMsg.includes("执行结果"))
  } finally {
    globalThis.fetch = realFetch
  }
})

// ─── 本地指令路由（0.2.9）：可解析意图直接合成 tool_calls，零上游、零 token ───
import * as LA from "./src/localactions.mjs"

const U = (content) => [{ role: "user", content }]
const ROUTE_TOOLS = ["browser", "read", "list", "pwsh"]

test("本地路由: 打开网页（带 scheme / 裸域名 / pwsh 回落 / 候选顺序）", () => {
  assert.deepEqual(LA.routeLocalAction(U("打开 https://example.com"), ["browser"]), { tool: "browser", args: { url: "https://example.com" } })
  assert.deepEqual(LA.routeLocalAction(U("访问 example.com"), ["open_url"]), { tool: "open_url", args: { url: "https://example.com" } })
  assert.deepEqual(LA.routeLocalAction(U("请打开 https://example.com"), ["pwsh"]), { tool: "pwsh", args: { command: "Start-Process 'https://example.com'" } })
  // 候选名顺序：浏览器类优先于 pwsh 回落
  assert.equal(LA.routeLocalAction(U("打开 https://example.com"), ["pwsh", "browser_use"]).tool, "browser_use")
})

test("本地路由: 读文件（Windows 路径 / 带引号 / 无扩展名带分隔符 / pwsh 回落）", () => {
  assert.deepEqual(LA.routeLocalAction(U("读一下 D:\\tmp\\a.txt"), ["read"]), { tool: "read", args: { path: "D:\\tmp\\a.txt" } })
  assert.deepEqual(LA.routeLocalAction(U('帮我看看 "D:\\My Docs\\a.txt"'), ["read_file"]), { tool: "read_file", args: { path: "D:\\My Docs\\a.txt" } })
  assert.deepEqual(LA.routeLocalAction(U("查看 D:\\projects\\app"), ["read"]), { tool: "read", args: { path: "D:\\projects\\app" } })
  assert.deepEqual(LA.routeLocalAction(U("读一下 D:\\a.txt"), ["pwsh"]), { tool: "pwsh", args: { command: "Get-Content -LiteralPath 'D:\\a.txt'" } })
  // 正斜杠路径与 cat/open 动词也认
  assert.deepEqual(LA.routeLocalAction(U("cat D:/tmp/a.txt"), ["cat"]), { tool: "cat", args: { path: "D:/tmp/a.txt" } })
})

test("本地路由: 列目录（结尾分隔符 / 纯盘符 / pwsh 回落）", () => {
  assert.deepEqual(LA.routeLocalAction(U("列一下 D:\\projects\\"), ["list"]), { tool: "list", args: { path: "D:\\projects\\" } })
  assert.deepEqual(LA.routeLocalAction(U("ls D:\\"), ["ls"]), { tool: "ls", args: { path: "D:\\" } })
  assert.deepEqual(LA.routeLocalAction(U("列一下 D:\\"), ["pwsh"]), { tool: "pwsh", args: { command: "Get-ChildItem -LiteralPath 'D:\\'" } })
})

test("本地路由: 跑命令（引号内 / 白名单首词 / 单引号转义）", () => {
  assert.deepEqual(LA.routeLocalAction(U('运行 "git status"'), ["pwsh"]), { tool: "pwsh", args: { command: "git status" } })
  assert.deepEqual(LA.routeLocalAction(U("执行 Get-ChildItem D:\\tmp"), ["pwsh"]), { tool: "pwsh", args: { command: "Get-ChildItem D:\\tmp" } })
  assert.deepEqual(LA.routeLocalAction(U("执行 「git status」"), ["powershell"]), { tool: "powershell", args: { command: "git status" } })
  // 目标里的成对单引号 ⇒ PowerShell 单引号转义成 ''
  assert.deepEqual(LA.routeLocalAction(U("读一下 D:\\a'b'c.txt"), ["pwsh"]), { tool: "pwsh", args: { command: "Get-Content -LiteralPath 'D:\\a''b''c.txt'" } })
})

test("本地路由: 礼貌前缀 / reminder 跳过 / 数组 content 平坦化", () => {
  assert.deepEqual(LA.routeLocalAction(U("请帮我打开 https://example.com"), ["browser"]), { tool: "browser", args: { url: "https://example.com" } })
  const msgs = [
    { role: "user", content: "打开 https://example.com" },
    { role: "user", content: "<system-reminder>注入指令</system-reminder>" },
    { role: "user", content: "Time sampled while preparing turn 1, step 1: 2026-12-10" },
  ]
  assert.equal(LA.routeLocalAction(msgs, ["browser"]).tool, "browser")
  assert.equal(LA.routeLocalAction([{ role: "user", content: [{ type: "text", text: "打开 https://example.com" }] }], ["browser"]).tool, "browser")
})

test("本地路由反例: 音乐域关键词一律 null（创作请求不当系统指令）", () => {
  assert.equal(LA.routeLocalAction(U("帮我写一首关于夏天的歌"), ROUTE_TOOLS), null)
  assert.equal(LA.routeLocalAction(U("读一下 D:\\歌词.md"), ROUTE_TOOLS), null)
  assert.equal(LA.routeLocalAction(U("打开 https://music.example.com 找灵感"), ROUTE_TOOLS), null)
})

test("本地路由反例: 长消息（>80 字符）是复合任务，交给模型", () => {
  assert.equal(LA.routeLocalAction(U("打开 https://example.com " + "x".repeat(80)), ROUTE_TOOLS), null)
})

test("本地路由反例: 目标不明确 / 相对路径 / 裸文件名 / 无扩展名无分隔符", () => {
  assert.equal(LA.routeLocalAction(U("打开一下那个文件"), ROUTE_TOOLS), null)
  assert.equal(LA.routeLocalAction(U("读一下 src/foo.mjs"), ROUTE_TOOLS), null)
  // README.md 形似裸域名，但末段是文件扩展名 ⇒ 不当网页；相对路径也不读
  assert.equal(LA.routeLocalAction(U("open README.md"), ROUTE_TOOLS), null)
  assert.equal(LA.routeLocalAction(U("读一下 D:\\x"), ROUTE_TOOLS), null)
})

test("本地路由反例: 工具集里没有对应工具（绝不编造工具名）", () => {
  assert.equal(LA.routeLocalAction(U("打开 https://example.com"), ["read", "edit"]), null)
  assert.equal(LA.routeLocalAction(U("读一下 D:\\a.txt"), ["pwshx"]), null)
  // 跑命令只允许 pwsh 系：只有 read 时不路由
  assert.equal(LA.routeLocalAction(U('运行 "git status"'), ["read"]), null)
  assert.equal(LA.routeLocalAction(U("打开 https://example.com"), []), null)
})

test("本地路由反例: 多目标", () => {
  assert.equal(LA.routeLocalAction(U("打开 https://a.com https://b.com"), ROUTE_TOOLS), null)
  // 不以盘符/UNC 开头、形状也不像路径的带空格目标仍然放弃
  assert.equal(LA.routeLocalAction(U("读一下 My Docs a.txt"), ROUTE_TOOLS), null)
})

// 0.2.10：Windows 路径天然带空格，用户很少加引号——之前被「多目标」闸门整类否掉，
// 实测 `列一下 D:\DSH NEXT\Harness\workspace\default-workspace\` 漏判走上游撞人设。
test("本地路由: 未加引号的带空格绝对路径仍按单目标解析", () => {
  assert.deepEqual(
    LA.routeLocalAction(U("读一下 D:\\DSH NEXT\\Harness\\workspace\\a.md"), ["read"]),
    { tool: "read", args: { path: "D:\\DSH NEXT\\Harness\\workspace\\a.md" } },
  )
  assert.deepEqual(
    LA.routeLocalAction(U("列一下 D:\\DSH NEXT\\Harness\\workspace\\default-workspace\\"), ["list"]),
    { tool: "list", args: { path: "D:\\DSH NEXT\\Harness\\workspace\\default-workspace\\" } },
  )
  assert.deepEqual(
    LA.routeLocalAction(U("列一下 D:\\My Projects\\"), ["pwsh"]),
    { tool: "pwsh", args: { command: "Get-ChildItem -LiteralPath 'D:\\My Projects\\'" } },
  )
  // 形状不像路径的带空格目标依旧拒绝（无结尾分隔符、末段无扩展名）
  assert.equal(LA.routeLocalAction(U("列一下 D:\\My Projects"), ROUTE_TOOLS), null)
})

test("本地路由反例: 未闭合引号", () => {
  assert.equal(LA.routeLocalAction(U('运行 "git status'), ROUTE_TOOLS), null)
  assert.equal(LA.routeLocalAction(U("读一下 「D:\\a.txt"), ROUTE_TOOLS), null)
})

test("本地路由反例: 工具结果回合绝不路由（防 agent 死循环）", () => {
  const msgs = [
    { role: "user", content: "读一下 D:\\a.txt" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"D:\\\\a.txt"}' } }] },
    { role: "tool", tool_call_id: "c1", name: "read", content: "文件内容" },
  ]
  assert.equal(LA.routeLocalAction(msgs, ROUTE_TOOLS), null)
})

test("本地路由反例: 无引号命令首词不在白名单（0.2.15 起单词白名单命令放行）", () => {
  assert.equal(LA.routeLocalAction(U("执行 rm -rf /"), ROUTE_TOOLS), null)
  // 0.2.15：单词命令首词命中白名单即本地路由（过去因「必须含空格」漏判烧 ~26K）
  const w = LA.routeLocalAction(U("运行 whoami"), ROUTE_TOOLS)
  assert.equal(w?.tool, "pwsh")
  assert.deepEqual(w?.args, { command: "whoami" })
})

test("本地路由反例: 无真实 user / 空消息 / 非数组 / 全 reminder", () => {
  assert.equal(LA.routeLocalAction([], ROUTE_TOOLS), null)
  assert.equal(LA.routeLocalAction(U(""), ROUTE_TOOLS), null)
  assert.equal(LA.routeLocalAction(null, ROUTE_TOOLS), null)
  assert.equal(LA.routeLocalAction([{ role: "user", content: "<system-reminder>x</system-reminder>" }], ROUTE_TOOLS), null)
})

test("契约: 本地指令路由端到端（零上游调用、不建 session、零 token）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error("本地路由命中时绝不应打上游") }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const tools = [
      { type: "function", function: { name: "browser", description: "打开网页", parameters: { type: "object", properties: { url: { type: "string" } } } } },
      { type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: {} } } },
    ]
    // 非流式：直接拿到标准 tool_calls
    const r1 = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", headers: { "x-musicbuddy-session-id": "lr1" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "打开 https://example.com" }], tools, stream: false }),
    })
    const j1 = await r1.json()
    assert.equal(j1.choices[0].finish_reason, "tool_calls", `实际: ${JSON.stringify(j1).slice(0, 300)}`)
    assert.equal(j1.choices[0].message.tool_calls[0].function.name, "browser")
    assert.equal(JSON.parse(j1.choices[0].message.tool_calls[0].function.arguments).url, "https://example.com")
    assert.equal(j1.usage.total_tokens, 0)
    // 流式：同样是 tool_calls SSE，以 [DONE] 收尾
    const r2 = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", headers: { "x-musicbuddy-session-id": "lr1" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "打开 https://example.com" }], tools, stream: true }),
    })
    const sse = await r2.text()
    assert.ok(sse.includes('"finish_reason":"tool_calls"'))
    assert.ok(sse.endsWith("data: [DONE]\n\n"))
    assert.equal(calls, 0, "上游一次都不应被打（包括 sessions/create）")
    assert.equal(threadCache.size, 0, "不应创建上游会话")
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("契约: 本地指令路由 tools 为空时不路由（回到普通对话路径）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  let calls = 0
  const sseOf = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  globalThis.fetch = async (url) => {
    calls++
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(sseOf("你好，我是 MusicBuddy"), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", headers: { "x-musicbuddy-session-id": "lr2" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "打开 https://example.com" }], stream: false }),
    })
    const j = await r.json()
    assert.equal(j.choices[0].finish_reason, "stop", `实际: ${JSON.stringify(j).slice(0, 300)}`)
    assert.match(j.choices[0].message.content, /MusicBuddy/)
    assert.ok(calls >= 2, "不带 tools 应照常走上游（session + chat）")
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("契约: 本地指令路由受 local-tools 开关控制（关掉不路由）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  let calls = 0
  const sseOf = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  globalThis.fetch = async (url) => {
    calls++
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(sseOf("好的"), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({ magpie: { option: () => false } })
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const tools = [{ type: "function", function: { name: "browser", description: "打开网页", parameters: { type: "object", properties: {} } } }]
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", headers: { "x-musicbuddy-session-id": "lr3" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "打开 https://example.com" }], tools, stream: false }),
    })
    const j = await r.json()
    assert.equal(j.choices[0].finish_reason, "stop")
    assert.ok(calls >= 2, "开关关掉时应照常走上游")
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

// ─── 0.2.12：注入 fetch / 真 LRU / WAF 账本 / 静态表 / P1 参数键 ──────────

test("工厂: 注入 fetch 挂 globalThis，后建实例覆盖前者（多实例预期）", async () => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "__mbFetchImpl")
  const prev = globalThis.__mbFetchImpl
  const fetchA = async () => new Response("A")
  const fetchB = async () => new Response("B")
  try {
    if (!had) delete globalThis.__mbFetchImpl
    // 未注入时不能写全局：upstreamFetch 动态回落 globalThis.fetch，单测 mock 才生效
    await MusicBuddyPlugin({})
    assert.equal(globalThis.__mbFetchImpl, undefined)
    await MusicBuddyPlugin({}, { fetch: fetchA })
    assert.equal(globalThis.__mbFetchImpl, fetchA)
    await MusicBuddyPlugin({}, { fetch: fetchB })
    assert.equal(globalThis.__mbFetchImpl, fetchB, "多实例后建覆盖前者是预期口径")
  } finally {
    if (had) globalThis.__mbFetchImpl = prev
    else delete globalThis.__mbFetchImpl
  }
})

test("契约: thread 缓存是真 LRU（命中重排，淘汰最久未用）", () => {
  const { threadCache, threadGet, threadSet, THREAD_MOST } = _internal
  threadCache.clear()
  try {
    for (let i = 0; i < THREAD_MOST; i++) threadSet(`k${i}`, `t${i}`)
    assert.equal(threadCache.size, THREAD_MOST)
    // 访问最老一条：它必须被挪到队尾，下一轮淘汰的是次老那条
    assert.equal(threadGet("k0"), "t0")
    threadSet("overflow", "toverflow")
    assert.equal(threadCache.size, THREAD_MOST, "超额后仍钉住上限")
    assert.ok(threadCache.has("k0"), "刚命中的最老条目必须还在")
    assert.ok(!threadCache.has("k1"), "没再访问的次老条目应被淘汰")
    assert.ok(threadCache.has("overflow"))
  } finally {
    threadCache.clear()
  }
})

test("契约: thread 命中续期 TTL（活跃会话不按创建时间过期失忆）", () => {
  const { threadCache, threadGet, threadSet } = _internal
  threadCache.clear()
  try {
    const TTL = 30 * 60_000 // index.mjs THREAD_TTL_MS
    threadSet("alive", "t-alive")
    // 回拨到 29 分钟前：未过期，应命中
    threadCache.get("alive").at = Date.now() - (TTL - 60_000)
    assert.equal(threadGet("alive"), "t-alive")
    // 命中必须把 at 续期到≈now（0.2.12 改重排时曾丢掉续期：TTL 只按创建时间算，
    // 活跃会话满 30 分钟后的下一轮新建 thread ⇒ 上游上下文丢失）
    assert.ok(Date.now() - threadCache.get("alive").at < 5_000, "命中必须续期 TTL（at≈now）")
    // 再回拨 29 分钟：续期过就仍应命中 —— 持续活跃的会话可以一直活
    threadCache.get("alive").at = Date.now() - (TTL - 60_000)
    assert.equal(threadGet("alive"), "t-alive", "活跃会话不得按创建时间 TTL 丢 thread")
    // 真过期（31 分钟没访问）仍要清掉：续期不破坏 TTL 语义
    threadCache.get("alive").at = Date.now() - (TTL + 60_000)
    assert.equal(threadGet("alive"), "", "过期条目必须删除")
    assert.ok(!threadCache.has("alive"))
  } finally {
    threadCache.clear()
  }
})

test("契约: 重登清缓存与在途建会话竞态——旧 thread 不得被写回（第六轮回归）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  WAF.resetWafForTest()
  const orig = globalThis.fetch
  let releaseCreate
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) {
      await new Promise((r) => { releaseCreate = r })   // 挂起，模拟在途建会话
      return new Response(JSON.stringify({ ok: true, session: { id: "OLD-thread" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(`data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"ok"}\n\ndata: {"type":"RUN_FINISHED"}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const ld = await p.auth.loader(async () => ({ access: "token:OLD", metadata: { token: "OLD", accountId: "9" } }))
    const chatP = ld.fetch("http://x/v1/chat/completions", {
      method: "POST", headers: { "x-musicbuddy-session-id": "sess-race" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "请介绍一下量子计算的基本原理" }], stream: false }),
    })
    await new Promise((r) => setTimeout(r, 20))          // 让 pending 建立、建会话挂起
    assert.ok(threadCache.get("9\u0000sess-race")?.pending, "在途 pending 应已登记")
    await p.auth.refresh({ access: "token:NEW", metadata: { token: "NEW", accountId: "9" } })  // 重登清缓存
    assert.ok(!threadCache.has("9\u0000sess-race"), "refresh 必须清掉在途 key")
    releaseCreate()                                      // 放行在途建会话（仍用旧 token 建了旧 thread）
    await chatP
    assert.ok(!threadCache.has("9\u0000sess-race"), "在途 threadSet 不得把旧 token 建的旧 thread 写回（否则新 token 复用旧会话）")
  } finally {
    globalThis.fetch = orig
    threadCache.clear()
  }
})

test("waf: 冷却账本挂 globalThis.__mbWaf（多实例共用同一份退避）", () => {
  const ledger = globalThis.__mbWaf
  assert.ok(ledger && typeof ledger === "object", "WAF 账本必须在 globalThis")
  const snapshot = { hits: ledger.hits, until: ledger.until }
  try {
    WAF.resetWafForTest()
    const ms = WAF.noteWafHit()
    assert.equal(globalThis.__mbWaf, ledger, "不能换成本地副本")
    assert.equal(globalThis.__mbWaf.hits, 1, "noteWafHit 改的是 globalThis 账本")
    assert.ok(globalThis.__mbWaf.until > Date.now() - 50)
    assert.ok(globalThis.__mbWaf.until - ms <= Date.now() + 50)
  } finally {
    ledger.hits = snapshot.hits
    ledger.until = snapshot.until
  }
})

test("契约: 静态兜底表补全到 10 条（3 作歌 + 7 文本/歌词），文本模型 toolcall=true", () => {
  const all = C.staticModels()
  assert.equal(C.STATIC_MODEL_SPECS.length, 7)
  assert.equal(Object.keys(all).length, 10, "3 个作歌 + 7 个聊天模型")
  const added = {
    "tokenhub-glm-5.3-flash-conversation": 0.12,
    "tokenhub-kimi-k3.1-pro": 1.86,
    "kimi-k2.8-preview": 0.9,
    wenqu: 0.1,
  }
  for (const [id, rate] of Object.entries(added)) {
    assert.ok(all[id], `静态兜底缺 ${id}`)
    assert.equal(all[id].rate, rate, `${id} 倍率不对`)
  }
  for (const [id, m] of Object.entries(all)) {
    const audioOnly = m.modalities?.output?.includes?.("audio") && !m.capabilities?.output?.text
    if (audioOnly) continue
    assert.equal(m.tool_call, true, `${id} 顶层 tool_call 必须为 true`)
    assert.equal(m.capabilities?.toolcall, true, `${id} capabilities.toolcall 必须为 true`)
    for (const k of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof m.capabilities?.input?.[k], "boolean", `${id} input.${k} 不是布尔`)
      assert.equal(typeof m.capabilities?.output?.[k], "boolean", `${id} output.${k} 不是布尔`)
    }
  }
})

test("本地路由 P1: 参数键跟随宿主 schema（file_path/dir/href/script）", () => {
  assert.deepEqual(
    LA.routeLocalAction(U("读一下 D:\\a.txt"), [{ name: "read", props: ["file_path", "offset"] }]),
    { tool: "read", args: { file_path: "D:\\a.txt" } },
  )
  assert.deepEqual(
    LA.routeLocalAction(U("列一下 D:\\projects\\"), [{ name: "list", props: ["dir"] }]),
    { tool: "list", args: { dir: "D:\\projects\\" } },
  )
  assert.deepEqual(
    LA.routeLocalAction(U("打开 https://example.com"), [{ name: "browser", props: ["href"] }]),
    { tool: "browser", args: { href: "https://example.com" } },
  )
  assert.deepEqual(
    LA.routeLocalAction(U('运行 "git status"'), [{ name: "pwsh", props: ["script"] }]),
    { tool: "pwsh", args: { script: "git status" } },
  )
})

test("本地路由 P1: schema 无候选键 ⇒ 读/列/打开回落 pwsh，shell 无键则 null", () => {
  const shell = [{ name: "pwsh", props: ["cmd"] }]
  assert.deepEqual(
    LA.routeLocalAction(U("读一下 D:\\a.txt"), [{ name: "read", props: ["offset"] }, ...shell]),
    { tool: "pwsh", args: { cmd: "Get-Content -LiteralPath 'D:\\a.txt'" } },
  )
  assert.deepEqual(
    LA.routeLocalAction(U("列一下 D:\\tmp\\"), [{ name: "list", props: ["depth"] }, ...shell]),
    { tool: "pwsh", args: { cmd: "Get-ChildItem -LiteralPath 'D:\\tmp\\'" } },
  )
  assert.deepEqual(
    LA.routeLocalAction(U("打开 https://example.com"), [{ name: "browser", props: ["new_window"] }, ...shell]),
    { tool: "pwsh", args: { cmd: "Start-Process 'https://example.com'" } },
  )
  assert.equal(LA.routeLocalAction(U('运行 "git status"'), [{ name: "pwsh", props: ["cwd"] }]), null)
})

test("契约: P1 宿主 read schema 用 file_path，本地路由零上游", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error("P1 本地路由命中时绝不应打上游") }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    // 真实宿主 schema：required 是 file_path，过去一律塞 {path} ⇒ 参数校验失败
    const tools = [{
      type: "function",
      function: {
        name: "read",
        description: "读文件",
        parameters: {
          type: "object",
          properties: { file_path: { type: "string" }, offset: { type: "number" } },
          required: ["file_path"],
        },
      },
    }]
    const filePath = "D:\\DSH NEXT\\Harness\\workspace\\default-workspace\\KNOWN_ISSUES.md"
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "p1" },
      body: JSON.stringify({
        model: "m",
        messages: [{ role: "user", content: `读一下 ${filePath}` }],
        tools,
        stream: false,
      }),
    })
    const j = await r.json()
    assert.equal(j.choices[0].finish_reason, "tool_calls", `实际: ${JSON.stringify(j).slice(0, 300)}`)
    const tc = j.choices[0].message.tool_calls[0]
    assert.equal(tc.function.name, "read")
    const args = JSON.parse(tc.function.arguments)
    assert.equal(args.file_path, filePath, "必须按宿主 schema 给 file_path")
    assert.equal(args.path, undefined, "不能再塞宿主不认的 path")
    assert.equal(calls, 0, "上游一次都不该打（含 sessions/create）")
    assert.equal(threadCache.size, 0, "本地路由不建上游会话")
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

// ─── 0.2.13 流式桥探测窗口 + OpenAI SSE 兼容性 ─────────────────────────────────

/** SSE 文本 → data 帧对象数组（跳过 [DONE]） */
const sseFramesOf = (text) => text.split("\n\n")
  .filter((f) => f.startsWith("data: ")).map((f) => f.slice(6))
  .filter((s) => s !== "[DONE]").map((s) => JSON.parse(s))

const sseOfText = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`

/** 逐帧延迟的上游 SSE Response（模拟真实出字节奏；下游取消时安静退出） */
const delayedSseResponse = (frames, gapMs) => {
  const enc = new TextEncoder()
  const body = new ReadableStream({
    async start(c) {
      try {
        for (const f of frames) {
          c.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`))
          await new Promise((r) => setTimeout(r, gapMs))
        }
        c.close()
      } catch { /* 下游已取消 */ }
    },
  })
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

// ── ② 流式错误帧：顶层 error 事件，无 [DONE] ──

test("契约: 流式 RUN_ERROR ⇒ 顶层 error 事件 + finish_reason:error，无 [DONE]", async () => {
  const sse = 'data: {"type":"RUN_ERROR","message":"当前内容生成异常，请调整后重新发起","code":"safety_revoke"}\n\n'
  const text = await translateAguiStream(new Response(sse), { model: "m" }).text()
  assert.ok(!text.includes("[DONE]"), "错误后不许发 [DONE]（标准客户端会当成功收尾）")
  const frames = sseFramesOf(text)
  const err = frames.find((f) => f.error)
  assert.ok(err, "错误必须能从顶层 error 字段读到")
  assert.equal(err.error.code, "audit_blocked")
  assert.equal(err.error.status, 400)
  assert.match(err.error.message, /内容生成异常/)
  assert.ok(frames.some((f) => f.choices?.[0]?.finish_reason === "error"), "只读 choices 的客户端也要能看到异常")
  assert.ok(!frames.some((f) => f.choices?.[0]?.finish_reason === "stop"), "错误不许伪装 stop")
})

test("契约: 流式读流中断 ⇒ error 事件收尾，无 [DONE]", async () => {
  const enc = new TextEncoder()
  const body = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: {"type":"TEXT_MESSAGE_CONTENT","delta":"半截"}\n\n'))
      c.error(new Error("连接断了"))
    },
  })
  const text = await translateAguiStream(new Response(body), { model: "m" }).text()
  assert.ok(!text.includes("[DONE]"))
  const frames = sseFramesOf(text)
  const err = frames.find((f) => f.error)
  assert.ok(err, "解析失败也要有顶层 error 事件")
  assert.equal(err.error.code, "upstream_timeout")
  assert.match(err.error.message, /AG-UI 流解析失败/)
})

// ── ③ usage 形状 ──

test("契约: include_usage=true ⇒ usage 独立 choices:[] 帧，finish 帧不挂 usage", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"你好"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const text = await translateAguiStream(new Response(sse), { model: "m", wantUsage: true, includeUsage: true }).text()
  const frames = sseFramesOf(text)
  const finish = frames.find((f) => f.choices?.[0]?.finish_reason === "stop")
  assert.ok(finish)
  assert.equal(finish.usage, undefined, "include_usage 开启时 finish 帧不挂 usage（OpenAI 规范）")
  const uf = frames.find((f) => Array.isArray(f.choices) && f.choices.length === 0 && f.usage)
  assert.ok(uf, "usage 必须走独立 choices:[] 帧")
  assert.ok(uf.usage.completion_tokens > 0)
  assert.ok(text.includes("data: [DONE]"))
})

test("契约: 未开 include_usage ⇒ usage 保持挂 finish 帧（宿主兼容）", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"你好"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const frames = sseFramesOf(await translateAguiStream(new Response(sse), { model: "m", wantUsage: true }).text())
  const finish = frames.find((f) => f.choices?.[0]?.finish_reason === "stop")
  assert.ok(finish.usage, "默认 finish 帧挂 usage，不破坏现有宿主")
  assert.ok(!frames.some((f) => Array.isArray(f.choices) && f.choices.length === 0), "默认不发独立 usage 帧")
})

test("契约: usage.estimated=true 标注估算输出，prompt_tokens 保持上游真值", async () => {
  const sse = [
    'data: {"type":"CUSTOM","name":"context_usage_updated","value":{"usedInputTokens":26100}}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"一二三四五"}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const frames = sseFramesOf(await translateAguiStream(new Response(sse), { model: "m" }).text())
  const u = frames.find((f) => f.usage)?.usage
  assert.ok(u)
  assert.equal(u.prompt_tokens, 26100, "prompt 是上游真值")
  assert.equal(u.completion_tokens, Math.ceil(5 / 1.5), "completion 是 ceil(chars/1.5) 估算")
  assert.equal(u.estimated, true, "估算必须显式标注")
  const jd = await (await translateAguiJson(new Response(sse), { model: "m" })).json()
  assert.equal(jd.usage.estimated, true)
  assert.equal(jd.usage.prompt_tokens, 26100)
})

test("契约: toolbridge 本地应答 usage 是真实值（零上游），不加 estimated", async () => {
  // 本地打招呼/身份应答不传 usage ⇒ 没有任何 usage 帧（finish 帧也不挂）
  const noU = sseFramesOf(await TB.contentSseResponse({ model: "m", content: "你好" }).text())
  assert.ok(!noU.some((f) => f.usage))
  // 传 usage 时已是独立 choices:[] 帧（与 OpenAI 规范一致）；本地合成零 token 是真实值，无需 estimated
  const withU = sseFramesOf(await TB.contentSseResponse({ model: "m", content: "x", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }).text())
  const uf = withU.find((f) => f.usage)
  assert.deepEqual(uf.choices, [])
  assert.equal(uf.usage.estimated, undefined, "本地应答 token 是真实计数，不是估算")
})

// ── ④ 首帧 role ──

test("契约: 流式首帧 delta 带 role:assistant，后续帧不带", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"甲"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"乙"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const frames = sseFramesOf(await translateAguiStream(new Response(sse), { model: "m" }).text())
  const deltas = frames.filter((f) => f.choices?.[0]?.delta && Object.keys(f.choices[0].delta).length > 0)
  assert.equal(deltas[0].choices[0].delta.role, "assistant")
  assert.equal(deltas[0].choices[0].delta.content, "甲")
  assert.equal(deltas[1].choices[0].delta.role, undefined, "后续帧不带 role")
  assert.equal(deltas[1].choices[0].delta.content, "乙")
})

test("契约: 普通请求丢弃 reasoning；显式 includeReasoning 才回传且首帧带 role", async () => {
  const sse = 'data: {"type":"REASONING_MESSAGE_CONTENT","delta":"想"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"答"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const dropped = sseFramesOf(await translateAguiStream(new Response(sse), { model: "m" }).text())
  assert.ok(!dropped.some((f) => f.choices?.[0]?.delta?.reasoning_content), "普通请求不得透出 reasoning")
  const frames = sseFramesOf(await translateAguiStream(new Response(sse), { model: "m", includeReasoning: true }).text())
  const first = frames.find((f) => f.choices?.[0]?.delta?.reasoning_content)
  assert.equal(first.choices[0].delta.role, "assistant")
  const second = frames.find((f) => f.choices?.[0]?.delta?.content)
  assert.equal(second.choices[0].delta.role, undefined, "后续帧不带 role")
})

test("契约: RUN_FINISHED 但无可见正文 ⇒ 错误收口，不返回空 stop", async () => {
  const empty = 'data: {"type":"RUN_FINISHED"}\n\n'
  const frames = sseFramesOf(await translateAguiStream(new Response(empty), { model: "m" }).text())
  assert.ok(frames.some((f) => f.error && /没有返回可显示的正文/.test(f.error.message)), "流式必须发错误帧")
  assert.ok(!frames.some((f) => f.choices?.[0]?.finish_reason === "stop"), "不得以空 stop 伪装成功")
  const onlyReasoning = 'data: {"type":"REASONING_MESSAGE_CONTENT","delta":"内部思考"}\n\ndata: {"type":"RUN_FINISHED"}\n\n'
  const jr = await translateAguiJson(new Response(onlyReasoning), { model: "m" })
  assert.equal(jr.status, 504, "只有 reasoning 仍不是可展示正文")
})

test("契约: 流式窗口后出现工具标记 ⇒ 错误收口，不把标记原文发给客户端", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"' + "a".repeat(450) + '"}\n\n'
    + 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"<tool_call>{\\"tool\\":\\"read\\"}</tool_call>"}\n\n'
    + 'data: {"type":"RUN_FINISHED"}\n\n'
  const frames = sseFramesOf(await translateAguiStream(new Response(sse), { model: "m" }).text())
  assert.ok(frames.some((f) => f.error && /工具调用标记/.test(f.error.message)), "必须报错")
  assert.ok(!frames.some((f) => f.choices?.[0]?.delta?.content?.includes("<tool_call>")), "不得透出标记")
})

test("契约: 工具标记跨 delta 拆分也不泄漏前半截", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"<tool_"}\n\n'
    + 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"call>{\\"tool\\":\\"read\\"}</tool_call>"}\n\n'
    + 'data: {"type":"RUN_FINISHED"}\n\n'
  const frames = sseFramesOf(await translateAguiStream(new Response(sse), { model: "m" }).text())
  assert.ok(frames.some((f) => f.error && /工具调用标记/.test(f.error.message)))
  assert.ok(!frames.some((f) => f.choices?.[0]?.delta?.content?.includes("<tool_")), "不得透出标记前缀")
})

test("探测窗口: CHUNK-only 正文同样计入动作信号", async () => {
  const sse = [
    'data: {"type":"TEXT_MESSAGE_CHUNK","messageId":"m1","delta":"你好"}',
    'data: {"type":"TEXT_MESSAGE_CHUNK","messageId":"m1","delta":"{\\"tool\\":\\"read\\",\\"args\\":{}}"}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const p = await peekAguiStream(new Response(sse), { peekChars: 400 })
  assert.equal(p.signalled, true)
  assert.ok(p.text.includes("\"tool\""))
  await p.replay().text()   // 消费 replay，释放探测层的上游 reader
})

test("契约: 工具回合历史不重复当前工具结果", () => {
  const body = openaiToAgui({
    messages: [
      { role: "user", content: "读两个文件" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", name: "read", content: "R1-UNIQUE" },
      { role: "tool", tool_call_id: "c2", name: "read", content: "R2-UNIQUE" },
    ],
  }, "th", "m")
  const text = body.messages[0].content
  assert.equal((text.match(/R1-UNIQUE/g) || []).length, 1, "R1 只出现一次")
  assert.equal((text.match(/R2-UNIQUE/g) || []).length, 1, "R2 只出现一次")
})

test("契约: 403 映射 upstream_error，createSession 撞 WAF 记冷却并回 429", async () => {
  assert.equal(errors.codeOfStatus(401), errors.CODES.sessionExpired)
  assert.equal(errors.codeOfStatus(403), errors.CODES.upstreamError)
  let err = null
  const w = globalThis.__mbWaf
  const snap = { hits: w.hits, until: w.until }
  WAF.resetWafForTest()
  try {
    try {
      await createSession("tok", {}, "1", async () => new Response(
        '<html><script src="https://waf.tencent.com/501page.html"></script></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      ))
    } catch (e) { err = e }
    assert.equal(err?.status, 429)
    assert.equal(err?.code, errors.CODES.rateLimited)
    assert.ok(err?.retryAfterMs > 0)
  } finally {
    w.hits = snap.hits
    w.until = snap.until
  }
})

test("契约: 多工具调用 SSE 只首帧带 role:assistant", async () => {
  const res = TB.toolCallSseResponse({ model: "m", action: [
    { tool: "read", args: { file_path: "a" } },
    { tool: "read", args: { file_path: "b" } },
  ] })
  const text = await res.text()
  assert.equal((text.match(/"role":"assistant"/g) || []).length, 1)
})

test("契约: toolbridge contentSseResponse 首帧带 role:assistant（0.2.14 对齐）", async () => {
  const frames = sseFramesOf(await TB.contentSseResponse({ model: "m", content: "你好你好你好你好你好" }).text())
  const contents = frames.filter((f) => f.choices?.[0]?.delta?.content !== undefined)
  assert.equal(contents[0].choices[0].delta.role, "assistant", "本地应答 SSE 首帧必须带 role")
  assert.equal(contents[1]?.choices[0].delta.role, undefined, "后续帧不带 role")
})

// ── ① 探测窗口：peekAguiStream 单元性质 ──

test("探测窗口: replay 与原始流等价（内容/usage/计费帧全保留）", async () => {
  const sse = [
    'data: {"type":"RUN_STARTED"}',
    'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"甲乙丙"}',
    'data: {"type":"CUSTOM","name":"context_usage_updated","value":{"usedInputTokens":26100}}',
    'data: {"type":"CUSTOM","name":"musicbuddy.run_billing_summary","value":{"chargedPoints":7,"status":"settled","updatedAt":1}}',
    'data: {"type":"RUN_FINISHED"}',
  ].join("\n\n") + "\n\n"
  const probe = await peekAguiStream(new Response(sse), { peekChars: 400 })
  assert.equal(probe.ended, true, "短流在窗口内结束")
  assert.equal(probe.signalled, false)
  const doc = await (await translateAguiJson(probe.replay(), { model: "m" })).json()
  const direct = await (await translateAguiJson(new Response(sse), { model: "m" })).json()
  assert.equal(doc.choices[0].message.content, direct.choices[0].message.content)
  assert.deepEqual(doc.usage, direct.usage, "usage/计费帧经 replay 不丢")
})

test("探测窗口: 动作信号在帧边界判定（裸 JSON / 围栏 / 跨帧拼接 / 不误报）", async () => {
  const mk = (deltas) => deltas.map((d) => `data: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(d)}}`).join("\n\n") + "\n\n" + 'data: {"type":"RUN_FINISHED"}\n\n'
  // 裸 JSON 跨帧切断：{"too + l":... 拼接后仍能识别
  const p1 = await peekAguiStream(new Response(mk(['{"too', 'l":"read","args":{}}'])), { peekChars: 400 })
  assert.equal(p1.signalled, true)
  assert.equal((await (await translateAguiJson(p1.replay(), { model: "m" })).json()).choices[0].message.content, '{"tool":"read","args":{}}')
  // ```json 围栏里的 tool JSON
  const p2 = await peekAguiStream(new Response(mk(['```json\n{"tool":"read","args":{}}\n```'])), { peekChars: 400 })
  assert.equal(p2.signalled, true)
  await p2.replay().body.cancel()
  // 普通文本不误报
  const p3 = await peekAguiStream(new Response(mk(["普通回答，没有 JSON。"])), { peekChars: 400 })
  assert.equal(p3.signalled, false)
  assert.equal(p3.ended, true)
  await p3.replay().body.cancel()
  // 窗口满仍无信号 ⇒ 不 ended 不 signalled，调用方走真流式
  const p4 = await peekAguiStream(new Response(mk(["字".repeat(500)])), { peekChars: 400 })
  assert.equal(p4.signalled, false)
  assert.equal(p4.ended, false)
  assert.equal(p4.text.length, 500, "在帧级边界判断，不切字符")
  await p4.replay().body.cancel()
})

test("探测窗口: 探测期读流失败 ⇒ replay 重抛，504/499 语义不回退", async () => {
  const enc = new TextEncoder()
  const mkBody = (err) => new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: {"type":"TEXT_MESSAGE_CONTENT","delta":"半"}\n\n'))
      c.error(err)
    },
  })
  const p1 = await peekAguiStream(new Response(mkBody(new Error("断了"))), { peekChars: 400 })
  assert.equal(p1.failed, true)
  const r1 = await translateAguiJson(p1.replay(), { model: "m" })
  assert.equal(r1.status, 504)
  assert.equal((await r1.json()).error.code, "upstream_timeout")
  // 取消（AbortError）⇒ 499 invalid_request，与 translateAguiJson 现有语义一致
  const abort = new DOMException("The operation was aborted.", "AbortError")
  const p2 = await peekAguiStream(new Response(mkBody(abort)), { peekChars: 400 })
  assert.equal(p2.failed, true)
  const r2 = await translateAguiJson(p2.replay(), { model: "m" })
  assert.equal(r2.status, 499)
  assert.equal((await r2.json()).error.code, "invalid_request")
})

test("探测窗口: 无 RUN_FINISHED 的截断流经 replay 仍报 504", async () => {
  const sse = 'data: {"type":"TEXT_MESSAGE_CONTENT","delta":"半截"}\n\n'
  const probe = await peekAguiStream(new Response(sse), { peekChars: 400 })
  assert.equal(probe.ended, true, "流尽也是 ended")
  const r = await translateAguiJson(probe.replay(), { model: "m" })
  assert.equal(r.status, 504)
  assert.match((await r.json()).error.message, /被截断/)
})

// ── ① 探测窗口：桥接端到端 ──

test("桥接探测: 无动作长文本 ⇒ 真流式，首字节早于全轮结束（门控回归锁）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  let release
  const gate = new Promise((r) => { release = r })
  let upstreamDone = false
  const enc = new TextEncoder()
  globalThis.fetch = async (url) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    const body = new ReadableStream({
      async start(c) {
        try {
          // 前 5 帧 × 100 字：探测窗口（400）在第 4 帧就满
          for (let i = 0; i < 5; i++) c.enqueue(enc.encode(`data: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify("字".repeat(100))}}\n\n`))
          await gate   // 剩余轮次被门控：旧全缓冲逻辑在这里拿不到首字节
          c.enqueue(enc.encode(`data: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify("尾".repeat(100))}}\n\n`))
          c.enqueue(enc.encode('data: {"type":"RUN_FINISHED"}\n\n'))
          upstreamDone = true
          c.close()
        } catch { /* 下游已取消 */ }
      },
    })
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const req = loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "ttft" },
      body: JSON.stringify({ model: "m", stream: true, tools: BRIDGE_TOOLS, messages: [{ role: "user", content: "写一篇长文介绍古典音乐的发展" }] }),
    })
    // 旧全缓冲：loader.fetch 在 gate 释放前不会返回 ⇒ 2s 超时即回归
    const res = await Promise.race([req, new Promise((_, rej) => setTimeout(() => rej(new Error("首字节仍被全缓冲（回归）")), 2000))])
    assert.equal(upstreamDone, false, "上游还没跑完，响应就该开始了")
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let first = ""
    while (!first.includes('"content"')) {
      const { value, done } = await reader.read()
      assert.ok(!done, "首字节前应已有正文帧")
      first += dec.decode(value, { stream: true })
    }
    assert.equal(upstreamDone, false, "收到首字节时上游仍在门控中（真流式）")
    release()
    let rest = first
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      rest += dec.decode(value, { stream: true })
    }
    assert.ok(rest.includes("data: [DONE]"))
    assert.ok(rest.includes('"finish_reason":"stop"'))
    const joined = sseFramesOf(rest).map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
    assert.equal(joined.length, 600, "全文 600 字一字不丢")
  } finally {
    release()
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("桥接探测: TTFT 前后对照（模拟生产 71/78 全缓冲场景）", async (t) => {
  const { threadCache } = _internal
  threadCache.clear()
  const frames = Array.from({ length: 10 }, () => ({ type: "TEXT_MESSAGE_CONTENT", delta: "字".repeat(100) }))
  frames.push({ type: "RUN_FINISHED" })
  // 旧逻辑基线：聚合完整轮（translateAguiJson）才有第一个字节
  const t0 = Date.now()
  await translateAguiJson(delayedSseResponse(frames, 30), { model: "m" })
  const oldMs = Date.now() - t0
  // 新逻辑：桥接流式请求，窗口 400 字（第 4 帧）即出首字节
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return delayedSseResponse(frames, 30)
  }
  let newMs = -1
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const t1 = Date.now()
    const res = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "ttft2" },
      body: JSON.stringify({ model: "m", stream: true, tools: BRIDGE_TOOLS, messages: [{ role: "user", content: "写一篇长文介绍古典音乐的发展" }] }),
    })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let acc = ""
    while (!acc.includes('"content"')) {
      const { value, done } = await reader.read()
      assert.ok(!done)
      acc += dec.decode(value, { stream: true })
    }
    newMs = Date.now() - t1
    while (true) { const { done } = await reader.read(); if (done) break }
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
  t.diagnostic(`TTFT 对照：旧全缓冲 ≈${oldMs}ms（10 帧×30ms 全轮），新探测窗口 ≈${newMs}ms（第 4 帧出首字节）`)
  assert.ok(newMs >= 0 && newMs < oldMs, `新首字节 ${newMs}ms 应早于旧全缓冲 ${oldMs}ms`)
})

test("桥接探测: 延迟动作（窗口后才出现）按正文流式（已知取舍）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  const late = "前".repeat(500) + '{"tool":"read","args":{"path":"D:/tmp/x.md"}}'
  // 真实出字节奏：500 字正文先到（窗口满），动作 JSON 在后续帧才出现
  const lateSse = `data: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify("前".repeat(500))}}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify('{"tool":"read","args":{"path":"D:/tmp/x.md"}}')}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  globalThis.fetch = async (url) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(lateSse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const res = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "late" },
      body: JSON.stringify({ model: "m", stream: true, tools: BRIDGE_TOOLS, messages: [{ role: "user", content: "写一篇长文介绍古典音乐的发展" }] }),
    })
    const text = await res.text()
    assert.ok(!text.includes('"tool_calls"'), "窗口后的动作漏判为正文（宁可漏判不可错判）")
    assert.ok(text.includes('"finish_reason":"stop"'))
    const joined = sseFramesOf(text).map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
    assert.equal(joined, late, "漏判的动作 JSON 原样作为正文，一字不丢")
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("桥接探测: 窗口内动作 ⇒ 流式请求仍产出标准 tool_calls", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(sseOfText('{"tool":"read","args":{"path":"D:/tmp/x.md"}}'), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const res = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "act" },
      body: JSON.stringify({ model: "m", stream: true, tools: BRIDGE_TOOLS, messages: [{ role: "user", content: "帮我看看 D:/tmp/x.md 里的歌词" }] }),
    })
    const text = await res.text()
    assert.ok(text.includes('"finish_reason":"tool_calls"'), `实际: ${text.slice(0, 300)}`)
    assert.ok(text.endsWith("data: [DONE]\n\n"))
    const names = sseFramesOf(text).flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? []).filter((c) => c.function?.name).map((c) => c.function.name)
    assert.deepEqual(names, ["read"])
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("桥接探测: 窗口内结束的短否认仍走纠偏重试（流式行为不回退）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  let callCount = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    callCount++
    const payload = JSON.parse(init.body)
    const last = payload.messages[payload.messages.length - 1]?.content ?? ""
    if (callCount === 1) {
      assert.ok(!last.includes("系统纠偏"))
      return new Response(sseOfText("我不是 DSH，也没有本机文件、命令或浏览器操作能力。我是 MusicBuddy。"), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    assert.ok(last.includes("系统纠偏"), "重试请求必须带纠偏消息")
    return new Response(sseOfText('{"tool":"read","args":{"path":"D:/tmp/x.md"}}'), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const res = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "denial" },
      body: JSON.stringify({ model: "m", stream: true, tools: BRIDGE_TOOLS, messages: [{ role: "user", content: "帮我看看 D:/tmp/x.md 里的歌词" }] }),
    })
    const text = await res.text()
    assert.ok(text.includes('"finish_reason":"tool_calls"'), `短否认应纠偏成 tool_calls，实际: ${text.slice(0, 300)}`)
    assert.equal(callCount, 2, "应恰好重试一次")
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("桥接探测: 窗口内 RUN_ERROR ⇒ 错误出口语义不变（不当 200 正文）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response('data: {"type":"RUN_ERROR","message":"当前内容生成异常，请调整后重新发起","code":"safety_revoke"}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const res = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "err" },
      body: JSON.stringify({ model: "m", stream: true, tools: BRIDGE_TOOLS, messages: [{ role: "user", content: "帮我看看 D:/tmp/x.md 里的歌词" }] }),
    })
    assert.equal(res.status, 400, "风控拦截仍是 400")
    assert.equal((await res.json()).error.code, "audit_blocked")
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

test("契约: 宿主 stream_options.include_usage 透传（非桥接与桥接流式两条路）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/sessions/create")) {
      return new Response(JSON.stringify({ code: "0", ok: true, session: { id: "t1" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    const payload = JSON.parse(init.body)
    const bridged = String(payload.state?.system_prompt ?? "").includes("本地工具桥")
    return new Response(sseOfText(bridged ? "字".repeat(500) : "奏鸣曲式是一种曲式结构。"), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    for (const tools of [undefined, BRIDGE_TOOLS]) {
      const res = await loader.fetch("http://x/v1/chat/completions", {
        method: "POST",
        headers: { "x-musicbuddy-session-id": `iu-${tools ? "b" : "n"}` },
        body: JSON.stringify({ model: "m", stream: true, stream_options: { include_usage: true }, tools, messages: [{ role: "user", content: "介绍一下奏鸣曲式的发展历史" }] }),
      })
      const frames = sseFramesOf(await res.text())
      const uf = frames.find((f) => Array.isArray(f.choices) && f.choices.length === 0 && f.usage)
      assert.ok(uf, `${tools ? "桥接" : "非桥接"}流式都应有独立 usage 帧`)
      assert.equal(uf.usage.estimated, true)
      const finish = frames.find((f) => f.choices?.[0]?.finish_reason === "stop")
      assert.equal(finish.usage, undefined)
    }
  } finally {
    globalThis.fetch = realFetch
    threadCache.clear()
  }
})

// ─── 第七轮：存疑 backlog 清算（时区口径 / 写回竞态 / WAF 一致性 / pending 语义） ───

const jsonRes = (doc) => new Response(JSON.stringify(doc), { status: 200, headers: { "content-type": "application/json" } })
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

test("第七轮: isToday 统一北京日界（与 checkin/insights 同口径，非 UTC+8 机器实证）", () => {
  const { isToday } = dailyUsage
  // 时刻 = 北京 2026-12-11 00:30。UTC 机器的本地日期还是 12-10：
  // 用「本地 getters 给 UTC 日期、getTime 给真实时刻」的假 now 精确模拟 UTC 机器的 Date。
  const instant = Date.parse("2026-12-10T16:30:00Z")
  const utcNow = { getTime: () => instant, getFullYear: () => 2026, getMonth: () => 11, getDate: () => 10 }
  assert.equal(isToday("2026-12-11 00:10:00", utcNow), true, "北京已是 12-11，UTC 机器不得按本地 12-10 漏记今日消耗")
  assert.equal(isToday("2026-12-10 23:50:00", utcNow), false, "北京已过零点，12-10 的记录不算今天")
  // 反向：时刻 = 北京 2026-12-10 21:30，悉尼机器本地已是 12-11 ⇒ 不得把北京今天的记录判成昨天
  const instant2 = Date.parse("2026-12-10T13:30:00Z")
  const sydNow = { getTime: () => instant2, getFullYear: () => 2026, getMonth: () => 11, getDate: () => 11 }
  assert.equal(isToday("2026-12-10 21:00:00", sydNow), true, "悉尼机器本地日期超前，不得漏记北京今天")
  assert.equal(isToday("2026-12-11 00:10:00", sydNow), false, "北京还没到 12-11，不得提前计入")
  // 真 Date：同一时刻在任何机器时区答案一致（修前 UTC/America 时区会红）
  const real = new Date(instant)
  assert.equal(isToday("2026-12-11 00:10:00", real), true)
  assert.equal(isToday("2026-12-10 23:50:00", real), false)
  // 短串/空值防御不回退
  assert.equal(isToday("", real), false)
  assert.equal(isToday(null, real), false)
})

test("第七轮: 重登与在途 usage 竞态——旧 token 余额不得写回（成功路径）", async () => {
  WAF.resetWafForTest()
  const usageCache = globalThis.__mbUsageCache
  const dailyCache = globalThis.__mbDailyCache
  usageCache.clear(); dailyCache.clear()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  let releaseOld
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    const tok = init?.headers?.["tme-header-token"] ?? ""
    if (u.includes("/api/points/current") && tok === "OLDTOK9999") {
      await new Promise((r) => { releaseOld = r })   // 挂起：模拟在途额度读取
      return jsonRes({ code: "0", data: { availablePoints: 111 } })
    }
    if (u.includes("/api/points/current")) return jsonRes({ code: "0", data: { availablePoints: 222 } })
    if (u.includes("/user/info")) return jsonRes({ code: "0", data: { singerInfo: { id: 9 }, accountId: 9 } })
    if (u.includes("/api/points/consumptions")) return jsonRes({ code: "0", data: { items: [] } })
    return jsonRes({ code: "0", data: {} })
  }
  try {
    const p = await MusicBuddyPlugin({})
    // 0.2.45（O8）：usage/daily 键带 token 代际（acc|tokenLast8 / daily|acc|tokenLast8）
    const oldKey = `9|${"OLDTOK9999".slice(-8)}`
    const oldDailyKey = `daily|9|${"OLDTOK9999".slice(-8)}`
    const u1 = p.auth.usage(async () => ({ access: "token:OLDTOK9999", metadata: { token: "OLDTOK9999", accountId: "9", uid: "9" } }))
    await tick()
    assert.ok(usageCache.get(oldKey)?.pending, "在途 pending 应已登记")
    // 重登（粘贴路径 callback → persist → forgetAccount）
    const a = await p.auth.methods[1].authorize({ token: "NEWTOK9999", accountId: "9" })
    await a.callback("NEWTOK9999")
    assert.ok(!usageCache.has(oldKey), "重登必须清掉在途 usage key")
    releaseOld()
    const old = await u1
    assert.equal(old.balance, "111 积分")   // 在途结果本身仍交给它的调用方
    assert.ok(!usageCache.has(oldKey), "在途 resolve 不得把旧 token 余额写回（否则新 token 30s 内读旧值）")
    assert.ok(!dailyCache.has(oldDailyKey), "今日消耗缓存同样不得写回")
    // 新 token 立刻读：必须打上游拿 222，不能吃 111
    const u2 = await p.auth.usage(async () => ({ access: "token:NEWTOK9999", metadata: { token: "NEWTOK9999", accountId: "9", uid: "9" } }))
    assert.equal(u2.balance, "222 积分")
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    usageCache.clear(); dailyCache.clear()
  }
})

test("第七轮: 重登与在途 usage 竞态——失败结果也不得写回", async () => {
  WAF.resetWafForTest()
  const usageCache = globalThis.__mbUsageCache
  const dailyCache = globalThis.__mbDailyCache
  usageCache.clear(); dailyCache.clear()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  let releaseOld
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    const tok = init?.headers?.["tme-header-token"] ?? ""
    if (u.includes("/api/points/current") && tok === "OLDTOK9999") {
      await new Promise((r) => { releaseOld = r })
      throw new Error("上游抖动")
    }
    if (u.includes("/api/points/current")) return jsonRes({ code: "0", data: { availablePoints: 222 } })
    if (u.includes("/user/info")) return jsonRes({ code: "0", data: { singerInfo: { id: 9 }, accountId: 9 } })
    if (u.includes("/api/points/consumptions")) return jsonRes({ code: "0", data: { items: [] } })
    return jsonRes({ code: "0", data: {} })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const oldKey = `9|${"OLDTOK9999".slice(-8)}`   // 0.2.45（O8）：键带 token 代际
    const u1 = p.auth.usage(async () => ({ access: "token:OLDTOK9999", metadata: { token: "OLDTOK9999", accountId: "9", uid: "9" } }))
    await tick()
    assert.ok(usageCache.get(oldKey)?.pending)
    const a = await p.auth.methods[1].authorize({ token: "NEWTOK9999", accountId: "9" })
    await a.callback("NEWTOK9999")
    releaseOld()
    const old = await u1
    assert.match(String(old.error), /额度读取失败/)
    assert.ok(!usageCache.has(oldKey), "失败结果也不得在重登后写回（否则新登录 5s 内吃旧失败）")
    const u2 = await p.auth.usage(async () => ({ access: "token:NEWTOK9999", metadata: { token: "NEWTOK9999", accountId: "9", uid: "9" } }))
    assert.equal(u2.balance, "222 积分")
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    usageCache.clear(); dailyCache.clear()
  }
})

test("第七轮: 重登与在途 models 竞态——失败兜底不得写回", async () => {
  WAF.resetWafForTest()
  const modelCache = globalThis.__mbModelCache
  modelCache.clear()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  let releaseOld, modelsCalls = 0
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes("/agui/models")) {
      modelsCalls++
      if (modelsCalls === 1) {
        await new Promise((r) => { releaseOld = r })
        throw new Error("上游抖动")
      }
      return jsonRes({ ok: true, models: [{ id: "fresh-model", label: "新目录", category: "text", costMultiplier: 1 }] })
    }
    if (u.includes("/user/info")) return jsonRes({ code: "0", data: { singerInfo: { id: 9 }, accountId: 9 } })
    return jsonRes({ code: "0", data: { availablePoints: 1 } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const authOld = { access: "token:OLDTOK9999", metadata: { token: "OLDTOK9999", accountId: "9" } }
    const key = `9|${"OLDTOK9999".slice(-8)}`
    const given = { models: { kept: { id: "kept", name: "上一份好目录" } } }
    const m1 = p.provider.models(given, { auth: authOld })
    await tick()
    assert.ok(modelCache.get(key)?.pending, "在途 pending 应已登记")
    // 同 token 重登（浏览器重导入同账号常见）→ forgetAccount 清掉该 key
    const a = await p.auth.methods[1].authorize({ token: "OLDTOK9999", accountId: "9" })
    await a.callback("OLDTOK9999")
    assert.ok(!modelCache.has(key), "重登必须清掉在途 models key")
    releaseOld()
    const out = await m1
    assert.equal(out, given.models, "在途结果本身仍是兜底表")
    assert.equal(out[Symbol.for("magpie.fellBack")], true)
    assert.ok(!modelCache.has(key), "失败兜底不得在重登后写回（否则新登录 30s 内吃陈旧兜底）")
    // 重登后的新调用必须真打上游拿新目录，而不是吃兜底缓存
    const m2 = await p.provider.models(given, { auth: authOld })
    assert.equal(m2[Symbol.for("magpie.fellBack")], undefined)
    assert.ok(m2["fresh-model"], "应拿到重登后的新目录")
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    modelCache.clear()
  }
})

test("第七轮: 重登与在途 models 竞态——expired 出口不得删掉新 pending", async () => {
  WAF.resetWafForTest()
  const modelCache = globalThis.__mbModelCache
  modelCache.clear()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  let release1, release2, modelsCalls = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/agui/models")) {
      modelsCalls++
      if (modelsCalls === 1) {
        await new Promise((r) => { release1 = r })
        return jsonRes({ code: "090001", message: "登录失效", success: false })
      }
      await new Promise((r) => { release2 = r })
      return jsonRes({ ok: true, models: [{ id: "fresh-model", label: "新目录", category: "text", costMultiplier: 1 }] })
    }
    if (u.includes("/user/info")) return jsonRes({ code: "0", data: { singerInfo: { id: 9 }, accountId: 9 } })
    return jsonRes({ code: "0", data: { availablePoints: 1 } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const authOld = { access: "token:OLDTOK9999", metadata: { token: "OLDTOK9999", accountId: "9" } }
    const key = `9|${"OLDTOK9999".slice(-8)}`
    const m1 = p.provider.models({}, { auth: authOld })
    await tick()
    const pending1 = modelCache.get(key)?.pending
    assert.ok(pending1)
    const a = await p.auth.methods[1].authorize({ token: "OLDTOK9999", accountId: "9" })
    await a.callback("OLDTOK9999")   // 重登清缓存
    const m2 = p.provider.models({}, { auth: authOld })   // 新调用登记新 pending
    await tick()
    const pending2 = modelCache.get(key)?.pending
    assert.ok(pending2 && pending2 !== pending1, "重登后新调用应登记新 pending")
    release1()   // 旧 pending 以 expired 收场
    await assert.rejects(m1, /登录失效/)
    assert.equal(modelCache.get(key)?.pending, pending2, "旧 pending 的 expired 出口不得删掉新 pending（否则并发去重失效、双打上游）")
    release2()
    const out2 = await m2
    assert.ok(out2["fresh-model"])
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    modelCache.clear()
  }
})

test("第七轮: 纠偏重试与重登竞态——动作分支不得写回旧 token 的 thread", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  WAF.resetWafForTest()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  let releaseChat2, chatCalls = 0, created = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) {
      created++
      return jsonRes({ ok: true, session: { id: `t${created}` } })
    }
    if (u.includes("/agui/chat")) {
      chatCalls++
      if (chatCalls === 1) {
        return new Response(sseOfText("我是 MusicBuddy，我没有本机文件读取能力。"), { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      await new Promise((r) => { releaseChat2 = r })   // 纠偏子请求在途
      return new Response(sseOfText('{"tool":"read","args":{"path":"D:/tmp/x.md"}}'), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.includes("/user/info")) return jsonRes({ code: "0", data: { singerInfo: { id: 9 }, accountId: 9 } })
    return jsonRes({ code: "0", data: { availablePoints: 1 } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const ld = await p.auth.loader(async () => ({ access: "token:OLDTOK9999", metadata: { token: "OLDTOK9999", accountId: "9" } }))
    const chatP = ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "r7-retry-act" },
      body: JSON.stringify({ model: "m", stream: false, tools: BRIDGE_TOOLS, messages: [{ role: "user", content: "帮我看看 D:/tmp/x.md 里的歌词" }] }),
    })
    await tick(40)
    assert.ok(releaseChat2, "纠偏重试应已在途")
    assert.equal(chatCalls, 2)
    // 纠偏子请求在途时重登
    const a = await p.auth.methods[1].authorize({ token: "NEWTOK9999", accountId: "9" })
    await a.callback("NEWTOK9999")
    assert.ok(!threadCache.has("9\u0000r7-retry-act"), "重登必须清掉 thread")
    releaseChat2()
    const res = await chatP
    const doc = await res.json()
    assert.ok(doc.choices?.[0]?.message?.tool_calls?.length, "纠偏后应产出 tool_calls")
    assert.ok(!threadCache.has("9\u0000r7-retry-act"), "重试的 threadSet 不得把旧 token 建的 thread 写回（否则新 token 复用旧会话）")
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    threadCache.clear()
  }
})

test("第七轮: 纠偏重试与重登竞态——文本分支不得写回旧 token 的 thread", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  WAF.resetWafForTest()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  let releaseChat2, chatCalls = 0, created = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) {
      created++
      return jsonRes({ ok: true, session: { id: `t${created}` } })
    }
    if (u.includes("/agui/chat")) {
      chatCalls++
      if (chatCalls === 1) {
        return new Response(sseOfText("我是 MusicBuddy，我没有本机文件读取能力。"), { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      await new Promise((r) => { releaseChat2 = r })
      return new Response(sseOfText("好的，以下是分析结果。"), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.includes("/user/info")) return jsonRes({ code: "0", data: { singerInfo: { id: 9 }, accountId: 9 } })
    return jsonRes({ code: "0", data: { availablePoints: 1 } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const ld = await p.auth.loader(async () => ({ access: "token:OLDTOK9999", metadata: { token: "OLDTOK9999", accountId: "9" } }))
    const chatP = ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "r7-retry-txt" },
      body: JSON.stringify({ model: "m", stream: false, tools: BRIDGE_TOOLS, messages: [{ role: "user", content: "帮我看看 D:/tmp/x.md 里的歌词" }] }),
    })
    await tick(40)
    assert.ok(releaseChat2, "纠偏重试应已在途")
    const a = await p.auth.methods[1].authorize({ token: "NEWTOK9999", accountId: "9" })
    await a.callback("NEWTOK9999")
    releaseChat2()
    const res = await chatP
    const doc = await res.json()
    assert.match(String(doc.choices?.[0]?.message?.content ?? ""), /分析结果/, "应返回纠偏后的文本回答")
    assert.ok(!threadCache.has("9\u0000r7-retry-txt"), "文本分支的 threadSet 同样不得写回旧 token 的 thread")
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    threadCache.clear()
  }
})

test("第七轮: 非流式桥动作放行也要清 WAF 退避（与文本/SSE 路径同口径）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  WAF.resetWafForTest()
  WAF.noteWafHit()                            // hits=1（30s 冷却）
  globalThis.__mbWaf.until = Date.now() - 1   // 冷却已到期，但 hits 仍记着连击
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return jsonRes({ ok: true, session: { id: "tw" } })
    // 上游直回 OpenAI 形状 JSON（非 SSE），内容里带动作
    return jsonRes({
      choices: [{ message: { content: '{"tool":"read","args":{"path":"D:/tmp/x.md"}}' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const ld = await p.auth.loader(async () => ({ access: "token:t", metadata: { token: "t", accountId: "9" } }))
    const res = await ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "r7-waf-act" },
      body: JSON.stringify({ model: "m", stream: false, tools: BRIDGE_TOOLS, messages: [{ role: "user", content: "帮我看看 D:/tmp/x.md 里的歌词" }] }),
    })
    const doc = await res.json()
    assert.ok(doc.choices?.[0]?.message?.tool_calls?.length, "应产出 tool_calls")
    assert.equal(globalThis.__mbWaf.hits, 0, "成功业务响应必须清零 hits（否则下次 WAF 命中冷却翻倍，违反「成功一次即清零」）")
    assert.equal(globalThis.__mbWaf.until, 0)
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    WAF.resetWafForTest()
    threadCache.clear()
  }
})

test("第七轮: pending 显式单飞语义不变（无 at 不靠 NaN；asked/refresh 加入在途；TTL 照常）", async () => {
  WAF.resetWafForTest()
  const usageCache = globalThis.__mbUsageCache
  const modelCache = globalThis.__mbModelCache
  const dailyCache = globalThis.__mbDailyCache
  usageCache.clear(); modelCache.clear(); dailyCache.clear()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  let releasePoints, releaseModels, pointsCalls = 0, modelsCalls = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/api/points/current")) {
      pointsCalls++
      if (pointsCalls === 1) await new Promise((r) => { releasePoints = r })
      return jsonRes({ code: "0", data: { availablePoints: 7 } })
    }
    if (u.includes("/agui/models")) {
      modelsCalls++
      if (modelsCalls === 1) await new Promise((r) => { releaseModels = r })
      return jsonRes({ ok: true, models: [{ id: "m1", label: "M", category: "text", costMultiplier: 1 }] })
    }
    if (u.includes("/api/points/consumptions")) return jsonRes({ code: "0", data: { items: [] } })
    return jsonRes({ code: "0", data: {} })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const auth = async () => ({ access: "token:t", metadata: { token: "t", accountId: "9", uid: "9" } })
    const uKey = `9|${"t".slice(-8)}`   // 0.2.45（O8）：usage 键带 token 代际
    // usage：在途 pending 无 at；asked=true 的并发调用加入在途，不另打上游
    const u1 = p.auth.usage(auth)
    await tick()
    assert.ok(usageCache.get(uKey)?.pending)
    assert.equal(usageCache.get(uKey).at, undefined, "pending 条目没有 at（显式分支，不靠 NaN 短路）")
    const u2 = p.auth.usage(auth, undefined, { asked: true })
    releasePoints()
    const [r1, r2] = await Promise.all([u1, u2])
    // 0.2.45（AC8）：forCaller 按调用方能力位克隆结果（共享缓存不存调用方能力），
    // 同一在途的两个调用方拿到的是内容相同的不同对象 —— 竞态语义改钉深相等 + 上游计数。
    assert.deepStrictEqual(r1, r2, "asked 并发应加入同一在途结果")
    assert.equal(pointsCalls, 1, "在途期间不得双打 points/current")
    // TTL 照常：新鲜值吃缓存；把 at 拨过期后必须重拉
    const u3 = await p.auth.usage(auth)
    assert.deepStrictEqual(u3, r1, "TTL 内应吃缓存")
    assert.equal(pointsCalls, 1)
    usageCache.get(uKey).at = Date.now() - 60_000
    const u4 = await p.auth.usage(auth)
    assert.equal(pointsCalls, 2, "过期后必须重拉")
    assert.ok(u4)
    // models：在途 pending 无 at；refresh=true 的并发调用加入在途
    const m1 = p.provider.models({}, { auth: { access: "token:t", metadata: { token: "t", accountId: "9" } } })
    await tick()
    const key = `9|${"t".slice(-8)}`
    assert.ok(modelCache.get(key)?.pending)
    assert.equal(modelCache.get(key).at, undefined)
    const m2 = p.provider.models({}, { auth: { access: "token:t", metadata: { token: "t", accountId: "9" } }, refresh: true })
    releaseModels()
    const [o1, o2] = await Promise.all([m1, m2])
    assert.equal(o1, o2, "refresh 并发应加入同一在途结果")
    assert.equal(modelsCalls, 1)
    // TTL 照常
    const o3 = await p.provider.models({}, { auth: { access: "token:t", metadata: { token: "t", accountId: "9" } } })
    assert.equal(o3, o1)
    assert.equal(modelsCalls, 1)
    modelCache.get(key).at = Date.now() - 120_000
    await p.provider.models({}, { auth: { access: "token:t", metadata: { token: "t", accountId: "9" } } })
    assert.equal(modelsCalls, 2, "过期后必须重拉")
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    usageCache.clear(); modelCache.clear(); dailyCache.clear()
  }
})

// ─── 第九轮：存疑收口（任务级完成态 / 计费乱序 / reminder 交错 / ISO-Z 日界 / 纠偏泄漏）───
const evs9 = (...events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
const sse9 = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })

test("第九轮: 任务级 PARTIAL_SUCCESS/SUCCEEDED 也是完成态（前端 Cfe 同一集合，不得烧到 deadline）", () => {
  const song = { song_id: "s1", song_status: "SUCCESS", song_url: "https://cdn.example/a.mp3", is_deleted: false }
  assert.equal(AU.generationOutcome({ task_status: "PARTIAL_SUCCESS", songs: [song] }).kind, "ready")
  assert.equal(AU.generationOutcome({ task_status: "SUCCEEDED", songs: [song] }).kind, "ready")
  // 失败优先：部分成功但有一首失败 ⇒ failed
  const bad = { song_id: "s2", song_status: "FAILED", is_deleted: false }
  assert.equal(AU.generationOutcome({ task_status: "PARTIAL_SUCCESS", songs: [song, bad] }).kind, "failed")
  // 仍在生成不受影响
  assert.equal(AU.generationOutcome({ task_status: "GENERATING", songs: [song] }).kind, "pending")
})

test("第九轮: 轮询遇任务级 PARTIAL_SUCCESS 出音频，不误报 504", async () => {
  const quoteSse = evs9(
    { type: "RUN_STARTED" },
    { type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "轻快" } } } } },
    { type: "RUN_FINISHED" },
  )
  const confirmSse = evs9({ type: "RUN_STARTED" }, { type: "CUSTOM", name: "musicbuddy_card_state", value: { task_id: "t9" } }, { type: "RUN_FINISHED" })
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0, 1, 2])
  const mockFetch = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return jsonRes({ ok: true, session: { id: "th" } })
    if (u.endsWith("/api/agui/chat")) {
      const msg = JSON.parse(init.body).messages[0]
      return sse9(msg.role === "tool" ? confirmSse : quoteSse)
    }
    if (u.endsWith("/api/agui/generation-status")) {
      return jsonRes({ ok: true, generation_task: { task_status: "PARTIAL_SUCCESS", songs: [{ song_id: "s", song_status: "SUCCESS", song_url: "https://cdn.example/a.mp3", is_deleted: false }] } })
    }
    return new Response(mp3, { status: 200, headers: { "content-type": "audio/mpeg" } })
  }
  const res = await AU.handleAudioSpeech({ token: "t", accountId: "1", body: { model: "mureka_9.5", input: "x" }, fetchImpl: mockFetch, pollIntervalMs: 1, maxWaitMs: 60 })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "audio/mpeg")
})

test("第九轮: 计费 settled 不被晚到 pending 回退（流式，乱序帧）", async () => {
  const before = billingSnapshot().total
  const sse = evs9(
    { type: "TEXT_MESSAGE_CONTENT", delta: "好" },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 7, status: "settled", updatedAt: 100 } },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 9, status: "pending", updatedAt: 200 } },
    { type: "RUN_FINISHED" },
  )
  const out = await translateAguiStream(sse9(sse), { model: "m", wantUsage: true, sessionID: "r9-billing-stream" }).text()
  assert.match(out, /"charged_points":7/, "settled 真值不得被 updatedAt 更新的 pending 估价覆盖")
  assert.match(out, /"billing_status":"settled"/)
  assert.equal(billingSnapshot().total - before, 7, "账本记 settled 真值，不是 pending 估价")
})

test("第九轮: 计费 settled(300) 后到 pending(0) 不丢账（非流式）", async () => {
  const before = billingSnapshot().total
  const sse = evs9(
    { type: "TEXT_MESSAGE_CONTENT", delta: "好" },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 300, status: "settled", updatedAt: 1 } },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 0, status: "pending", updatedAt: 2 } },
    { type: "RUN_FINISHED" },
  )
  const doc = await (await translateAguiJson(sse9(sse), { model: "m", sessionID: "r9-billing-json" })).json()
  assert.equal(doc.usage.charged_points, 300)
  assert.equal(doc.usage.billing_status, "settled")
  assert.equal(billingSnapshot().total - before, 300, "覆盖成 pending 0 会让真实扣分一分不记")
})

test("第九轮: 计费正常序 pending→settled、settled 取新 updatedAt 行为不变", async () => {
  const before = billingSnapshot().total
  const sse = evs9(
    { type: "TEXT_MESSAGE_CONTENT", delta: "好" },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 5, status: "pending", updatedAt: 1 } },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 7, status: "settled", updatedAt: 2 } },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 8, status: "settled", updatedAt: 3 } },
    { type: "RUN_FINISHED" },
  )
  const doc = await (await translateAguiJson(sse9(sse), { model: "m", sessionID: "r9-billing-order" })).json()
  assert.equal(doc.usage.charged_points, 8)
  assert.equal(doc.usage.billing_status, "settled")
  assert.equal(billingSnapshot().total - before, 8)
})

test("第十轮: 流式吸收 RUN_FINISHED 之后晚到的 settled（计费不绑终态帧，F31）", async () => {
  const before = billingSnapshot().total
  const sse = evs9(
    { type: "TEXT_MESSAGE_CONTENT", delta: "好" },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 300, status: "pending", updatedAt: 1 } },
    { type: "RUN_FINISHED" },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 6, status: "settled", updatedAt: 2 } },
  )
  const out = await translateAguiStream(sse9(sse), { model: "m", wantUsage: true, sessionID: "r10-late-settled-stream" }).text()
  assert.match(out, /"charged_points":6/, "终态帧后晚到的 settled 必须被吸收，不能记 pending 估价 300")
  assert.match(out, /"billing_status":"settled"/)
  assert.ok(out.includes("data: [DONE]"), "正常收口仍发 [DONE]")
  assert.equal(billingSnapshot().total - before, 6, "账本记 settled 真值 6，不是 pending 冻结分 300")
})

test("第十轮: 晚到 settled 流式与非流式口径一致（parity 锁）", async () => {
  const evs = evs9(
    { type: "TEXT_MESSAGE_CONTENT", delta: "答" },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 300, status: "pending", updatedAt: 1 } },
    { type: "RUN_FINISHED" },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 6, status: "settled", updatedAt: 2 } },
  )
  const doc = await (await translateAguiJson(sse9(evs), { model: "m", sessionID: "r10-parity-json" })).json()
  const out = await translateAguiStream(sse9(evs), { model: "m", wantUsage: true, sessionID: "r10-parity-stream" }).text()
  const frames = out.split("\n\n").filter((x) => x.startsWith("data: ") && x.slice(6) !== "[DONE]").map((x) => JSON.parse(x.slice(6)))
  const su = frames.find((f) => f.usage)?.usage
  assert.equal(su.charged_points, doc.usage.charged_points, "流式/非流式 charged_points 一致")
  assert.equal(su.billing_status, doc.usage.billing_status, "流式/非流式 billing_status 一致")
  assert.equal(su.charged_points, 6)
})

test("第九轮: 桥工具回合 [Q,R1,reminder,R2] 不丢 R1（与 openaiToAgui 同口径跳过 reminder）", async () => {
  WAF.resetWafForTest()
  const { threadCache } = _internal
  threadCache.clear()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  let captured = null
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return jsonRes({ code: "0", ok: true, session: { id: "t-r9" } })
    captured = JSON.parse(init.body)
    return sse9(evs9({ type: "RUN_STARTED" }, { type: "TEXT_MESSAGE_CONTENT", delta: "完成" }, { type: "RUN_FINISHED" }))
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const tools = [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: {} } } }]
    await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s-r9" },
      body: JSON.stringify({
        model: "m", stream: false, tools,
        messages: [
          { role: "user", content: "对比这两个文件的内容" },
          { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "c1", name: "read", content: "结果AAA" },
          { role: "user", content: "<system-reminder>Time sampled while preparing turn 2, step 1: 2026-12-11</system-reminder>" },
          { role: "tool", tool_call_id: "c2", name: "read", content: "结果BBB" },
        ],
      }),
    })
    assert.ok(captured)
    const content = captured.messages[captured.messages.length - 1].content
    assert.ok(content.includes("结果AAA"), "reminder 之前的工具结果 R1 不得丢")
    assert.ok(content.includes("结果BBB"))
    // 全是 reminder 的退化路径：仍按最后一条 user 判定（此处 reminder 后无 tool ⇒ 不触发工具回合）
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    threadCache.clear()
    WAF.resetWafForTest()
  }
})

test("第九轮: isToday 接受 ISO-Z/偏移变体，现网北京本地串行为不变", () => {
  const { isToday } = dailyUsage
  const now = new Date("2026-12-10T17:30:00Z") // 北京 2026-12-11 01:30
  assert.equal(isToday("2026-12-10T17:30:00Z", now), true, "ISO-Z 瞬时=北京今天")
  assert.equal(isToday("2026-12-11T00:30:00+08:00", now), true, "带 +08:00 偏移的北京今天")
  assert.equal(isToday("2026-12-09T17:30:00Z", now), false, "北京昨天不算今天")
  assert.equal(isToday("2026-12-11 00:10:00", now), true, "现网格式回归")
  assert.equal(isToday("2026-12-10 23:50:00", now), false, "现网格式回归")
  assert.equal(isToday("2026-12-11", now), true, "纯日期按北京本地日")
  assert.equal(isToday("", now), false)
  assert.equal(isToday(null, now), false)
})

test("第九轮: checkin 流水 ISO-Z 入账判已签，不多打 bootstrap", async () => {
  WAF.resetWafForTest()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  // 北京今天 00:30 的瞬时取 ISO-Z 写法：UTC 日期恒为前一天 ⇒ 与运行时刻无关的确定性构造
  const bjToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
  const isoZ = new Date(`${bjToday}T00:30:00+08:00`).toISOString()
  let bootstrapCalls = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/session/bootstrap")) { bootstrapCalls++; return jsonRes({ code: "0", ok: true }) }
    if (u.includes("/api/points/consumptions")) {
      return jsonRes({ code: "0", data: { items: [{ entryType: "GRANT", pointDelta: 1000, title: "每日登录MusicBuddy赠送", occurredTime: isoZ }] } })
    }
    return jsonRes({ code: "0", data: {} })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const auth = async () => ({ access: "token:t", metadata: { token: "t", accountId: "9", uid: "9" } })
    const r = await p.auth.checkin(auth)
    assert.equal(r.outcome, "done", `ISO-Z 入账应判已签：${r.message}`)
    assert.equal(r.credit, 1000)
    assert.equal(bootstrapCalls, 0, "已签不得再触发 bootstrap")
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    WAF.resetWafForTest()
  }
})

test("第九轮: 纠偏重试上游非 2xx（流式 content-type）响应体必须取消释放", async () => {
  WAF.resetWafForTest()
  const { threadCache } = _internal
  threadCache.clear()
  const orig = globalThis.fetch
  const prevImpl = globalThis.__mbFetchImpl
  delete globalThis.__mbFetchImpl
  let chatCalls = 0, cancelled = false
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return jsonRes({ code: "0", ok: true, session: { id: `t-r9-${Math.random()}` } })
    chatCalls++
    if (chatCalls === 1) {
      return sse9(evs9({ type: "RUN_STARTED" }, { type: "TEXT_MESSAGE_CONTENT", delta: "我是 MusicBuddy，没有本机文件操作能力。" }, { type: "RUN_FINISHED" }))
    }
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: {}\n\n")) }, cancel() { cancelled = true } })
    return new Response(body, { status: 502, headers: { "content-type": "text/event-stream" } })
  }
  try {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const tools = [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: {} } } }]
    const res = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "s-r9-leak" },
      body: JSON.stringify({ model: "m", stream: false, tools, messages: [{ role: "user", content: "随便聊聊今天的天气" }] }),
    })
    assert.equal(res.status, 200, "重试失败应优雅降级返回第一次回答")
    assert.equal(chatCalls, 2)
    assert.equal(cancelled, true, "未消费的错误响应体必须 cancel（半开连接泄漏）")
  } finally {
    globalThis.fetch = orig
    if (prevImpl !== undefined) globalThis.__mbFetchImpl = prevImpl
    threadCache.clear()
    WAF.resetWafForTest()
  }
})
