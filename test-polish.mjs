// 0.2.13 打磨第二批回归测试：node --test test-polish.mjs
// 全 mock、零真实上游请求。globalThis.__mbFetchImpl / __mbWaf / fetch 用后必还原。
// 覆盖：① 只读通道注入 fetch ② verifyToken 取消信号 ③ 作歌 WAF 分类
//       ④ 浏览器工具候选名 ⑤ 倍率回落与标价文案 ⑥ 死代码/单一真源
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, existsSync } from "node:fs"
import http from "node:http"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { runInNewContext } from "node:vm"
import * as C from "./src/constants.mjs"
import * as E from "./src/errors.mjs"
import { mbFetch, parseMb, verifyToken, MISSING_ACCOUNT_RE } from "./src/credential.mjs"
import { todayConsumption } from "./src/daily-usage.mjs"
import * as DU from "./src/daily-usage.mjs"
import * as INS from "./src/insights.mjs"
import { handleAudioSpeech, peekAudioStream, confirmationFromRender, generationOutcome, lastSongTask, songTaskStatus } from "./src/audio.mjs"
import { routeLocalAction } from "./src/localactions.mjs"
import { parseActions, remapActionArgs, bridgeSystemSection, bridgeUserNote, normalizeClientTools, capabilityDenial, DENIAL_CORRECTION } from "./src/toolbridge.mjs"
import { translateAguiStream, parseAguiSSE, openaiToAgui, billingSnapshot, translateAguiJson, chargedPointsOf, loadModels, flattenContent, createSession } from "./src/agui.mjs"
import { resetWafForTest, noteWafHit } from "./src/waf.mjs"
import { MusicBuddyPlugin, _internal } from "./index.mjs"
import { browserTokenLogin, cdpToken, _internal as blInternal } from "./src/browser-login.mjs"

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
const html = (text, status = 200) =>
  new Response(text, { status, headers: { "content-type": "text/html" } })
const WAF_PAGE = '<!DOCTYPE html><html><head><script src="https://waf.tencent.com/501page.html"></script></head><body>blocked</body></html>'
const U = (text) => [{ role: "user", content: text }]
// 北京日界（Date.now()+8h 取 UTC 日期），与 src/daily-usage.mjs isToday 同口径，与本机 TZ 无关
const todayStr = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)

/** globalThis.__mbFetchImpl 快照/还原；mock===undefined 表示临时摘掉注入。 */
async function withInjectedFetch(mock, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "__mbFetchImpl")
  const prev = globalThis.__mbFetchImpl
  if (mock === undefined) delete globalThis.__mbFetchImpl
  else globalThis.__mbFetchImpl = mock
  try { return await fn() } finally {
    if (had) globalThis.__mbFetchImpl = prev
    else delete globalThis.__mbFetchImpl
  }
}

/** globalThis.fetch 快照/还原。 */
async function withGlobalFetch(mock, fn) {
  const prev = globalThis.fetch
  globalThis.fetch = mock
  try { return await fn() } finally { globalThis.fetch = prev }
}

/** WAF 全局账本快照/还原（默认先清零，避免测试间互相污染）。 */
async function withWaf(fn) {
  const w = globalThis.__mbWaf
  const snap = { hits: w.hits, until: w.until }
  resetWafForTest()
  try { return await fn(w) } finally { w.hits = snap.hits; w.until = snap.until }
}

// ─── ① 三条只读通道走注入 fetch（K6/M8）─────────────────────────────────────

test("polish1: todayConsumption 缺省走注入 fetch，URL=API_BASE+端点常量，查询串与鉴权头原样", async () => {
  const calls = []
  const mock = async (url, init) => {
    calls.push({ url: String(url), init })
    return json({ code: "0", data: { items: [
      { occurredTime: `${todayStr()} 10:00:00`, entryType: "DEDUCTION", pointDelta: -300 },
      { occurredTime: `${todayStr()} 09:00:00`, entryType: "GRANT", pointDelta: 1000 },
      { occurredTime: "2020-01-01 00:00:00", entryType: "DEDUCTION", pointDelta: -5 },
    ] } })
  }
  await withInjectedFetch(mock, async () => {
    const r = await todayConsumption("tok", "42", {})
    assert.equal(r.spent, 300, "只算 DEDUCTION，GRANT 不累加")
    assert.equal(r.count, 1)
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${C.API_BASE}${C.P_POINTS_CONSUMPTIONS}?page=1&pageSize=100`)
  assert.equal(calls[0].init.headers["tme-header-token"], "tok")
  assert.equal(calls[0].init.headers["X-Account-Id"], "42")
})

test("polish1: todayConsumption 显式 fetchImpl 优先于 globalThis 注入（签名向后兼容）", async () => {
  const explicitCalls = []
  const explicit = async (url) => { explicitCalls.push(String(url)); return json({ code: "0", data: { items: [] } }) }
  await withInjectedFetch(async () => { throw new Error("不应走注入 fetch") }, async () => {
    const r = await todayConsumption("tok", "42", { fetchImpl: explicit })
    assert.deepEqual(r, { spent: 0, count: 0, pages: 0, truncated: false, partial: false })
  })
  assert.equal(explicitCalls.length, 1)
})

test("polish1: todayConsumption 未注入时回落 globalThis.fetch", async () => {
  const calls = []
  await withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    calls.push(String(url))
    return json({ code: "0", data: { items: [] } })
  }, async () => { await todayConsumption("tok", "42", {}) }))
  assert.equal(calls.length, 1)
})

test("polish1: insights 六条通道缺省全走注入 fetch（GET/POST），URL 与查询串不变", async () => {
  const calls = []
  const mock = async (url, init = {}) => {
    const u = String(url)
    calls.push({ u, method: init.method ?? "GET", body: init.body })
    if (u.includes("/api/referral/overview")) return json({ code: "0", data: { invitedCount: 3, campaign: { inviteLimit: 10 }, inviteCode: "ABC123" } })
    if (u.includes("/api/hotspot-events/available-count")) return json({ code: "0", data: { availableCount: 5 } })
    if (u.includes("/api/hotspot-events")) return json({ code: "0", data: { events: [{ title: "冬日治愈系", hot_word: "治愈" }] } })
    if (u.includes("/api/inspiration-center/prompt-templates")) return json({ code: "0", data: { templates: [{ templateText: "写一首关于雪的歌" }] } })
    if (u.includes("/api/messages/realtime-unread")) return json({ code: "0", data: { rewards: 2 } })
    if (u.includes("/api/messages/latest")) return json({ code: "0", data: { messages: [{ title: "里程碑奖励已到账" }] } })
    if (u.includes("/api/points/tools/price")) return json({ code: "0", data: [{ toolName: "generate_song", pointCost: 300 }] })
    if (u.includes("/api/business-analysis/data-overview")) return json({ code: "0", data: { playCount: 1234 } })
    if (u.includes("/api/business-analysis/promotion-overview")) return json({ code: "0", data: { stage: "成长期" } })
    if (u.includes("/api/referral/code/claim")) return json({ code: "0", data: { inviteCode: "ABC123" } })
    if (u.includes("/api/referral/milestone/claim")) return json({ code: "0", data: { rewardStage: "MILESTONE", pointsAmount: 500 } })
    throw new Error(`意外请求 ${u}`)
  }
  await withInjectedFetch(mock, () => withGlobalFetch(async () => { throw new Error("不应触原生 fetch") }, async () => {
    const ctx = { token: "t", accountId: "1" }
    assert.equal((await INS.referralProgress(ctx)).display, "邀请 3 / 10")
    assert.match(await INS.hotspotTopics(ctx), /冬日治愈系/)
    assert.match(await INS.worksOverview(ctx), /1234/)
    assert.match(await INS.messagesDigest(ctx), /rewards 2/)
    assert.match(await INS.toolPrices(ctx), /generate_song：300 积分/)
    assert.match(await INS.claimReferralRewards(ctx), /\+500 积分/)
  }))
  assert.ok(calls.length >= 10, "六条通道都应打到注入 fetch")
  const overview = calls.find((c) => c.u.includes("/api/referral/overview"))
  assert.equal(overview.u, `${C.API_BASE}/api/referral/overview?campaignKey=${C.CAMPAIGN_KEY}`)
  const hot = calls.find((c) => c.u.includes("/api/hotspot-events?"))
  assert.match(hot.u, /\?month=\d{4}-\d{2}$/)
  const posts = calls.filter((c) => c.method === "POST")
  assert.equal(posts.length, 2, "领码 + 里程碑两条 POST")
  for (const p of posts) assert.deepEqual(JSON.parse(p.body), { campaignKey: C.CAMPAIGN_KEY })
})

test("polish1: insights 可选第二参数 fetchImpl 优先；ctx.fetchImpl 也认（单参调用兼容）", async () => {
  const seen = []
  const explicit = async (url) => { seen.push(String(url)); return json({ code: "0", data: [{ toolName: "x", pointCost: 1 }] }) }
  await withInjectedFetch(async () => { throw new Error("不应走注入 fetch") }, async () => {
    await INS.toolPrices({ token: "t", accountId: "1" }, explicit)
    await INS.toolPrices({ token: "t", accountId: "1", fetchImpl: explicit })
  })
  assert.equal(seen.length, 2)
})

test("polish1: mbFetch 解析顺序 显式 > __mbFetchImpl > globalThis.fetch（调用时动态求值）", async () => {
  const a = async () => "a", b = async () => "b", c = async () => "c"
  assert.equal(await mbFetch(a)(), "a")
  await withInjectedFetch(b, async () => {
    assert.equal(await mbFetch(undefined)(), "b")
    assert.equal(await mbFetch(a)(), "a")
    await withGlobalFetch(c, async () => { assert.equal(await mbFetch(undefined)(), "b") })
  })
  await withInjectedFetch(undefined, () => withGlobalFetch(c, async () => {
    assert.equal(await mbFetch(undefined)(), "c")
  }))
})

// ─── ② verifyToken 尊重取消信号 ──────────────────────────────────────────────

test("polish2: verifyToken 第二探针尊重取消 signal，不再拖满 15s", async () => {
  let probeSawAbort = false
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/user/info")) return json({ code: "0", data: { accountId: 42, displayName: "歌手" } })
    if (u.endsWith("/api/points/current")) {
      // 挂死直到 abort：修复前第二探针只有 15s 超时信号，这里会等满 15s
      return await new Promise((_, rej) => {
        const done = () => { probeSawAbort = true; rej(new DOMException("aborted", "AbortError")) }
        if (init.signal?.aborted) return done()
        init.signal?.addEventListener("abort", done, { once: true })
      })
    }
    throw new Error(`意外请求 ${u}`)
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 30)
  const t0 = Date.now()
  try {
    const r = await verifyToken("tok", "42", mock, ac.signal)
    assert.equal(r.ok, false)
    assert.match(r.reason, /账号 ID 校验失败/)
    assert.ok(probeSawAbort, "第二探针必须收到传入的取消信号")
    assert.ok(Date.now() - t0 < 5000, `取消应立即生效，实际耗时 ${Date.now() - t0}ms`)
  } finally { clearTimeout(timer) }
})

test("polish2: verifyToken 已取消的 signal 直接传到第二探针", async () => {
  const mock = async (url, init = {}) => {
    if (String(url).endsWith("/user/info")) return json({ code: "0", data: { accountId: 42 } })
    assert.equal(init.signal?.aborted, true, "预先取消的 signal 必须传到第二探针")
    throw new DOMException("aborted", "AbortError")
  }
  const r = await verifyToken("tok", "42", mock, AbortSignal.abort())
  assert.equal(r.ok, false)
})

// ─── ③ 作歌通道 WAF 分类 ────────────────────────────────────────────────────

test("polish3: 作歌 chat HTTP 200 风控页 → 429 + Retry-After，noteWafHit 记全局账本", async () => {
  await withWaf(async (w) => {
    const mock = async (url) => {
      const u = String(url)
      if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th-waf" } })
      if (u.endsWith("/api/agui/chat")) return html(WAF_PAGE)
      throw new Error(`意外请求 ${u}`)
    }
    const res = await handleAudioSpeech({
      token: "t", accountId: "1", body: { model: "mureka_9.5", input: "写一首歌" },
      fetchImpl: mock, pollIntervalMs: 1, maxWaitMs: 200,
    })
    assert.equal(res.status, 429)
    const ra = Number(res.headers.get("retry-after"))
    assert.ok(Number.isFinite(ra) && ra >= 1, "429 必须带 Retry-After")
    const doc = await res.json()
    assert.equal(doc.error.code, E.CODES.rateLimited)
    assert.match(doc.error.message, /WAF/, "消息说人话，不抛 HTML")
    assert.equal(w, globalThis.__mbWaf, "账本必须是 globalThis 共享那份")
    assert.equal(w.hits, 1, "noteWafHit 必须被调用")
    assert.ok(w.until > Date.now(), "命中后进入冷却")
  })
})

test("polish3: 宿主出口已记冷却时作歌不再双记账（hits 只 +1）", async () => {
  await withWaf(async (w) => {
    noteWafHit() // 模拟 fetchWithRetry 出口先记了一次
    const before = w.hits
    const mock = async (url) => {
      const u = String(url)
      if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
      if (u.endsWith("/api/agui/chat")) return html(WAF_PAGE)
      throw new Error(`意外请求 ${u}`)
    }
    const res = await handleAudioSpeech({
      token: "t", accountId: "1", body: { model: "mureka_9.5", input: "x" },
      fetchImpl: mock, pollIntervalMs: 1, maxWaitMs: 200,
    })
    assert.equal(res.status, 429)
    assert.equal(w.hits, before, "已有冷却时不得再记一次")
  })
})

test("polish3: 200 业务信封仍 502、登录失效仍 401 expired、非 WAF HTML 仍 502（语义不变）", async () => {
  await withWaf(async (w) => {
    const mk = (chatRes) => async (url) => {
      const u = String(url)
      if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
      if (u.endsWith("/api/agui/chat")) return chatRes()
      throw new Error(`意外请求 ${u}`)
    }
    const args = { token: "t", accountId: "1", body: { model: "mureka_9.5", input: "x" }, pollIntervalMs: 1, maxWaitMs: 200 }
    const r1 = await handleAudioSpeech({ ...args, fetchImpl: mk(() => json({ code: "050001", success: false, message: "积分不足" })) })
    assert.equal(r1.status, 502)
    assert.match((await r1.json()).error.message, /050001/)
    const r2 = await handleAudioSpeech({ ...args, fetchImpl: mk(() => json({ code: "090001", message: "未登录" })) })
    assert.equal(r2.status, 401)
    assert.equal(r2.headers.get("x-magpie-sign-in"), "expired")
    const r3 = await handleAudioSpeech({ ...args, fetchImpl: mk(() => html("<html>普通错误页</html>")) })
    assert.equal(r3.status, 502)
    assert.equal(w.hits, 0, "非 WAF 页不得记风控冷却")
  })
})

test("polish3: generation-status 轮询遇风控页 ⇒ 409 不可重试并记账", async () => {
  await withWaf(async (w) => {
    const evs = (...events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
    const quoteSse = evs(
      { type: "RUN_STARTED" },
      { type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "轻快" } } } } },
      { type: "RUN_FINISHED" },
    )
    const confirmSse = evs(
      { type: "RUN_STARTED" },
      { type: "CUSTOM", name: "musicbuddy_card_state", value: { task_id: "task-w" } },
      { type: "RUN_FINISHED" },
    )
    const mock = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
      if (u.endsWith("/api/agui/chat")) {
        const msg = JSON.parse(init.body).messages[0]
        return new Response(msg.role === "tool" ? confirmSse : quoteSse, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      if (u.endsWith("/api/agui/generation-status")) return html(WAF_PAGE)
      throw new Error(`意外请求 ${u}`)
    }
    const res = await handleAudioSpeech({
      token: "t", accountId: "1", body: { model: "mureka_9.5", input: "x" },
      fetchImpl: mock, pollIntervalMs: 1, maxWaitMs: 200,
    })
    assert.equal(res.status, 409)
    assert.match((await res.json()).error.message, /请勿自动重试|任务可能已创建/)
    assert.equal(w.hits, 1)
  })
})

// ─── ④ 浏览器工具候选名补全 ─────────────────────────────────────────────────

test("polish4: DSH 浏览器工具名命中本地路由，不再回落 pwsh", () => {
  for (const name of ["browser_exec", "new_tab", "open", "browser_navigate"]) {
    const routed = routeLocalAction(U("打开 https://example.com"), [name])
    assert.equal(routed.tool, name)
    if (name === "browser_exec") assert.match(routed.args.code, /new_tab\("https:\/\/example\.com"\)/)
    else assert.deepEqual(routed.args, { url: "https://example.com" })
  }
  // schema 已知且有 url 键 → 照常选键
  assert.deepEqual(
    routeLocalAction(U("打开 https://example.com"), [{ name: "browser_navigate", props: ["url"] }]),
    { tool: "browser_navigate", args: { url: "https://example.com" } },
  )
  // browser_exec 只有 code 时生成真实导航代码，不回落 Start-Process。
  assert.deepEqual(
    routeLocalAction(U("打开 https://example.com"), [{ name: "browser_exec", props: ["code"] }, { name: "pwsh", props: ["command"] }]),
    { tool: "browser_exec", args: { code: 'new_tab("https://example.com")\nwait_for_load()\nprint(page_info())' } },
  )
  // 既有候选优先级不变
  assert.equal(routeLocalAction(U("打开 https://example.com"), ["browser", "browser_exec"]).tool, "browser")
})

// ─── ⑤ 倍率回落与标价文案 ───────────────────────────────────────────────────

test("polish5: 作歌条目缺 costMultiplier 时 rate 回落 1，标价文案以上游报价为准", () => {
  const e = C.audioModelEntry({ id: "mureka_9.5", name: "Mureka 9.5" })
  assert.equal(e.rate, 1, "缺倍率回落 1，不显示 0 倍率")
  assert.equal(C.audioModelEntry({ id: "mureka_8", name: "Mureka 8", costMultiplier: 0 }).rate, 1)
  assert.equal(C.audioModelEntry({ id: "mureka_8", name: "Mureka 8", costMultiplier: 2 }).rate, 2)
  assert.match(e.tag, /以上游报价为准（约 300 积分\/首）/)
  const st = C.staticModels()
  for (const id of C.AUDIO_MODEL_IDS) {
    assert.ok(st[id].rate >= 1, `${id} 静态条目必须有正倍率`)
    assert.match(st[id].tag, /以上游报价为准/)
  }
  // 条目数量不动：7 文本/歌词 + 3 作歌
  assert.equal(C.STATIC_MODEL_SPECS.length, 7)
  assert.equal(Object.keys(st).length, 10)
})

// ─── ⑥ 死代码 / 单一真源 ────────────────────────────────────────────────────

test("polish6: EXPIRED_CODES 单一真源 errors.mjs，constants 重导出同一引用", async () => {
  assert.equal(C.EXPIRED_CODES, E.EXPIRED_CODES, "重导出必须是同一数组引用")
  assert.deepEqual(E.EXPIRED_CODES, ["090001", "100007", "040003"])
  assert.equal(C.isExpiredCode("090001"), true)
  assert.equal(C.isExpiredCode("0"), false)
  for (const code of E.EXPIRED_CODES) {
    const r = await parseMb(json({ code, message: "未登录" }))
    assert.equal(r.expired, true, `parseMb 应判 ${code} 为登录失效`)
  }
  // 数组字面量全源码只允许 errors.mjs 一份
  const hits = []
  for (const f of ["src/constants.mjs", "src/credential.mjs", "src/errors.mjs", "src/agui.mjs", "index.mjs"]) {
    if (readFileSync(new URL(f, import.meta.url), "utf8").includes('["090001", "100007", "040003"]')) hits.push(f)
  }
  assert.deepEqual(hits, ["src/errors.mjs"])
})

test("polish6: 死代码已删（QQ_APP_KEY/dailyGrant/未用导入），在用常量保留", () => {
  assert.equal("QQ_APP_KEY" in C, false)
  assert.equal("dailyGrant" in DU, false)
  const cs = readFileSync(new URL("src/constants.mjs", import.meta.url), "utf8")
  assert.ok(!cs.includes("QQ_APP_KEY"), "constants 源码不得残留 QQ_APP_KEY 字面量")
  const ds = readFileSync(new URL("src/daily-usage.mjs", import.meta.url), "utf8")
  assert.ok(!/export async function dailyGrant/.test(ds))
  const cred = readFileSync(new URL("src/credential.mjs", import.meta.url), "utf8")
  assert.ok(!/\b(PROVIDER|PASSPORT_BASE|SESSION_TTL_MS|P_CHECK_PHONE)\b/.test(cred), "credential 未用导入已清")
  // MAX_UPSTREAM_TOOLS 常量本身必须保留（test.mjs 断言值=64 + 下面行为断言用）；
  // 0.2.40：agui.mjs 对它的导入是死导入（正文只在注释提及），已清——常量保留、导入删。
  assert.equal(C.MAX_UPSTREAM_TOOLS, 64)
  // 第九轮：旧版只断言源码含 "MAX_UPSTREAM_TOOLS" 字符串——import 行本身就含它，
  // 自满足、零行为约束。改成真实行为断言：客户端 tools 再多（哪怕超过 64 硬上限），
  // openaiToAgui 的上游请求体 tools 恒 []（0.2.13 起彻底不发客户端工具）。
  const manyTools = Array.from({ length: C.MAX_UPSTREAM_TOOLS + 1 }, (_, i) => ({
    type: "function", function: { name: `t${i}`, parameters: {} },
  }))
  assert.deepEqual(openaiToAgui({ messages: [{ role: "user", content: "hi" }], tools: manyTools }, "th-polish", "m").tools, [])
  // thread 缓存相关常量不删（index.mjs 正在用 THREAD_TTL_MS/THREAD_MOST）
  const idx = readFileSync(new URL("index.mjs", import.meta.url), "utf8")
  assert.ok(idx.includes("THREAD_TTL_MS") && idx.includes("THREAD_MOST"))
  assert.equal(typeof C.THREAD_CACHE_TTL_MS, "number")
  assert.equal(typeof C.THREAD_CACHE_MAX, "number")
})

// ─── ⑦ 能力声明与行为对齐（0.2.14）─────────────────────────────────────────

test("polish7: 采样参数未转发 ⇒ capabilities.temperature 声明 false（不虚假承诺）", () => {
  const m = C.staticModels()["ds-v4.1-flash-official"]
  assert.equal(m.capabilities.temperature, false, "openaiToAgui 不转发 temperature，声明必须 false")
  // 作歌 audio-only 本来就是 false
  assert.equal(C.staticModels()["mureka_9.5"].capabilities.temperature, false)
})

// ─── 文件卫生（本批改过的文件）──────────────────────────────────────────────

// ─── ⑧ 0.2.15：桥参数键重映射 / 多目标闸门 / 单词命令 / verifyToken 注入链 ───

const READ_SCHEMA = [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, required: ["file_path"] } } }]

test("polish8: 桥路径 parseActions 按宿主 schema 重映射 path→file_path", () => {
  const idx = new Map([["read", ["file_path", "offset", "limit"]]])
  const acts = parseActions('{"tool":"read","args":{"path":"D:\\\\a.txt"}}', ["read"], idx)
  assert.equal(acts.length, 1)
  assert.deepEqual(acts[0].args, { file_path: "D:\\a.txt" })
  // 键已在 props 里 ⇒ 不动
  const keep = parseActions('{"tool":"read","args":{"file_path":"D:\\\\a.txt","limit":5}}', ["read"], idx)
  assert.deepEqual(keep[0].args, { file_path: "D:\\a.txt", limit: 5 })
  // 无 toolIndex ⇒ 老行为原样透传
  const legacy = parseActions('{"tool":"read","args":{"path":"D:\\\\a.txt"}}', ["read"])
  assert.deepEqual(legacy[0].args, { path: "D:\\a.txt" })
  // props 未知（空数组）⇒ 原样
  const unknown = parseActions('{"tool":"read","args":{"path":"x"}}', ["read"], new Map([["read", []]]))
  assert.deepEqual(unknown[0].args, { path: "x" })
  // 找不到同类候选键 ⇒ 不丢参数
  const noMatch = remapActionArgs({ tool: "read", args: { weird: 1 } }, idx)
  assert.deepEqual(noMatch.args, { weird: 1 })
})

test("polish8: 桥提示词清单带参数键（模型不再猜 path）", () => {
  const sys = bridgeSystemSection(READ_SCHEMA)
  const note = bridgeUserNote(READ_SCHEMA)
  assert.match(sys, /read（参数：file_path, offset, limit）/)
  assert.match(note, /read（参数：file_path, offset, limit）/)
  assert.match(sys, /file_path，不是 path/)
  assert.match(note, /file_path，不是 path/)
})

test("polish9: 多目标不再拼成假路径（放行走上游）", () => {
  const tools = [{ name: "read", props: ["file_path"] }, { name: "list", props: ["path"] }, { name: "pwsh", props: ["command"] }]
  assert.equal(routeLocalAction(U("读一下 D:\\a.md D:\\b.md"), tools), null)
  assert.equal(routeLocalAction(U("列一下 D:\\a\\ D:\\b\\"), tools), null)
  assert.equal(routeLocalAction(U("读一下 D:\\a.md C:\\b.md"), tools), null)
  // 0.2.16：引号包裹的多目标同样拒绝（ ASCII 与中文引号）
  assert.equal(routeLocalAction(U('读一下 "D:\\a.md D:\\b.md"'), tools), null)
  assert.equal(routeLocalAction(U("读一下 “D:\\a.md D:\\b.md”"), tools), null)
  // 单个带空格绝对路径仍命中（0.2.10 例外不被破坏；引号单目标 likewise）
  const one = routeLocalAction(U("读一下 D:\\DSH NEXT\\a.md"), tools)
  assert.equal(one?.tool, "read")
  assert.deepEqual(one?.args, { file_path: "D:\\DSH NEXT\\a.md" })
  const q = routeLocalAction(U('读一下 "D:\\DSH NEXT\\a.md"'), tools)
  assert.deepEqual(q?.args, { file_path: "D:\\DSH NEXT\\a.md" })
})

test("polish9: 无引号单词命令命中白名单即本地路由", () => {
  const tools = [{ name: "pwsh", props: ["command"] }]
  const r = routeLocalAction(U("跑一下 Get-Date"), tools)
  assert.equal(r?.tool, "pwsh")
  assert.deepEqual(r?.args, { command: "Get-Date" })
  // 非白名单首词仍放行走上游
  assert.equal(routeLocalAction(U("跑一下 删除所有文件"), tools), null)
})

test("polish10: verifyToken 缺省走注入链（不再原生 fetch）", async () => {
  await withInjectedFetch(async (url) => {
    const u = String(url)
    if (u.endsWith("/user/info")) return json({ code: "0", data: { accountId: "42", displayName: "x" } })
    if (u.endsWith("/api/points/current")) return json({ code: "0", data: { availablePoints: 1 } })
    throw new Error(`意外请求 ${u}`)
  }, async () => {
    const r = await verifyToken("tok", "42")
    assert.equal(r.ok, true)
  })
})

test("polish: 本批改动文件无 U+FFFD / BOM / 裸 NUL", () => {
  const files = ["src/constants.mjs", "src/errors.mjs", "src/credential.mjs", "src/daily-usage.mjs",
    "src/insights.mjs", "src/audio.mjs", "src/localactions.mjs", "src/toolbridge.mjs", "src/agui.mjs",
    "index.mjs", "scripts/check.mjs", "test-polish.mjs"]
  for (const f of files) {
    const buf = readFileSync(new URL(f, import.meta.url))
    assert.ok(!buf.includes(0), `${f} 有裸 NUL`)
    assert.ok(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `${f} 有 BOM`)
    assert.ok(!buf.toString("utf8").includes("\uFFFD"), `${f} 有 U+FFFD`)
  }
})

// ─── ⑨ 第二轮 bug 猎查回归（0.2.16）─────────────────────────────────────────

test("polish11: WAF 冷却期内 usage/models/checkin/action 都不打上游", async () => {
  await withWaf(async () => {
    noteWafHit() // 进入冷却
    let calls = 0
    await withInjectedFetch(undefined, () => withGlobalFetch(async () => {
      calls++
      return json({ code: "0", data: {} })
    }, async () => {
      const p = await MusicBuddyPlugin({})
      const getAuth = async () => ({ access: "token:t", metadata: { token: "t", accountId: "9" } })
      const u = await p.auth.usage(getAuth)
      assert.equal(u.signIn, "kept")
      assert.deepEqual(u.windows, [])
      assert.match(u.error, /WAF/)
      const given = { models: { x: { id: "x" } } }
      const m = await p.provider.models(given, { auth: await getAuth() })
      assert.equal(m, given.models, "冷却期原样交回 given.models")
      assert.equal(m[Symbol.for("magpie.fellBack")], true)
      const ci = await p.auth.checkin(getAuth)
      assert.equal(ci.outcome, "failed")
      const act = await p.auth.action(getAuth, null, { id: "prices" })
      assert.match(act.message, /WAF/)
      assert.equal(calls, 0, `冷却期一个字节都不该打上游，实际打了 ${calls} 次`)
    }))
  })
})

test("polish11: bridgeUserNote 钉死预算，60 长名工具不挤掉用户原文", async () => {
  const mk = (name, props) => ({ type: "function", function: { name, description: "描述".repeat(20), parameters: { type: "object", properties: Object.fromEntries(props.map((p) => [p, { type: "string" }])) } } })
  const tools = Array.from({ length: 60 }, (_, i) => mk(`mcp__magpie-server-${i}__do_something_${i}`, ["file_path", "directory", "recursive", "encoding", "offset", "limit", "pattern", "sandbox_permissions"]))
  const note = bridgeUserNote(tools)
  assert.ok(note.length <= 4000, `note 应 ≤ 4000，实际 ${note.length}`)
  assert.match(note, /其余 \d+ 个工具见 system_prompt/, "超预算应截尾并标注")
  // 端到端：短用户消息必须保留，不被 note 挤成截断标记
  const { threadCache } = _internal
  threadCache.clear()
  let captured = null
  const sse = `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":"好的"}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url, init) => {
    if (String(url).includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t1" } })
    captured = JSON.parse(init.body)
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", headers: { "x-musicbuddy-session-id": "s-note" },
      body: JSON.stringify({ model: "m", stream: false, tools, messages: [{ role: "user", content: "读一下 D:\\a.md" }] }),
    })
    const userMsg = captured.messages[captured.messages.length - 1].content
    assert.ok(userMsg.includes("读一下 D:\\a.md"), "用户原文必须保留，不能被 note 挤成截断标记")
    assert.ok(userMsg.length <= C.MAX_FORWARDED_USER_CHARS)
  })))
})

test("polish11: peekAudioStream 头探测超时取消上游 reader（不泄漏连接）", async () => {
  let cancelled = false
  const hangingBody = new ReadableStream({
    start(c) { c.enqueue(new Uint8Array([0x49])) }, // 只给 1 字节后挂死，凑不满 12 字节
    cancel() { cancelled = true },
  })
  const res = new Response(hangingBody, { headers: { "content-type": "audio/mpeg" } })
  await assert.rejects(peekAudioStream(res, 50), /音频头探测超时/)
  assert.ok(cancelled, "超时必须取消上游 reader，否则连接半开泄漏")
})

test("polish11: 作歌完成但 CDN 回 200 错误页 → 409 且取消音频上游", async () => {
  const evs = (...e) => e.map((x) => `data: ${JSON.stringify(x)}\n\n`).join("")
  const quote = evs(
    { type: "RUN_STARTED" },
    { type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "轻快" } } } } },
    { type: "RUN_FINISHED" },
  )
  const confirm = evs({ type: "RUN_STARTED" }, { type: "CUSTOM", name: "card", value: { task_id: "task-1" } }, { type: "RUN_FINISHED" })
  let audioCancelled = false
  const htmlBody = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode("<html>error page</html>")) }, // 保持打开，模拟连接未释放
    cancel() { audioCancelled = true },
  })
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
    if (u.endsWith("/api/agui/chat")) {
      const msg = JSON.parse(init.body).messages[0]
      return new Response(msg.role === "tool" ? confirm : quote, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.endsWith("/api/agui/generation-status")) return json({ code: "0", data: { generation_task: { task_status: "COMPLETED", songs: [{ song_id: "s1", song_status: "COMPLETED", song_url: "https://cdn.example/s1.mp3" }] } } })
    if (u.includes("cdn.example")) return new Response(htmlBody, { status: 200, headers: { "content-type": "text/html" } })
    throw new Error(`意外请求 ${u}`)
  }
  const res = await handleAudioSpeech({ token: "t", accountId: "1", body: { model: "mureka_9.5", input: "x" }, fetchImpl: mock, pollIntervalMs: 1, maxWaitMs: 500 })
  assert.equal(res.status, 409)
  assert.match((await res.json()).error.message, /请勿自动重试|任务可能已创建/)
  assert.ok(audioCancelled, "错误页必须取消上游音频连接，不能半开泄漏")
})

test("polish11: 401 中文「账号 ID」写法判 missingAccount，不误标 expired", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t1" } })
    return json({ message: "账号 ID 必须为正整数" }, 401)
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "今天天气如何" }] }),
    })
    assert.equal(r.status, 400, "缺账号 ID 是 400 配置问题，不是 401 登录失效")
    const doc = await r.json()
    assert.equal(doc.error.code, E.CODES.invalidRequest)
    assert.equal(r.headers.get("x-magpie-sign-in"), "kept", "不得标 expired 让用户反复重登")
  })))
})

test("polish11: 浏览器启动失败快速失败且不崩宿主进程（spawn error 有监听）", async () => {
  const t0 = Date.now()
  await assert.rejects(
    browserTokenLogin({ url: "https://example.com", browser: { path: "Z:\\missing\\chrome.exe", name: "x" }, timeoutMs: 8000, onCapture: async () => ({ done: false }) }),
    /浏览器启动失败/,
  )
  assert.ok(Date.now() - t0 < 5000, "应快速失败而非空等满超时")
})

// ─── ⑫ 0.2.16 收口：轮询 429 透传 Retry-After / 作歌冷却闸门带头 / 引号多目标 ───

test("polish12: generation-status 纯 429 JSON ⇒ 409 不可重试，消息保留 Retry-After", async () => {
  const evs = (...e) => e.map((x) => `data: ${JSON.stringify(x)}\n\n`).join("")
  const quote = evs(
    { type: "RUN_STARTED" },
    { type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "轻快" } } } } },
    { type: "RUN_FINISHED" },
  )
  const confirm = evs({ type: "RUN_STARTED" }, { type: "CUSTOM", name: "card", value: { task_id: "task-1" } }, { type: "RUN_FINISHED" })
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
    if (u.endsWith("/api/agui/chat")) {
      const msg = JSON.parse(init.body).messages[0]
      return new Response(msg.role === "tool" ? confirm : quote, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.endsWith("/api/agui/generation-status")) return new Response(JSON.stringify({ code: "0", message: "rate limited" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "42" } })
    throw new Error(`意外请求 ${u}`)
  }
  const res = await handleAudioSpeech({ token: "t", accountId: "1", body: { model: "mureka_9.5", input: "x" }, fetchImpl: mock, pollIntervalMs: 1, maxWaitMs: 500 })
  assert.equal(res.status, 409)
  const doc = await res.json()
  assert.match(doc.error.message, /任务已创建/)
  assert.match(doc.error.message, /Retry-After 42s/)
})

test("polish12: 作歌 loader 冷却闸门 429 带 retry-after 头（与 chat 同口径）", async () => {
  await withWaf(async (w) => {
    noteWafHit()
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const r = await loader.fetch("http://x/v1/audio/speech", {
      method: "POST", body: JSON.stringify({ model: "mureka_9.5", input: "x" }),
    })
    assert.equal(r.status, 429)
    const ra = Number(r.headers.get("retry-after"))
    assert.ok(ra >= 1, "冷却闸门必须给 retry-after，宿主才能精确冷却")
    assert.equal(w.hits, 1, "闸门不得重复记账")
  })
})

test("polish13: 200 信封失效码优先于 missingAccount 文案（0.2.17 顺序修复）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t1" } })
    return json({ code: "090001", message: "账号 ID 对应的登录已失效" })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "今天天气如何" }] }),
    })
    assert.equal(r.status, 401, "090001 是登录失效，不能被文案匹配抢成 400 配置问题")
    assert.equal(r.headers.get("x-magpie-sign-in"), "expired")
  })))
  threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t2" } })
    return json({ code: "0", success: true, message: "账号 ID 校验通过" })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "今天天气如何" }] }),
    })
    assert.notEqual(r.status, 400, "成功信带账号字样不得误杀成 missingAccount")
  })))
})

// ─── ⑭ 第三轮代码猎查（code3）：核心工具置顶 / 目录拉取失败短 TTL / 流取消 499 / CDP 挂死 ───

test("polish14: 核心工具（read/write/edit/glob/grep/pwsh）置顶，100+ 工具截断不丢", () => {
  // DSH 工具顺序不保证核心在前：read/write 常排在 MCP 工具之后（本会话实测 read≈85 位）。
  // 只钉媒体工具时，60 截断会把 read/write 整个丢掉 ⇒ 模型无法读写文件（0.2.11 图像故障同类）。
  const filler = Array.from({ length: 100 }, (_, i) => ({ name: `mcp__filler__tool_${i}`, description: "d" }))
  const core = ["read", "write", "edit", "glob", "grep", "pwsh"].map((n) => ({
    name: n, description: "core", parameters: { type: "object", properties: { file_path: {}, offset: {}, limit: {}, content: {}, command: {}, pattern: {} } },
  }))
  const tools = [...filler, ...core, { name: "mcp__magpie-image__generate_image", description: "gen" }]
  const out = normalizeClientTools(tools)
  assert.ok(out.length <= 60)
  for (const n of ["read", "write", "edit", "glob", "grep", "pwsh"]) {
    assert.ok(out.some((t) => t.name === n), `核心工具 ${n} 必须在 60 截断后存活`)
  }
  assert.ok(out.some((t) => t.name === "mcp__magpie-image__generate_image"), "媒体置顶不回退")
  const note = bridgeUserNote(tools)
  for (const n of ["read", "write", "edit", "glob", "grep", "pwsh"]) {
    assert.ok(note.includes(`- ${n}`), `note 预算截尾后必须仍含核心工具 ${n}`)
  }
})

test("polish14: 模型目录失败短 TTL——连续失败不反复打上游，refresh:true 绕过", async () => {
  const p = await MusicBuddyPlugin({})
  let calls = 0
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async () => {
    calls++
    throw new Error("网络挂了")
  }, async () => {
    const auth = { access: "token:failttl-tok", metadata: { token: "failttl-tok", accountId: "91414" } }
    const given = { models: { kept: { id: "kept", name: "上一份好目录" } } }
    const out1 = await p.provider.models(given, { auth })
    const out2 = await p.provider.models(given, { auth })
    assert.equal(calls, 1, "失败短 TTL 内必须吃缓存，不能每次打上游（故障期放大撞风控）")
    assert.equal(out2, out1)
    assert.equal(out2[Symbol.for("magpie.fellBack")], true)
    await p.provider.models(given, { auth, refresh: true })
    assert.equal(calls, 2, "refresh:true 是用户明确刷新，必须绕过失败缓存")
  })))
})

test("polish14: 流式读流 AbortError（用户取消）⇒ 499 取消帧，不是 504 解析失败", async () => {
  const enc = new TextEncoder()
  let n = 0
  const body = new ReadableStream({
    pull(c) {
      n++
      if (n === 1) { c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", delta: "半句" })}\n\n`)); return }
      c.error(new DOMException("This operation was aborted", "AbortError"))
    },
  })
  const resp = translateAguiStream(new Response(body), { model: "m" })
  const text = await resp.text()
  const frames = text.split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)))
  const err = frames.find((f) => f.error)
  assert.ok(err, "必须有顶层 error 帧")
  assert.equal(err.error.status, 499, "用户取消是 499，不是 504（agent 不该重试已放弃的请求）")
  assert.equal(err.error.code, "invalid_request")
  assert.ok(!text.includes("[DONE]"))
})

test("polish14: 流式读流 TimeoutError 仍 504 upstream_timeout（取消分类不误伤）", async () => {
  const body = new ReadableStream({
    pull(c) { c.error(new DOMException("signal timed out", "TimeoutError")) },
  })
  const resp = translateAguiStream(new Response(body), { model: "m" })
  const text = await resp.text()
  const frames = text.split("\n\n").filter((f) => f.startsWith("data: ")).map((f) => JSON.parse(f.slice(6)))
  const err = frames.find((f) => f.error)
  assert.ok(err)
  assert.equal(err.error.status, 504)
  assert.equal(err.error.code, "upstream_timeout")
})

test("polish14: CDP 连接中途关闭（登录窗口被关/浏览器崩溃）⇒ cdpToken 快速失败，不无限挂起", { timeout: 8000 }, async () => {
  const OrigWS = globalThis.WebSocket
  class FakeWS {
    constructor() { this.ls = {}; setTimeout(() => this._fire("open", {}), 0) }
    addEventListener(t, fn) { (this.ls[t] ??= []).push(fn) }
    removeEventListener(t, fn) { this.ls[t] = (this.ls[t] ?? []).filter((f) => f !== fn) }
    _fire(t, ev) { for (const fn of [...(this.ls[t] ?? [])]) fn(ev) }
    send() { setTimeout(() => this._fire("close", {}), 10) }
    close() {}
  }
  globalThis.WebSocket = FakeWS
  try {
    await assert.rejects(() => cdpToken("ws://127.0.0.1:9/devtools/page/x"), /CDP/)
  } finally { globalThis.WebSocket = OrigWS }
})

test("polish15: 200 业务错误信封 message 回显 token 必须 redact（0.2.17）", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t9" } })
    return json({ code: "050001", success: false, message: "审核失败 tok-SECRET-123 请重试" })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok-SECRET-123", metadata: { token: "tok-SECRET-123", accountId: "1" } }))
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "今天天气如何" }] }),
    })
    const body = await r.text()
    assert.ok(!body.includes("tok-SECRET-123"), "200 信封错误文本不得回显 token")
  })))
})
test("polish16: 复合命令/子表达式/重定向一律放行走上游（0.2.18 白名单完整性）", () => {
  const tools = [{ name: "pwsh", props: ["command"] }]
  const bad = [
    "跑一下 Get-ChildItem 'D:\\x'; Remove-Item D:\\y",
    "跑一下 Get-Date ; Remove-Item D:\\y",
    "跑一下 Get-Date $(Remove-Item D:\\y)",
    "跑一下 Get-Date `Remove-Item D:\\y`",
    "跑一下 Get-Date | Out-File D:\\y",
    "跑一下 Get-Date & Remove-Item D:\\y",
    "跑一下 Get-Date > D:\\y",
    "跑一下 Get-Date\nRemove-Item D:\\y",
    '跑一下 "Get-Date; Remove-Item D:\\y"',
  ]
  for (const s of bad) assert.equal(routeLocalAction(U(s), tools), null, s)
  const ok = routeLocalAction(U("跑一下 Get-Date"), tools)
  assert.equal(ok.tool, "pwsh")
  assert.equal(ok.args.command, "Get-Date")
  const env = routeLocalAction(U("跑一下 Get-ChildItem $env:TEMP"), tools)
  assert.equal(env.args.command, "Get-ChildItem $env:TEMP", "普通变量展开仍是单命令，放行")
  const q = routeLocalAction(U('跑一下 "Get-Date -Format o"'), tools)
  assert.equal(q.args.command, "Get-Date -Format o")
})

// ─── 第四轮猎查回归（agui SSE 字节边界 / 陷阱 #90 共享面 / import / 路由 / 桥解析）───

test("polish17: SSE 裸 CR 行结束符归一（SSE spec 三种行结束符之一，含跨 chunk）", async () => {
  const enc = new TextEncoder()
  const mk = (chunks) => new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(typeof ch === "string" ? enc.encode(ch) : ch); c.close() } })
  const collect = async (chunks) => { const out = []; for await (const e of parseAguiSSE(mk(chunks))) out.push(e); return out }
  const T = '{"type":"TEXT_MESSAGE_CONTENT","delta":"a"}'
  const F = '{"type":"RUN_FINISHED"}'
  const evs = await collect([`data: ${T}\r\rdata: ${F}\r\r`])
  assert.equal(evs.length, 2, "CR-only 流不得整段丢帧")
  assert.equal(evs[0].delta, "a")
  const evs2 = await collect([`data: ${T}\r`, `\rdata: ${F}\r\r`])
  assert.equal(evs2.length, 2, "裸 CR 跨 chunk 也要成帧")
  const evs3 = await collect([`data: ${T}\r\n\r\ndata: ${F}\r\n\r\n`])
  assert.equal(evs3.length, 2, "CRLF 回归不受影响")
  const evs4 = await collect([`data: ${T}\n\ndata: ${F}\n\n`])
  assert.equal(evs4.length, 2, "LF 回归不受影响")
})

test("polish17: 双实例缓存挂 globalThis（陷阱 #90：并发同 key 单打上游 + thread 同一份）", async () => {
  const A = await import(new URL("./index.mjs?audit4=A", import.meta.url).href)
  const B = await import(new URL("./index.mjs?audit4=B", import.meta.url).href)
  assert.equal(A._internal.threadCache, B._internal.threadCache, "两份模块必须共用同一 threadCache")
  assert.equal(A._internal.threadCache, globalThis.__mbThreadCache)
  const calls = []
  const mock = async (url) => {
    calls.push(String(url))
    await new Promise((r) => setTimeout(r, 20))
    return json({ code: "0", models: [{ id: "ds-v4.1-flash-official", label: "DS", category: "text", costMultiplier: 0.1 }] })
  }
  const auth = { access: "token:tok", metadata: { accountId: "999001", token: "tok" } }
  await withWaf(() => withGlobalFetch(mock, async () => {
    const pa = await A.MusicBuddyPlugin({}, {})
    const pb = await B.MusicBuddyPlugin({}, {})
    await Promise.all([pa.provider.models({}, { auth }), pb.provider.models({}, { auth })])
  }))
  assert.equal(calls.filter((u) => u.includes("/agui/models")).length, 1, "双实例并发同 key 只打一次上游")
})

test("polish17: usage 并发单飞（同账号并发画卡片只打一次 points/current）", async () => {
  const p = await MusicBuddyPlugin({}, {})
  const calls = []
  const auth = { access: "token:tok", metadata: { accountId: "999002", token: "tok" } }
  const mock = async (url) => {
    calls.push(String(url))
    await new Promise((r) => setTimeout(r, 20))
    const u = String(url)
    if (u.includes("/points/current")) return json({ code: "0", data: { availablePoints: 50 } })
    if (u.includes("/points/consumptions")) return json({ code: "0", data: { items: [], total: 0 } })
    if (u.includes("/user/info")) return json({ code: "0", data: { vipName: "免费版" } })
    return json({ code: "0", data: {} })
  }
  await withWaf(() => withGlobalFetch(mock, async () => {
    const [u1, u2] = await Promise.all([p.auth.usage(async () => auth), p.auth.usage(async () => auth)])
    assert.equal(u1.balance, "50 积分")
    assert.equal(u2.balance, "50 积分")
  }))
  assert.equal(calls.filter((u) => u.includes("/points/current")).length, 1)
})

test("polish17: import 复合前缀 token: Bearer 迭代剥离（上游收到的必须是裸 token）", async () => {
  const p = await MusicBuddyPlugin({}, {})
  const seen = []
  const mock = async (url, init) => {
    seen.push({ url: String(url), token: init?.headers?.["tme-header-token"] })
    return json({ code: "0", data: { accountId: 999003, availablePoints: 1 } })
  }
  await withGlobalFetch(mock, async () => {
    const r = await p.auth.import("token: Bearer tok\t999003")
    assert.equal(r[0].type, "success")
    const r2 = await p.auth.import("Bearer token: tok\t999003")
    assert.equal(r2[0].type, "success")
  })
  assert.ok(seen.length >= 4 && seen.every((s) => s.token === "tok"), JSON.stringify(seen))
})

test("polish17: import 成功清账号 thread 缓存（与 persist 同口径的重登失效）", async () => {
  const p = await MusicBuddyPlugin({}, {})
  _internal.threadCache.clear()
  _internal.threadSet("999004\u0000s", "old-thread")
  const mock = async () => json({ code: "0", data: { accountId: 999004, availablePoints: 1 } })
  await withGlobalFetch(mock, async () => {
    const r = await p.auth.import("newtok\t999004")
    assert.equal(r[0].type, "success")
  })
  assert.equal(_internal.threadCache.has("999004\u0000s"), false, "import 重登后旧 thread 必须清掉")
  _internal.threadCache.clear()
})

test("polish17: 引号目标后跟中文句号仍路由（cleanToken 先剥标点再认引号）", () => {
  const read = [{ name: "read", props: ["file_path"] }]
  const browser = [{ name: "browser", props: ["url"] }]
  assert.equal(routeLocalAction(U('读一下 "D:\\a.md"。'), read)?.args.file_path, "D:\\a.md")
  assert.equal(routeLocalAction(U('打开 "https://x.com"。'), browser)?.args.url, "https://x.com")
  assert.equal(routeLocalAction(U("读一下 「D:\\a.md」。"), read)?.args.file_path, "D:\\a.md")
})

test("polish17: 打开 + 绝对文件路径 → read（中英文动词对称，URL 形状仍归浏览器）", () => {
  const tools = [{ name: "read", props: ["file_path"] }, { name: "browser", props: ["url"] }]
  assert.equal(routeLocalAction(U("打开 D:\\a.md"), tools)?.tool, "read")
  assert.equal(routeLocalAction(U("打开一下 D:\\a.md"), tools)?.tool, "read")
  assert.equal(routeLocalAction(U("打开 https://x.com"), tools)?.tool, "browser")
  assert.equal(routeLocalAction(U("打开 example.com"), tools)?.tool, "browser")
})

test("polish17: parseActions 嵌套 wrapper / 坏外壳内的动作可恢复；args 数据不误提取", () => {
  const known = ["read"]
  const idx = new Map([["read", ["file_path"]]])
  const A = '{"tool":"read","args":{"file_path":"D:\\\\a.md"}}'
  assert.equal(parseActions('{"result":' + A + '}', known, idx).length, 1)
  assert.equal(parseActions('{"actions":[' + A + ']}', known, idx).length, 1)
  assert.equal(parseActions('{"broken": oops, "inner":' + A + '}', known, idx).length, 1)
  const withData = '{"tool":"read","args":{"file_path":"D:\\\\a.md","meta":{"tool":"read","args":{"file_path":"D:\\\\b.md"}}}}'
  assert.equal(parseActions(withData, known, idx).length, 1, "命中动作的 span 整段跳过，args 嵌套数据不得当第二个动作")
})

test("polish17: parseActions 键序去重 + 病态嵌套花括号有界不挂死", () => {
  const known = ["write", "read"]
  const a1 = '{"tool":"write","args":{"content":"x","file_path":"D:\\\\a.md"}}'
  const a2 = '{"tool":"write","args":{"file_path":"D:\\\\a.md","content":"x"}}'
  assert.equal(parseActions(a1 + "\n" + a2, known).length, 1, "键序不同的同一动作只执行一次")
  const deep = '{"w":'.repeat(3000) + '{"tool":"read","args":{}}' + '}'.repeat(3000)
  const t0 = Date.now()
  const r = parseActions(deep, known)
  assert.ok(Array.isArray(r) && Date.now() - t0 < 2000, "work 预算必须封顶扫描成本")
})

// ─── 第五轮猎查（0.2.19）─────────────────────────────────────────────────────

test("polish18: system content 数组/null/图片段与 user 同口径 flattenContent（不泄 base64、不塞 JSON 噪声）", () => {
  const body = {
    model: "m",
    messages: [
      { role: "system", content: [{ type: "text", text: "规则A" }, { type: "text", text: "规则B" }] },
      { role: "system", content: null },
      { role: "system", content: [{ type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(5000) } }] },
      { role: "user", content: "你好" },
    ],
  }
  const sp = openaiToAgui(body, "t1", "m1").state.system_prompt ?? ""
  assert.ok(sp.includes("规则A") && sp.includes("规则B"), "多段 text 必须保留原文")
  assert.ok(!sp.includes('[{"type"'), "不得把 JSON 语法当指令文本")
  assert.ok(!sp.includes("AAAA"), "图片 base64 不得进 system_prompt（会吃光 4000 预算）")
  assert.ok(!sp.includes('""'), "null content 不得产生垃圾引号")
  assert.ok(sp.includes("[图片"), "图片段降级为占位文字，与 user 路径一致")
  // 字符串 system 行为不变（旧口径回归）
  const s2 = openaiToAgui({ messages: [{ role: "system", content: "你是音乐助手" }, { role: "user", content: "hi" }] }, "t", "m")
  assert.equal(s2.state.system_prompt, "你是音乐助手")
})

test("polish18: cdpOpen 升级挂死（open/error 都不来）⇒ 超时 reject 并 close，不无限挂起", { timeout: 8000 }, async () => {
  const OrigWS = globalThis.WebSocket
  const instances = []
  class DeadWS {
    constructor() { this.closed = false; instances.push(this) }
    addEventListener() {}
    removeEventListener() {}
    close() { this.closed = true }
    send() {}
  }
  globalThis.WebSocket = DeadWS
  try {
    const t0 = Date.now()
    await assert.rejects(() => blInternal.cdpOpen("ws://127.0.0.1:1/devtools/page/x", 50), /连接超时/)
    assert.ok(Date.now() - t0 < 2000, "必须在超时参数附近 settle，而不是挂死")
    assert.equal(instances[0].closed, true, "超时必须 close，避免泄漏半开 WS")
  } finally { globalThis.WebSocket = OrigWS }
})

test("polish18: cdpBanner cdpSend 失败也 close WS（旧版只成功路径 close，失败泄漏连接）", { timeout: 8000 }, async () => {
  const OrigWS = globalThis.WebSocket
  const instances = []
  class SendThrowWS {
    constructor() { this.ls = {}; this.closed = false; instances.push(this); setTimeout(() => this._fire("open", {}), 0) }
    addEventListener(t, fn) { (this.ls[t] ??= []).push(fn) }
    removeEventListener(t, fn) { this.ls[t] = (this.ls[t] ?? []).filter((f) => f !== fn) }
    _fire(t, ev) { for (const fn of [...(this.ls[t] ?? [])]) fn(ev) }
    send() { throw new Error("ws send boom") }
    close() { this.closed = true }
  }
  globalThis.WebSocket = SendThrowWS
  try {
    await blInternal.cdpBanner("ws://127.0.0.1:1/devtools/page/x", "提示", "info") // 不抛（banner 尽力而为）
    assert.equal(instances[0].closed, true, "send 失败路径必须 close WS")
  } finally { globalThis.WebSocket = OrigWS }
})

test("polish18: 浏览器进程秒退（非零码）⇒ 立即报错，不空转满 deadline", { timeout: 15000 }, async () => {
  const t0 = Date.now()
  await assert.rejects(
    () => browserTokenLogin({
      url: "https://example.invalid/",
      timeoutMs: 6000,
      // node 不认 --remote-debugging-port ⇒ 秒退 code 9（模拟缺 DLL/参数被拒/杀软拦截）
      browser: { name: "node", path: process.execPath },
      onCapture: async () => ({ done: false }),
    }),
    /提前退出/,
  )
  assert.ok(Date.now() - t0 < 4000, "必须秒级失败，而不是等满 6s deadline（生产是 5 分钟）")
})

// ─── 第八轮代码猎查（code8）：audio 超时分类 / CDN 早退释放 / RUN_ERROR 归类 / 轮询出口 / import 代际 ───

const C8_ARGS = { token: "t", accountId: "1", body: { model: "mureka_9.5", input: "x" }, pollIntervalMs: 1, maxWaitMs: 300 }
const c8Evs = (...e) => e.map((x) => `data: ${JSON.stringify(x)}\n\n`).join("")
const C8_QUOTE = c8Evs(
  { type: "RUN_STARTED" },
  { type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "轻快" } } } } },
  { type: "RUN_FINISHED" },
)
const C8_CONFIRM = c8Evs({ type: "RUN_STARTED" }, { type: "CUSTOM", name: "card", value: { task_id: "task-1" } }, { type: "RUN_FINISHED" })
const c8ChatMock = (extra) => async (url, init = {}) => {
  const u = String(url)
  if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
  if (u.endsWith("/api/agui/chat")) {
    const msg = JSON.parse(init.body).messages[0]
    return new Response(msg.role === "tool" ? C8_CONFIRM : C8_QUOTE, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  return extra(u, init)
}

test("code8: audio 自有超时是 TimeoutError ⇒ 504 upstream_timeout，不是 502 英文原文", async () => {
  // 实证（本地挂死服务器）：AbortSignal.timeout 触发时 fetch 以 name="TimeoutError" 拒绝，
  // 不是 AbortError。旧 catch 只认 AbortError ⇒ 自有超时漏成 502 upstream_error，
  // 宿主按 502 重试可能已提交扣费的作歌请求。
  const throwTimeout = async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError") }
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: throwTimeout })
  assert.equal(res.status, 504, "自有超时必须 504，不是 502（宿主会重试 502）")
  const doc = await res.json()
  assert.equal(doc.error.code, E.CODES.upstreamTimeout)
  assert.match(doc.error.message, /超时/, "消息说人话，不抛英文原文")
})

test("code8: 用户取消仍 499，TimeoutError 分类不误伤（signal 已 aborted 优先）", async () => {
  const ac = new AbortController(); ac.abort()
  const throwAbort = async () => { throw new DOMException("aborted", "AbortError") }
  const r1 = await handleAudioSpeech({ ...C8_ARGS, signal: ac.signal, fetchImpl: throwAbort })
  assert.equal(r1.status, 499, "用户取消是 499")
  const throwTimeout = async () => { throw new DOMException("timed out", "TimeoutError") }
  const r2 = await handleAudioSpeech({ ...C8_ARGS, signal: ac.signal, fetchImpl: throwTimeout })
  assert.equal(r2.status, 499, "signal 已 aborted 时即抛 TimeoutError 也按取消归 499")
})

test("code8: CDN 非 2xx 早退必须取消响应体（兜底通道成功也不泄漏直连连接）", async () => {
  let cdnCancelled = false
  const cdn404Body = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode("not found")) },
    cancel() { cdnCancelled = true },
  })
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  const mock = c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) return json({ code: "0", data: { generation_task: { task_status: "COMPLETED", songs: [{ song_id: "s1", song_status: "COMPLETED", song_url: "https://cdn.example/s1.mp3" }] } } })
    if (u.includes("cdn.example")) return new Response(cdn404Body, { status: 404, headers: { "content-type": "text/plain" } })
    if (u.includes("songId=")) return new Response(mp3, { status: 200, headers: { "content-type": "audio/mpeg" } })
    throw new Error(`意外请求 ${u}`)
  })
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock })
  assert.equal(res.status, 200, "兜底通道应成功回 mp3")
  assert.equal(res.headers.get("content-type"), "audio/mpeg")
  assert.ok(cdnCancelled, "CDN 404 的未消费响应体必须取消，否则连接半开挂到 GC")
})

test("code8: audio RUN_ERROR safety_revoke ⇒ 400 audit_blocked（与 chat 同口径）；一般 RUN_ERROR 仍 502", async () => {
  // 上游事件用原始 SSE JSON 串（与 test.mjs 同风格）：上游码不是本插件词表 code，
  // 写成对象字面量会被 check.mjs 的「自造错误码」扫描误报。
  const sseOf = (evJson) => `data: {"type":"RUN_STARTED"}\n\ndata: ${evJson}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  const mk = (evJson) => async (url) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
    return new Response(sseOf(evJson), { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const r1 = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mk('{"type":"RUN_ERROR","code":"safety_revoke","message":"当前内容生成异常，请调整后重新发起"}') })
  assert.equal(r1.status, 400, "内容风控是 400，报 502 会让宿主对同一内容反复重试扣费作歌")
  assert.equal((await r1.json()).error.code, E.CODES.auditBlocked)
  const r2 = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mk('{"type":"RUN_ERROR","code":"internal","message":"内部错误"}') })
  assert.equal(r2.status, 502, "一般上游运行错误仍 502")
  assert.equal((await r2.json()).error.code, E.CODES.upstreamError)
})

test("code8: 轮询到 maxWait 仍未完成 ⇒ 409 不可重试（避免整条作歌链双扣）", async () => {
  const mock = c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) return json({ code: "0", data: { generation_task: { task_status: "GENERATING", songs: [] } } })
    throw new Error(`意外请求 ${u}`)
  })
  const res = await handleAudioSpeech({ ...C8_ARGS, maxWaitMs: 80, fetchImpl: mock })
  assert.equal(res.status, 409)
  const doc = await res.json()
  assert.equal(doc.error.code, E.CODES.upstreamError)
  assert.match(doc.error.message, /任务已创建/)
  assert.match(doc.error.message, /请勿重新生成/)
})

test("code8: 确认已提交但没拿到 task_id ⇒ 409 不可重试，不落 502 诱导重提", async () => {
  const noTask = c8Evs({ type: "RUN_STARTED" }, { type: "RUN_FINISHED" })
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
    if (u.endsWith("/api/agui/chat")) {
      const msg = JSON.parse(init.body).messages[0]
      return new Response(msg.role === "tool" ? noTask : C8_QUOTE, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    throw new Error(`意外请求 ${u}`)
  }
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock })
  assert.equal(res.status, 409)
  const doc = await res.json()
  assert.equal(doc.error.code, E.CODES.upstreamError)
  assert.match(doc.error.message, /task_id/)
  assert.match(doc.error.message, /请勿自动重试/)
})

test("code8: 任务完成但音频下载失败 ⇒ 409 不可重试，不诱导重新生成", async () => {
  const mock = c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) {
      return json({ code: "0", data: { generation_task: { task_status: "COMPLETED", songs: [{ song_id: "s1", song_status: "COMPLETED", song_url: "https://cdn.example/s1.mp3" }] } } })
    }
    if (u.includes("cdn.example") || u.includes("songId=")) return json({ code: "050001", message: "not found" }, 404)
    throw new Error(`意外请求 ${u}`)
  })
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock })
  assert.equal(res.status, 409)
  const doc = await res.json()
  assert.equal(doc.error.code, E.CODES.upstreamError)
  assert.match(doc.error.message, /请勿重新生成/)
})

test("code8: 提交轮非 SSE 500 ⇒ 409 不可重试（不再透传 500）", async () => {
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
    if (u.endsWith("/api/agui/chat")) {
      const msg = JSON.parse(init.body).messages[0]
      if (msg.role === "tool") return json({ code: "050001", message: "boom" }, 500)
      return new Response(C8_QUOTE, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    throw new Error(`意外请求 ${u}`)
  }
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock })
  assert.equal(res.status, 409)
  assert.match((await res.json()).error.message, /请勿自动重试|任务可能已创建/)
})

test("code8: 任务完成但音频响应为空 ⇒ 409 不可重试", async () => {
  const mock = c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) {
      return json({ code: "0", data: { generation_task: { task_status: "COMPLETED", songs: [{ song_id: "s1", song_status: "COMPLETED", song_url: "https://cdn.example/s1.mp3" }] } } })
    }
    if (u.includes("cdn.example")) return new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "audio/mpeg" } })
    throw new Error(`意外请求 ${u}`)
  })
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock })
  assert.equal(res.status, 409)
  assert.match((await res.json()).error.message, /音频响应为空|请勿自动重试/)
})

test("code8: 带 task_id 恢复作歌任务 ⇒ 跳过报价/提交，直接轮询并下载", async () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0, 1])
  let chats = 0
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th-resume" } })
    if (u.endsWith("/api/agui/chat")) { chats++; throw new Error("恢复模式不应调用 chat") }
    if (u.endsWith("/api/agui/generation-status")) {
      return json({ code: "0", data: { generation_task: { task_status: "COMPLETED", songs: [{ song_id: "s1", song_status: "COMPLETED", song_url: "https://cdn.example/s1.mp3" }] } } })
    }
    if (u.includes("cdn.example")) return new Response(mp3, { status: 200, headers: { "content-type": "audio/mpeg" } })
    throw new Error(`意外请求 ${u}`)
  }
  const res = await handleAudioSpeech({
    token: "t", accountId: "1",
    body: { model: "mureka_9.5", input: "", task_id: "task-resume-1" },
    fetchImpl: mock, pollIntervalMs: 1, maxWaitMs: 200,
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("content-type"), "audio/mpeg")
  assert.equal(chats, 0)
  assert.equal(lastSongTask("1")?.taskId, "task-resume-1")
  const latest = await handleAudioSpeech({
    token: "t", accountId: "1",
    body: { model: "mureka_9.5", task_id: "latest" },
    fetchImpl: mock, pollIntervalMs: 1, maxWaitMs: 200,
  })
  assert.equal(latest.status, 200, "task_id=latest 应恢复最近任务")
  const status = await songTaskStatus({ token: "t", accountId: "1", taskId: "task-resume-1", fetchImpl: mock })
  assert.equal(status.outcome.kind, "ready")
})

test("code8: 轮询期间用户取消 ⇒ 499 且不再继续轮询（cancel 传播回归锁）", async () => {
  const ac = new AbortController()
  let polls = 0
  const mock = c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) {
      polls++
      if (polls === 2) ac.abort()
      return json({ code: "0", data: { generation_task: { task_status: "GENERATING", songs: [] } } })
    }
    throw new Error(`意外请求 ${u}`)
  })
  const res = await handleAudioSpeech({ ...C8_ARGS, signal: ac.signal, fetchImpl: mock })
  assert.equal(res.status, 499, "用户取消是 499，不是 504/502")
  const seen = polls
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(polls, seen, "取消后不得继续轮询（delay 必须被 abort 打断）")
})

test("code8: 纠偏重试在途时经 auth.import 重登 ⇒ 代际递增，旧 token 的 thread 不得写回", async () => {
  const { threadCache } = _internal
  threadCache.clear()
  const tools = [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: { file_path: { type: "string" } } } } }]
  const sseText = (text) => `data: {"type":"RUN_STARTED"}\n\ndata: {"type":"TEXT_MESSAGE_CONTENT","delta":${JSON.stringify(text)}}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  let releaseChat2, chatCalls = 0, created = 0
  const epochMap = globalThis.__mbAuthEpoch
  const mock = async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) { created++; return json({ ok: true, session: { id: `t${created}` } }) }
    if (u.includes("/agui/chat")) {
      chatCalls++
      if (chatCalls === 1) return new Response(sseText("我是 MusicBuddy，我没有本机文件读取能力。"), { status: 200, headers: { "content-type": "text/event-stream" } })
      await new Promise((r) => { releaseChat2 = r })
      return new Response(sseText('{"tool":"read","args":{"file_path":"D:/tmp/x.md"}}'), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.includes("/user/info")) return json({ code: "0", data: { singerInfo: { id: 9 }, accountId: 9 } })
    return json({ code: "0", data: { availablePoints: 1 } })
  }
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(mock, async () => {
    const p = await MusicBuddyPlugin({})
    const ld = await p.auth.loader(async () => ({ access: "token:OLDTOK123", metadata: { token: "OLDTOK123", accountId: "9" } }))
    const epochBefore = epochMap.get("9") ?? 0
    const chatP = ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": "c8-import-epoch" },
      body: JSON.stringify({ model: "m", stream: false, tools, messages: [{ role: "user", content: "帮我看看 D:/tmp/x.md 里的歌词" }] }),
    })
    await new Promise((r) => setTimeout(r, 40))
    assert.ok(releaseChat2, "纠偏重试应已在途")
    const out = await p.auth.import("NEWTOK456\t9")
    assert.equal(out[0].type, "success")
    assert.ok((epochMap.get("9") ?? 0) > epochBefore, "import 重登必须递增代际（与 persist/refresh 同口径）")
    assert.ok(!threadCache.has("9\u0000c8-import-epoch"), "import 重登必须清 thread")
    releaseChat2()
    const doc = await (await chatP).json()
    assert.ok(doc.choices?.[0]?.message?.tool_calls?.length, "纠偏后应产出 tool_calls")
    assert.ok(!threadCache.has("9\u0000c8-import-epoch"), "重试的 threadSet 不得把旧 token 建的 thread 写回")
  })))
  threadCache.clear()
})

// 第十一轮：全部直接调用真实源码，计时器仅压缩 45 秒看门狗。
const c11Frame = (ev) => new TextEncoder().encode(`data: ${JSON.stringify(ev)}\n\n`)
async function c11FastIdle(fn) {
  const original = globalThis.setTimeout
  globalThis.setTimeout = (f, ms, ...args) => original(
    f,
    ms === C.SSE_BODY_IDLE_MS || ms === C.SSE_TERMINAL_DRAIN_MS ? 50 : ms,
    ...args,
  )
  try { return await fn() } finally { globalThis.setTimeout = original }
}

test("code11: FIN 后 stall 成功收口，pending 仅显示且不记真实扣费", async () => {
  const before = billingSnapshot()
  let canceled = 0
  const upstream = new Response(new ReadableStream({
    start(c) {
      c.enqueue(c11Frame({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 300, status: "pending" } }))
      c.enqueue(c11Frame({ type: "RUN_FINISHED" }))
    }, cancel() { canceled++ },
  }))
  const out = await c11FastIdle(() => translateAguiStream(upstream, { model: "m" }).text())
  assert.match(out, /"billing_status":"pending"/)
  assert.match(out, /data: \[DONE\]/)
  assert.doesNotMatch(out, /"error":/)
  assert.equal(canceled, 1)
  assert.equal(billingSnapshot().total - before.total, 0, "冻结估价不是实际扣费")
})

test("code11: pending-only 流尽双路径不入账，空正文错误帧仍保留估价", async () => {
  for (const translate of [translateAguiStream, translateAguiJson]) {
    const before = billingSnapshot()
    const upstream = new Response(new ReadableStream({ start(c) {
      c.enqueue(c11Frame({ type: "TEXT_MESSAGE_CONTENT", delta: "ok" }))
      c.enqueue(c11Frame({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 300, status: "pending" } }))
      c.enqueue(c11Frame({ type: "RUN_FINISHED" })); c.close()
    } }))
    const out = await (await translate(upstream, { model: "m" })).text()
    assert.match(out, /"billing_status":"pending"/)
    assert.match(out, /"charged_points":300/)
    assert.equal(billingSnapshot().total - before.total, 0)
    assert.equal(billingSnapshot().runs - before.runs, 0)
  }
})

test("code11: FIN 后持续 CUSTOM context 帧也有非续期 drain 上限", async () => {
  let canceled = 0, interval
  const upstream = new Response(new ReadableStream({
    start(c) {
      c.enqueue(c11Frame({ type: "TEXT_MESSAGE_CONTENT", delta: "ok" }))
      c.enqueue(c11Frame({ type: "RUN_FINISHED" }))
      interval = setInterval(() => c.enqueue(c11Frame({ type: "CUSTOM", name: "context_usage_updated", value: { usedInputTokens: 10 } })), 30)
    }, cancel() { clearInterval(interval); canceled++ },
  }))
  let watchdog
  const out = await c11FastIdle(() => Promise.race([
    translateAguiStream(upstream, { model: "m" }).text(),
    new Promise((_, reject) => { watchdog = setTimeout(() => { clearInterval(interval); reject(new Error("持续 CUSTOM 超过 drain 上限")) }, 250) }),
  ])).finally(() => clearTimeout(watchdog))
  assert.match(out, /data: \[DONE\]/)
  assert.equal(canceled, 1)
})

test("code11: FIN 后 AbortError 按已成功 run 收口，settled 只记一次", async () => {
  const before = billingSnapshot()
  const upstream = new Response(new ReadableStream({
    start(c) {
      c.enqueue(c11Frame({ type: "TEXT_MESSAGE_CONTENT", delta: "ok" }))
      c.enqueue(c11Frame({ type: "RUN_FINISHED" }))
      c.enqueue(c11Frame({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 7, status: "settled" } }))
      setTimeout(() => c.error(new DOMException("user stopped", "AbortError")), 10)
    },
  }))
  const out = await translateAguiStream(upstream, { model: "m" }).text()
  assert.match(out, /data: \[DONE\]/)
  assert.doesNotMatch(out, /"error":/)
  assert.equal(billingSnapshot().total - before.total, 7)
  assert.equal(billingSnapshot().runs - before.runs, 1)
})

test("code11: FIN 后 RUN_ERROR 和正文不翻转已成功终态，晚到 settled 保留", async () => {
  const events = [
    { type: "TEXT_MESSAGE_CONTENT", delta: "ok" }, { type: "RUN_FINISHED" },
    { type: "RUN_ERROR", code: "rate_limited", message: "late" },
    { type: "TEXT_MESSAGE_CONTENT", delta: "bad-late" },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 3, status: "settled" } },
  ]
  const out = await translateAguiStream(new Response(new ReadableStream({ start(c) { for (const e of events) c.enqueue(c11Frame(e)); c.close() } })), { model: "m" }).text()
  assert.match(out, /"charged_points":3/)
  assert.doesNotMatch(out, /bad-late|"error":/)
  assert.match(out, /data: \[DONE\]/)
})

test("code11: verifyToken 错误信封带 data 也应校验失败", async () => {
  for (const status of [200, 403, 500]) {
    let calls = 0
    const r = await verifyToken("mock-token", "42", async () => ++calls === 1
      ? json({ code: "0", data: { accountId: 42 } })
      : json({ code: "090013", message: "probe rejected", data: { availablePoints: 0 } }, status))
    assert.equal(r.ok, false, `status ${status} 的失败信封不得被 data 绕过`)
  }
})

test("code11: verifyToken 空输入与畸形响应均返回失败而不崩", async () => {
  let calls = 0
  assert.equal((await verifyToken("", "", async () => { calls++; throw new Error("unexpected") })).ok, false)
  assert.equal(calls, 0)
  for (const body of ["", "not-json", "null", "[]", "{}", '{"ok":true}']) {
    const r = await verifyToken("mock-token", "", async () => new Response(body))
    assert.equal(r.ok, false, body)
  }
})

test("code11: 全目录双路径模态及上下文契约一致", () => {
  for (const m of Object.values(C.staticModels())) {
    const audio = C.isAudioModel(m.id)
    assert.equal(m.limit.context, 1048576)
    assert.equal(m.tool_call, !audio)
    assert.equal(m.capabilities.toolcall, !audio)
    for (const direction of ["input", "output"]) {
      assert.deepEqual(Object.keys(m.capabilities[direction]).sort(), ["audio", "image", "pdf", "text", "video"])
      for (const [key, value] of Object.entries(m.capabilities[direction])) {
        assert.equal(typeof value, "boolean")
        assert.equal(m.modalities[direction].includes(key), value)
      }
    }
  }
})

test("code11: parseMb 畸形、非JSON、空值、expired 与账号边界矩阵", async () => {
  for (const body of ["", "not-json", "null", "[]", "42", '"text"', "{}", '{"code":{}}']) {
    const p = await parseMb(new Response(body))
    assert.equal(p.ok, false); assert.equal(p.expired, false)
  }
  for (const code of E.EXPIRED_CODES) {
    const p = await parseMb(json({ code, message: "未登录" }))
    assert.equal(p.expired, true)
  }
  for (const message of ["X-Account-Id 必须为正整数", "账号 ID 错误", "account id required"]) {
    const p = await parseMb(json({ message }, 401))
    assert.equal(p.missingAccount, true); assert.equal(p.expired, false)
  }
  for (const message of ["account identity invalid", "subaccount id expired", "account zid expired"]) {
    const p = await parseMb(json({ message }, 401))
    assert.equal(p.missingAccount, false, message); assert.equal(p.expired, true)
  }
})

// 本地原生 WS 服务器：真实 WebSocket 握手、掩码/分帧，VM 执行真实 Runtime.evaluate 表达式。
function c11WsServer(storage, { error = false } = {}) {
  const sockets = new Set(), methods = []
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify([{ type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/mock` }]))
  })
  server.on("upgrade", (req, socket) => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket))
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let pending = Buffer.alloc(0)
    socket.on("data", (bytes) => {
      pending = Buffer.concat([pending, bytes])
      while (pending.length >= 2) {
        const opcode = pending[0] & 15, masked = pending[1] & 128
        let len = pending[1] & 127, off = 2
        if (len === 126) { if (pending.length < 4) return; len = pending.readUInt16BE(2); off = 4 }
        if (len === 127) { if (pending.length < 10) return; len = Number(pending.readBigUInt64BE(2)); off = 10 }
        const maskOff = off; if (masked) off += 4
        if (pending.length < off + len) return
        const payload = Buffer.from(pending.subarray(off, off + len))
        if (masked) for (let i = 0; i < len; i++) payload[i] ^= pending[maskOff + i % 4]
        pending = pending.subarray(off + len)
        if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return }
        if (opcode !== 1) continue
        const msg = JSON.parse(payload.toString()); methods.push(msg.method)
        let response
        if (error) response = { id: msg.id, error: { message: "mock CDP rejection" } }
        else {
          let value = true
          if (msg.params.expression.includes("localStorage")) value = runInNewContext(msg.params.expression, {
            localStorage: { getItem: (key) => storage[key] ?? null }, location: { href: C.ORIGIN + "/app" },
          })
          response = { id: msg.id, result: { result: { value } } }
        }
        const out = Buffer.from(JSON.stringify(response)), head = Buffer.alloc(out.length < 126 ? 2 : 4)
        head[0] = 0x81
        if (out.length < 126) head[1] = out.length
        else { head[1] = 126; head.writeUInt16BE(out.length, 2) }
        socket.write(Buffer.concat([head, out]))
      }
    })
  })
  return { server, methods, sockets, close: async () => { for (const socket of sockets) socket.destroy(); await new Promise((r) => server.close(r)) } }
}

test("code11: 真实本地 WS cdpOpen→cdpSend→cdpToken 多账号 key 忠实矩阵", async () => {
  const matrices = [
    [{ musicBuddyHeaderToken: "tok-A", "musicBuddyHeaderToken:account": '{"accountId":42,"token":"tok-A"}' }, "tok-A", "42"],
    [{ "tme-header-token": "tok-B", "musicBuddyHeaderToken:account": '{"accountId":43,"token":"tok-B"}' }, "tok-B", "43"],
    [{ musicBuddyHeaderToken: "tok-A", "tme-header-token": "tok-B", "musicBuddyHeaderToken:account": '{"accountId":43,"token":"tok-B"}' }, "tok-A", ""],
    [{ musicBuddyHeaderToken: "tok-A", "musicBuddyHeaderToken:account": "not-json" }, "tok-A", ""],
    [{ musicBuddyHeaderToken: "tok-A", "musicBuddyHeaderToken:account": '{"accountId":-1}' }, "tok-A", ""],
    // 0.2.37：字符串形态 accountId（现网 localStorage 可能存字符串）也要认
    [{ musicBuddyHeaderToken: "tok-S", "musicBuddyHeaderToken:account": '{"accountId":"5491001","token":"tok-S"}' }, "tok-S", "5491001"],
    [{}, "", ""],
  ]
  for (const [storage, token, accountId] of matrices) {
    const mock = c11WsServer(storage)
    await new Promise((r) => mock.server.listen(0, "127.0.0.1", r))
    try {
      const result = await cdpToken(`ws://127.0.0.1:${mock.server.address().port}/devtools/page/mock`)
      assert.deepEqual(result, { token, accountId, href: C.ORIGIN + "/app" })
      assert.deepEqual(mock.methods, ["Runtime.evaluate"])
    } finally { await mock.close() }
  }
})

test("code11: 本地 WS CDP 错误信封快速失败并释放连接", async () => {
  const mock = c11WsServer({}, { error: true })
  await new Promise((r) => mock.server.listen(0, "127.0.0.1", r))
  try {
    await assert.rejects(() => cdpToken(`ws://127.0.0.1:${mock.server.address().port}/devtools/page/mock`), /mock CDP rejection/)
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(mock.sockets.size, 0, "失败也发送 close 并释放本地 WS")
  } finally { await mock.close() }
})

test("code11: browserTokenLogin 全链路本地 HTTP+WS 捕获及 cleanup", async () => {
  const mock = c11WsServer({ musicBuddyHeaderToken: "tok-A", "musicBuddyHeaderToken:account": '{"accountId":42,"token":"tok-A"}' })
  const oldSpawn = childProcess.spawn, oldExec = childProcess.execFileSync
  let profile, killed = false
  childProcess.spawn = (_path, args, options) => {
    profile = args.find((x) => x.startsWith("--user-data-dir=")).split("=").slice(1).join("=")
    const port = Number(args.find((x) => x.startsWith("--remote-debugging-port=")).split("=")[1])
    assert.equal(options.env.NO_PROXY, "*")
    mock.server.listen(port, "127.0.0.1")
    const child = new EventEmitter(); child.pid = 123456789; child.kill = () => { killed = true }; return child
  }
  childProcess.execFileSync = () => { killed = true }
  syncBuiltinESMExports()
  try {
    const out = await browserTokenLogin({ url: C.ORIGIN, timeoutMs: 3000, browser: { path: "mock-browser" }, onCapture: async (r) => {
      assert.deepEqual(r, { token: "tok-A", accountId: "42", href: C.ORIGIN + "/app" })
      return { done: true, result: "captured" }
    } })
    assert.deepEqual(out, { result: "captured" })
    assert.equal(killed, true); assert.equal(existsSync(profile), false)
    assert.equal(mock.methods.length, 4, "三个 banner + 一个 token evaluate")
  } finally {
    childProcess.spawn = oldSpawn; childProcess.execFileSync = oldExec; syncBuiltinESMExports(); await mock.close()
  }
})

// ─── 第十二轮代码猎查（code12）：计费 updatedAt 归一 / threadCache pending 淘汰 / 轮询 429 日期退避 ───

test("code12: chargedPointsOf updatedAt 非有限归一 0，数值/数字串/缺省行为不变", () => {
  const mk = (updatedAt) => ({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 6, status: "settled", updatedAt } })
  // 非数值（ISO 串/乱串/对象）→ 0，不再产 NaN（NaN >= x 恒 false 会冻结 preferBilling 同态比较）
  for (const bad of ["2026-12-11T06:00:00Z", "bad", {}, []]) {
    assert.equal(chargedPointsOf(mk(bad)).updatedAt, 0, JSON.stringify(bad))
  }
  assert.equal(chargedPointsOf(mk(true)).updatedAt, 1, "Number(true)=1 有限，当最旧时间戳，无害")
  assert.equal(chargedPointsOf(mk(123)).updatedAt, 123)
  assert.equal(chargedPointsOf(mk("123")).updatedAt, 123)
  assert.equal(chargedPointsOf(mk(undefined)).updatedAt, 0)
  assert.equal(chargedPointsOf(mk(null)).updatedAt, 0)
  // points 侧守卫不变
  assert.equal(chargedPointsOf({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: -1 } }), null)
})

test("code12: 首帧 updatedAt 非数值不冻结同态比较，settled 真值取新帧入账（流式/非流式双路径）", async () => {
  const c12Bill = (points, status, updatedAt) => ({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: points, status, updatedAt } })
  const events = [
    { type: "TEXT_MESSAGE_CONTENT", delta: "ok" },
    c12Bill(6, "settled", "2026-12-11T06:00:00Z"),   // 首帧 updatedAt 非数值（修前 NaN 冻结）
    c12Bill(3, "settled", 1765432100000),            // 更新的 settled 真值必须覆盖
    { type: "RUN_FINISHED" },
  ]
  const sseBody = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
  for (const translate of [translateAguiJson, translateAguiStream]) {
    const before = billingSnapshot()
    const out = await (await translate(new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }), { model: "m", sessionID: "c12-billing" })).text()
    assert.match(out, /"charged_points":3/)
    assert.match(out, /"billing_status":"settled"/)
    assert.equal(billingSnapshot().total - before.total, 3, "账本按最新 settled 真值记 3，不是被冻结的 6")
    assert.equal(billingSnapshot().runs - before.runs, 1)
  }
})

test("code12: pending 条目被 LRU 淘汰 ⇒ 写回守卫放弃缓存，请求仍成功且下一轮重建会话", async () => {
  const { threadCache, threadSet, THREAD_MOST } = _internal
  threadCache.clear()
  let release, creates = 0
  const gate = new Promise((r) => { release = r })
  const chatSse = () => new Response(
    `data: {"type":"TEXT_MESSAGE_CONTENT","delta":"好"}\n\ndata: {"type":"RUN_FINISHED"}\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
  const mock = async (url) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) {
      creates++
      if (creates === 1) await gate
      return json({ ok: true, session: { id: `th-${creates}` } })
    }
    if (u.endsWith("/api/agui/chat")) return chatSse()
    throw new Error(`意外 ${u}`)
  }
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(mock, async () => {
    const p = await MusicBuddyPlugin({})
    const ld = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "9" } }))
    const chat = (sid) => ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-musicbuddy-session-id": sid },
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "聊聊今天的天气怎么样" }] }),
    })
    const p1 = chat("c12-evict")
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(threadCache.get("9\u0000c12-evict")?.pending, "在途 pending 已登记")
    for (let i = 0; i < THREAD_MOST; i++) threadSet(`c12-fill${i}`, `tf${i}`)  // 把队头 pending 挤出去
    assert.ok(!threadCache.has("9\u0000c12-evict"), "pending 已被 LRU 淘汰")
    release()
    assert.equal((await p1).status, 200, "淘汰不影响本请求成功")
    assert.ok(!threadCache.has("9\u0000c12-evict"), "被淘汰的 pending resolve 后不得写回")
    assert.equal((await chat("c12-evict")).status, 200)
    assert.equal(creates, 2, "下一轮重建会话")
    assert.equal(threadCache.get("9\u0000c12-evict")?.id, "th-2")
  })))
  threadCache.clear()
})

test("code12: threadGet 对未过期 pending 返回 falsy 且不误删；过期 pending 删除", () => {
  const { threadCache, threadGet } = _internal
  threadCache.clear()
  const pending = Promise.resolve("t")
  threadCache.set("9\u0000c12-p", { pending, at: Date.now() })
  assert.ok(!threadGet("9\u0000c12-p"), "pending 无 id，必须落 falsy 让 threadFor 走 inflight 分支")
  assert.ok(threadCache.get("9\u0000c12-p")?.pending === pending, "未过期 pending 不得被 threadGet 删掉")
  threadCache.get("9\u0000c12-p").at = Date.now() - (30 * 60_000 + 1)
  assert.equal(threadGet("9\u0000c12-p"), "")
  assert.ok(!threadCache.has("9\u0000c12-p"))
  threadCache.clear()
})

test("code12: 作歌轮询 429 的 HTTP-date Retry-After 回退 60，数字透传封顶 60（409 不可重试）", async () => {
  const ra429 = (ra) => new Response(JSON.stringify({ code: "042900" }), { status: 429, headers: { "content-type": "application/json", ...(ra ? { "retry-after": ra } : {}) } })
  const dateRa = new Date(Date.now() + 5000).toUTCString()
  const r1 = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: c8ChatMock(async () => ra429(dateRa)) })
  assert.equal(r1.status, 409)
  assert.match((await r1.json()).error.message, /Retry-After 60s/, "Number(HTTP-date)=NaN ⇒ 回退 60，不是 NaN/0")
  const r2 = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: c8ChatMock(async () => ra429("12")) })
  assert.equal(r2.status, 409)
  assert.match((await r2.json()).error.message, /Retry-After 12s/)
  const r3 = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: c8ChatMock(async () => ra429("120")) })
  assert.equal(r3.status, 409)
  assert.match((await r3.json()).error.message, /Retry-After 60s/, "封顶 60")
})

// ─── 第十三轮代码猎查（code13）：daily 畸形 item / chat 429 必带 Retry-After /
//     目录畸形 id / insights null 解析 / 单飞与词表回归锁 ─────────────────────
const bjDay13 = (off = 0) => new Date(Date.now() + 8 * 3600_000 + off).toISOString().slice(0, 10)
const dItem13 = (delta, day = bjDay13(), kind = "DEDUCTION") =>
  ({ title: "t", pointDelta: delta, balanceAfter: 1, occurredTime: `${day} 12:00:00`, entryType: kind })
const dPage13 = (items) => json({ code: "0", data: { items } })
const dRun13 = async (pages) => {
  let calls = 0
  const r = await todayConsumption("tok", "42", {
    fetchImpl: async (u) => {
      calls++
      const p = Number(new URL(u).searchParams.get("page"))
      const pg = pages[p - 1]
      return typeof pg === "function" ? pg() : (pg ?? dPage13([]))
    },
  })
  return { r, calls }
}

test("code13: daily null/非对象空洞跳过不当日界（合计完整且 truncated=false）", async () => {
  const { r } = await dRun13([dPage13([dItem13(-2), null, "x", 42, dItem13(-3), dItem13(-4)])])
  assert.equal(r.spent, 9, "空洞后的今日扣分必须继续数")
  assert.equal(r.count, 3)
  assert.equal(r.truncated, false)
})

test("code13: daily 畸形分值（非数值/null/缺失）跳过，NaN 不得污染合计", async () => {
  const { r } = await dRun13([dPage13([
    dItem13(-2), dItem13("abc"), dItem13(null),
    { occurredTime: `${bjDay13()} 12:00:00`, entryType: "DEDUCTION" },
    dItem13(-3),
  ])])
  assert.equal(r.spent, 5, "NaN 会把整页合计染成 NaN")
  assert.equal(r.count, 2, "畸形分值不计条数")
  const w = DU.dailyUsageWindow({ spent: r.spent, balance: 100, truncated: r.truncated })
  assert.equal(w.used, 4.76, "窗口不得静默显示 0 消耗；0.2.44 起恢复 magpie 的百分比口径")
})

test("code13: daily 畸形页（items 非数组）首页读不到返 null，后续页保留已数且标不完整", async () => {
  const bad = json({ code: "0", data: { items: "x" } })
  assert.equal((await dRun13([bad])).r, null, "首页畸形信封=读不到，不编造今日 0")
  const { r } = await dRun13([dPage13(Array.from({ length: 100 }, () => dItem13(-1))), bad])
  assert.equal(r.spent, 100)
  // 0.2.37：翻页中断是 partial（读不全、数字偏小），不是 truncated（超过 500 条）
  assert.equal(r.truncated, false, "畸形末页不是「超过 500 条」")
  assert.equal(r.partial, true, "畸形末页不得谎报完整")
})

test("code13: daily 分页边界回归（空/单页/多页末页不满/5页封顶/跨日即停）", async () => {
  assert.deepEqual((await dRun13([dPage13([])])).r, { spent: 0, count: 0, pages: 0, truncated: false, partial: false })
  assert.deepEqual((await dRun13([dPage13([dItem13(-2), dItem13(-3)])])).r, { spent: 5, count: 2, pages: 1, truncated: false, partial: false })
  const full = Array.from({ length: 100 }, () => dItem13(-1))
  const multi = await dRun13([dPage13(full), dPage13(full), dPage13([dItem13(-7)])])
  assert.deepEqual(multi.r, { spent: 207, count: 201, pages: 3, truncated: false, partial: false })
  assert.equal(multi.calls, 3, "末页不满即停，不再翻")
  const cap = await dRun13([dPage13(full), dPage13(full), dPage13(full), dPage13(full), dPage13(full), dPage13(full)])
  assert.equal(cap.calls, 5, "翻页死循环防护：maxPages 封顶")
  assert.equal(cap.r.truncated, true)
  assert.equal(cap.r.partial, false, "翻满页数是真·可能超 500 条，不是中断")
  const cross = await dRun13([dPage13([dItem13(-2), dItem13(-9, bjDay13(-86400_000))])])
  assert.deepEqual(cross.r, { spent: 2, count: 1, pages: 1, truncated: false, partial: false })
})

const chat429ra = (ra) => withWaf(() => withInjectedFetch(async (u) => {
  const url = String(u)
  if (url.includes("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th13" } })
  if (url.includes("/api/agui/chat")) return new Response(JSON.stringify({ code: "042900", message: "rate limited" }), { status: 429, headers: { "content-type": "application/json", ...(ra === undefined ? {} : { "retry-after": ra }) } })
  return json({ code: "0", data: {} })
}, async () => {
  const p = await MusicBuddyPlugin({})
  const ld = await p.auth.loader(async () => ({ access: "token:tok13", metadata: { token: "tok13", accountId: "9" } }))
  return ld.fetch("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", stream: false, messages: U("你好呀今天天气如何") }) })
}))

test("code13: chat 429 必带 Retry-After（数字透传封顶 60；HTTP-date/缺失/非法回退 60，与作歌同口径）", async () => {
  assert.equal((await chat429ra("12")).headers.get("retry-after"), "12")
  assert.equal((await chat429ra("120")).headers.get("retry-after"), "60")
  const rd = await chat429ra(new Date(Date.now() + 5000).toUTCString())
  const v = Number(rd.headers.get("retry-after"))
  assert.ok(Number.isFinite(v) && v >= 1 && v <= 60, `HTTP-date 必须换算退避秒，实际 ${rd.headers.get("retry-after")}`)
  for (const ra of [undefined, "0", "-3", "abc"]) {
    const r = await chat429ra(ra)
    assert.equal(r.status, 429)
    assert.equal(r.headers.get("retry-after"), "60", `ra=${ra} 缺失/非法必须回退 60，不得丢头让宿主指数重试`)
  }
})

test("code13: 目录畸形 id（Object.prototype 同名）整条跳过，不崩整份目录", async () => {
  const models = await loadModels("tok", "acc", async () => json({ ok: true, models: [
    { id: "__proto__", category: "text", label: "畸形" },
    { id: "constructor", category: "text", label: "畸形" },
    { id: "toString", category: "lyrics", label: "畸形" },
    { id: "glm-5.3", category: "text", label: "GLM-5.3", costMultiplier: 0.6 },
  ] }))
  assert.ok(models["glm-5.3"], "其余模型必须存活")
  assert.equal(Object.keys(models).length, 1)
})

test("code13: 目录 15 条→10 唯一 id、双类目合并、非数组 metrics 与未知类目回归", async () => {
  const dup = (id, cat) => ({ id, label: id, category: cat, costMultiplier: 0.1, metrics: [{ label: "推理", value: "中" }] })
  const models = await loadModels("tok", "acc", async () => json({ ok: true, models: [
    dup("ds-v4.1-flash-official", "text"), dup("ds-v4.1-flash-official", "lyrics"),
    dup("glm-5.3", "text"), dup("glm-5.3", "text"),
    dup("tokenhub-glm-5.3-flash-conversation", "text"), dup("tokenhub-kimi-k3.1-pro", "text"), dup("kimi-k2.8-preview", "text"),
    dup("versea", "lyrics"), dup("wenqu", "lyrics"), dup("versea", "text"), dup("wenqu", "text"),
    { id: "tme-standard", category: "music" }, { id: "mureka_9.5", category: "music" }, { id: "mureka_8", category: "music" }, { id: "tme-standard", category: "music" },
    { id: "unknown-cat", category: "video" }, { id: "metrics-obj", category: "text", metrics: { contextWindow: 9 } },
  ] }))
  assert.equal(Object.keys(models).length, 11, "10 唯一 id + metrics-obj")
  assert.equal(models["ds-v4.1-flash-official"].category, "text/lyrics")
  assert.equal(models["ds-v4.1-flash-official"].tag, "文本/歌词")
  assert.equal(models["glm-5.3"].category, "text", "同类目重复不叠加")
  assert.equal(models["metrics-obj"].limit.context, C.CONTEXT_WINDOW, "非数组 metrics 不崩、窗口落常量")
  assert.equal(models["unknown-cat"], undefined, "未知类目不进 chat 目录")
  assert.equal(models["tme-standard"].capabilities.output.text, false)
})

test("code13: insights num(null) 不得变 0（invitedCount=null 隐藏窗口；热点 null 不报 0）", async () => {
  const ctx = { token: "t", accountId: "42" }
  const prog = await INS.referralProgress(ctx, async () => json({ code: "0", data: { invitedCount: null, campaign: { inviteLimit: 5 } } }))
  assert.equal(prog, null, "null=上游没给值，隐藏窗口而不是编造 0")
  const zero = await INS.referralProgress(ctx, async () => json({ code: "0", data: { invitedCount: 0, campaign: { inviteLimit: 5 } } }))
  assert.equal(zero.invited, 0, "真 0 仍要显示")
  const lines = await INS.hotspotTopics(ctx, async (u) => {
    const url = String(u)
    if (url.includes("available-count")) return json({ code: "0", data: { availableCount: null } })
    if (url.includes("hotspot-events")) return json({ code: "0", data: { events: [{ title: "热点" }] } })
    return json({ code: "0", data: {} })
  })
  assert.ok(!lines.includes("可用热点 0"), `null 不得编造 0：${lines}`)
})

test("code13: claim 并发双领如实转述服务端裁决、重复领幂等措辞、失败信封带 code", async () => {
  let codeClaimed = false, msClaimed = false, posts = 0
  const server = async (u) => {
    const url = String(u)
    if (url.endsWith("/api/referral/code/claim")) { posts++; if (codeClaimed) return json({ code: "0", data: {} }); codeClaimed = true; return json({ code: "0", data: { inviteCode: "MB-13" } }) }
    if (url.endsWith("/api/referral/milestone/claim")) { posts++; if (msClaimed) return json({ code: "0", data: { rewardStage: "NONE" } }); msClaimed = true; return json({ code: "0", data: { rewardStage: "MILESTONE", pointsAmount: 500 } }) }
    return json({ code: "0", data: {} })
  }
  const ctx = { token: "t", accountId: "42" }
  const [a, b] = await Promise.all([INS.claimReferralRewards(ctx, server), INS.claimReferralRewards(ctx, server)])
  assert.equal(posts, 4, "插件无本地锁/无本地账本，发放由服务端幂等裁决")
  assert.ok(a.includes("MB-13") || b.includes("MB-13"))
  assert.ok(a.includes("已领过") || b.includes("已领过"))
  const again = await INS.claimReferralRewards(ctx, server)
  assert.match(again, /已领过或活动未开放/)
  assert.match(again, /暂不可兑换/)
  const fail = await INS.claimReferralRewards(ctx, async () => json({ code: "050001", message: "closed" }))
  assert.match(fail, /领码失败（code 050001）/)
  assert.match(fail, /\u91cc\u7a0b\u7891\u5151\u6362\u5931\u8d25\uff08code 050001\uff09/)
})

test("code13: usage 并发单飞 + asked 加入在途 + TTL 过期与在途交错后来者加入（零重复上游）", async () => {
  const usageCache = globalThis.__mbUsageCache
  const dailyCache = globalThis.__mbDailyCache
  usageCache.clear(); dailyCache.clear()
  let release, points = 0
  const gate = new Promise((r) => { release = r })
  await withWaf(() => withInjectedFetch(async (u) => {
    const url = String(u)
    if (url.includes("/api/points/current")) { points++; await gate; return json({ code: "0", data: { availablePoints: 7 } }) }
    if (url.includes("/user/info")) return json({ code: "0", data: { vipName: "免费版" } })
    if (url.includes("/api/points/consumptions")) return json({ code: "0", data: { items: [] } })
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const auth = async () => ({ access: "token:tok13", metadata: { token: "tok13", accountId: "9" } })
    const a = p.auth.usage(auth)
    await new Promise((r) => setTimeout(r, 10))
    const b = p.auth.usage(auth, "musicbuddy", { asked: true })
    const realNow = Date.now.bind(Date)
    Date.now = () => realNow() + 60_000   // 在途期间 TTL 过期
    try {
      const c = p.auth.usage(auth)
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(points, 1, "过期后来者仍加入在途，不双打")
      release()
      const [ra, rb, rc] = await Promise.all([a, b, c])
      // 0.2.45（AC8）：forCaller 按调用方能力位克隆结果，同一在途/缓存的多个调用方
      // 拿到内容相同的不同对象 —— 单飞语义改钉深相等 + 上游计数（points===1 已钉）。
      assert.deepStrictEqual(ra, rb)
      assert.deepStrictEqual(ra, rc)
      assert.equal(ra.balance, "7 积分")
    } finally { Date.now = realNow }
  }))
  usageCache.clear(); dailyCache.clear()
})

test("code13: usage 成功 30s / 失败 5s TTL 边界与 asked 失败快速重试", async () => {
  const usageCache = globalThis.__mbUsageCache
  const dailyCache = globalThis.__mbDailyCache
  usageCache.clear(); dailyCache.clear()
  let fail = true, points = 0
  const realNow = Date.now.bind(Date)
  let off = 0
  Date.now = () => realNow() + off
  try {
    await withWaf(() => withInjectedFetch(async (u) => {
      const url = String(u)
      if (url.includes("/api/points/current")) { points++; if (fail) throw new Error("boom"); return json({ code: "0", data: { availablePoints: 7 } }) }
      if (url.includes("/user/info")) return json({ code: "0", data: { vipName: "免费版" } })
      if (url.includes("/api/points/consumptions")) return json({ code: "0", data: { items: [] } })
      return json({ code: "0", data: {} })
    }, async () => {
      const p = await MusicBuddyPlugin({})
      const auth = async () => ({ access: "token:tok13", metadata: { token: "tok13", accountId: "9" } })
      const f1 = await p.auth.usage(auth)
      assert.match(String(f1.error), /额度读取失败/)
      off = 4000
      const f2 = await p.auth.usage(auth)
      assert.ok(f2.error && points === 1, "4s 内吃失败缓存")
      fail = false
      const asked = await p.auth.usage(auth, "musicbuddy", { asked: true })
      assert.equal(asked.balance, "7 积分", "asked 失败快速重试不等 5s")
      off = 4000 + 29_000
      await p.auth.usage(auth)
      const n = points
      off = 4000 + 31_000
      await p.auth.usage(auth)
      assert.equal(points, n + 1, "成功 30s 过期重拉")
    }))
  } finally { Date.now = realNow; usageCache.clear(); dailyCache.clear() }
})

test("code13: 重登清缓存后旧在途写回放弃、且不得误删新登记的 pending", async () => {
  const usageCache = globalThis.__mbUsageCache
  const dailyCache = globalThis.__mbDailyCache
  usageCache.clear(); dailyCache.clear()
  let releaseOld, releaseNew, newPoints = 0
  const gateOld = new Promise((r) => { releaseOld = r })
  const gateNew = new Promise((r) => { releaseNew = r })
  await withWaf(() => withInjectedFetch(async (u, init) => {
    const url = String(u)
    const tok = init?.headers?.["tme-header-token"] ?? ""
    if (url.includes("/api/points/current")) {
      if (tok === "OLDTOK9999") { await gateOld; return json({ code: "0", data: { availablePoints: 111 } }) }
      newPoints++
      if (newPoints > 1) await gateNew   // 第 1 次是 verifyToken 探针，第 2 次才是 usage 在途
      return json({ code: "0", data: { availablePoints: 222 } })
    }
    if (url.includes("/user/info")) return json({ code: "0", data: { singerInfo: { id: 9 }, accountId: 9 } })
    if (url.includes("/api/points/consumptions")) return json({ code: "0", data: { items: [] } })
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    // 0.2.45（O8）：usage 键带 token 代际（acc|tokenLast8），新 token 的 pending 登记在新键下
    const newKey = `9|${"NEWTOK9999".slice(-8)}`
    const authOld = async () => ({ access: "token:OLDTOK9999", metadata: { token: "OLDTOK9999", accountId: "9" } })
    const authNew = async () => ({ access: "token:NEWTOK9999", metadata: { token: "NEWTOK9999", accountId: "9" } })
    const u1 = p.auth.usage(authOld)
    await new Promise((r) => setTimeout(r, 10))
    const az = await p.auth.methods[1].authorize({ token: "NEWTOK9999", accountId: "9" })
    await az.callback("NEWTOK9999")
    const u2 = p.auth.usage(authNew)
    await new Promise((r) => setTimeout(r, 10))
    assert.ok(usageCache.get(newKey)?.pending, "新 pending 已登记")
    releaseOld()
    const old = await u1
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(old.balance, "111 积分", "旧在途结果仍交付它的调用方")
    assert.ok(usageCache.get(newKey)?.pending, "旧 finally 不得误删新 pending")
    releaseNew()
    const nu = await u2
    assert.equal(nu.balance, "222 积分")
    assert.equal(usageCache.get(newKey)?.value?.balance, "222 积分", "旧 token 余额不得顶掉新值")
  }))
  usageCache.clear(); dailyCache.clear()
})

test("code13: errors 词表完整 / errorFrame status 优先 / redact 短值边界 / signIn 默认 kept", () => {
  for (const c of Object.values(E.CODES)) assert.ok(E.STATUS_OF[c] >= 400, `${c} 缺默认状态码`)
  assert.equal(E.errorFrame("x", E.CODES.rateLimited, { status: 499 }).error.status, 499)
  assert.equal(E.errorFrame("x", E.CODES.rateLimited).error.status, 429)
  assert.equal(E.errorFrame("x", "unknown_code").error.status, 504)
  assert.equal(E.errorResponse("x", "unknown_code").status, 502)
  assert.equal(E.redact("token=abcd123 end", ["abcd123"]), "token=abcd123 end", "<8 字符跳过")
  assert.equal(E.redact("token=abcd1234 end", ["abcd1234"]), "token=abcd…34 end")
  assert.equal(E.errorResponse("x").headers.get("x-magpie-sign-in"), "kept")
})

// 第十四轮：构造器非字符串 id 防御 + forgetAccount 模型键全清（实证见 _tmp_code14 探针 2.11/2.12/5.6b）

test("code14: audioModelEntry 非字符串 id 不崩；目录里一条畸形 music 条目不拖垮整份", async () => {
  // 构造器契约与 modelEntry/familyOf 对齐：String 防御。旧版 id.startsWith 对数字 id
  // 抛 TypeError，loadModels 里一条畸形 music 条目就把整份动态目录打成静态兜底。
  const m = C.audioModelEntry({ id: 123, name: "畸形作歌" })
  assert.equal(m.family, "腾讯音乐")
  assert.equal(m.capabilities.output.text, false)
  assert.equal(C.audioModelEntry({ id: "mureka_9.5", name: "x" }).family, "Mureka")
  const mock = async () => json({ code: "0", models: [
    { id: "glm-5.3", label: "GLM", category: "text", costMultiplier: 0.6 },
    { id: 123, label: "畸形作歌", category: "music", costMultiplier: 1 },
  ] })
  const models = await loadModels("tok", "1", mock)
  assert.ok(models["glm-5.3"], "正常条目必须在")
  assert.ok(models["123"], "畸形 music 条目降级保留，不崩整份目录")
  assert.equal(models["123"].capabilities.output.text, false)
})

test("code14: 重登清掉该账号全部模型目录键（旧 token 后缀键不再永久残留），他账号键不误删", async () => {
  const modelCache = globalThis.__mbModelCache
  const usageCache = globalThis.__mbUsageCache
  const dailyCache = globalThis.__mbDailyCache
  const { threadCache } = _internal
  const epochMap = globalThis.__mbAuthEpoch
  modelCache.clear(); usageCache.clear(); dailyCache.clear(); threadCache.clear()
  const acc = "999014", other = "999015"
  const oldTok = "OLDTOK14aaaa1111", newTok = "NEWTOK14bbbb2222"
  modelCache.set(`${acc}|${oldTok.slice(-8)}`, { at: Date.now(), models: { old: true } })
  modelCache.set(`${acc}|${newTok.slice(-8)}`, { at: Date.now(), models: { cur: true } })
  modelCache.set(`${other}|${oldTok.slice(-8)}`, { at: Date.now(), models: { keep: true } })
  threadCache.set(`${acc}\u0000s`, { id: "t", at: Date.now() })
  usageCache.set(acc, { at: Date.now(), ttl: 30000, value: {} })
  dailyCache.set(`daily|${acc}`, { at: Date.now(), value: { spent: 1 } })
  const e0 = epochMap.get(acc) ?? 0
  await withInjectedFetch(async (u) => {
    const url = String(u)
    if (url.includes("/user/info")) return json({ code: "0", data: { accountId: Number(acc), displayName: "x" } })
    return json({ code: "0", data: { availablePoints: 1 } })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.import(`${newTok}\t${acc}`)
    assert.equal(out[0].type, "success")
  })
  assert.equal(modelCache.has(`${acc}|${oldTok.slice(-8)}`), false, "旧 token 键必须清（无淘汰机制，否则随重登次数累积）")
  assert.equal(modelCache.has(`${acc}|${newTok.slice(-8)}`), false)
  assert.equal(modelCache.has(`${other}|${oldTok.slice(-8)}`), true, "他账号键不误删")
  assert.equal(threadCache.has(`${acc}\u0000s`), false)
  assert.equal(usageCache.has(acc), false)
  assert.equal(dailyCache.has(`daily|${acc}`), false)
  assert.equal(epochMap.get(acc), e0 + 1)
  modelCache.clear(); usageCache.clear(); dailyCache.clear(); threadCache.clear()
  epochMap.delete(acc)
})

test("code15: 空目录（ok 但 0 条 / 全条目被跳过）与失败同口径回退，不交未标记静态表覆盖好目录", async () => {
  const modelCache = globalThis.__mbModelCache
  const FB = Symbol.for("magpie.fellBack")
  const FBW = Symbol.for("magpie.fellBackWhy")
  const acc = "9151515"
  const auth = { access: "token:emptycat-tok15", metadata: { token: "emptycat-tok15", accountId: acc } }
  const given = { models: { kept: { id: "kept", name: "上一份好目录" } } }
  let calls = 0
  let mode = "empty"
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async () => {
    calls++
    if (mode === "empty") return json({ code: "0", ok: true, models: [] })
    if (mode === "skipped") return json({ code: "0", ok: true, models: [{ id: "x", category: "video" }, { id: "__proto__", category: "text" }] })
    return json({ code: "0", ok: true, models: [{ id: "real-text", label: "真模型", category: "text", costMultiplier: 1 }] })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    modelCache.clear()
    // ① ok:true 但 models:[] —— 旧版返回未标记静态表当成功，覆盖 given.models（第十五轮真 bug）
    const out1 = await p.provider.models(given, { auth })
    assert.equal(out1, given.models, "空目录必须原样交回 given.models，不得交新造静态表")
    assert.equal(out1[FB], true, "空目录回退必须带 fellBack 标记")
    assert.match(String(out1[FBW]), /为空/)
    // ② 失败短 TTL：30s 内连续调用吃缓存，不反复打上游
    const out2 = await p.provider.models(given, { auth })
    assert.equal(calls, 1, "空目录回退按失败短 TTL 缓存，不每次打上游")
    assert.equal(out2, out1)
    // ③ refresh:true 绕过失败缓存
    await p.provider.models(given, { auth, refresh: true })
    assert.equal(calls, 2, "refresh:true 必须绕过空目录失败缓存")
    // ④ 全条目被跳过（未知类目 + 原型名 id）→ 同样空 → 同样回退
    modelCache.clear(); mode = "skipped"; calls = 0
    const out3 = await p.provider.models(given, { auth })
    assert.equal(out3, given.models, "全跳过 resulting 空目录同样原样回退")
    assert.equal(out3[FB], true)
    // ⑤ 对照：非空动态目录原样返回，不带 fellBack（不误伤正常路径）
    modelCache.clear(); mode = "real"; calls = 0
    const out4 = await p.provider.models(given, { auth })
    assert.ok(out4["real-text"], "非空动态目录必须含上游真模型")
    assert.notEqual(out4, given.models, "非空目录不是回退，不交 given.models")
    assert.equal(out4[FB], undefined, "正常动态目录不得带 fellBack 标记")
  })))
  modelCache.clear()
})

// 第十六轮：宿主 actionsOf 硬截断前 4（契约 snapshot:6228），usage 只声明恰好 4 个按钮，
// 把唯一能领积分的写动作 referral-claim 提进前 4（用户 2026-12-11 定），不再声明会被静默
// 丢弃的死按钮 invite/messages/prices（第十五轮查证 0.2.0 宣称 5 新按钮实际只 2 个生效）。
test("code16: usage 卡片按钮恰好 4 个且含 referral-claim，不声明宿主会截断的死按钮", async () => {
  // 0.2.45：actions 只在宿主声明 cardActions 能力时返回（forCaller 按调用方能力位补入），
  // 本测试钉「声明了能力的宿主」拿到的按钮集合；false/缺省不声明见 test-r8-usage.mjs。
  const p = await MusicBuddyPlugin({ magpie: { cardActions: true } })
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes("/user/info")) return new Response(JSON.stringify({ code: "0", data: { displayName: "M_1", vipName: "免费版" } }), { status: 200, headers: { "content-type": "application/json" } })
    if (u.includes("/points/consumptions")) return new Response(JSON.stringify({ code: "0", data: { total: 0, items: [] } }), { status: 200, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify({ code: "0", data: { availablePoints: 990, frozenPoints: 0, totalPoints: 990, productId: null } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const u = await p.auth.usage(async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId: "424242" } }))
    const ids = u.actions.map((a) => a.id)
    assert.equal(ids.length, 4, "宿主只留前 4，声明恰好 4 个不养死按钮")
    assert.deepEqual(ids, ["points", "hotspot", "works", "referral-claim"], "前 4 取舍：消费透明+创作核心+领积分写动作")
    assert.ok(ids.includes("referral-claim"), "唯一能领积分的写动作必须可达")
    for (const dead of ["invite", "messages", "prices"]) assert.ok(!ids.includes(dead), `被宿主截断的死按钮 ${dead} 不应再声明`)
    for (const a of u.actions) assert.equal(typeof a.label, "string", "每个按钮要有 label")
  } finally {
    globalThis.fetch = origFetch
  }
})

// 第十六轮猎查：insights num() 第十三轮只修了 null/""，布尔/数组/空白串仍经
// Number(false)=0 / Number([])=0 / Number(" ")=0 把「上游没给数值」编造成「邀请 0 /
// 热点 0 个 / 未读 true」。同类残余：只认数字与非空白数字串，其余一律 null（不报数）。
test("code16: insights num() 布尔/数组/空白串不得编造 0（第十三轮 num(null) 同类残余）", async () => {
  const ctx = { token: "t", accountId: "1" }
  const refRoute = (data) => async (url) => {
    if (String(url).includes("/api/referral/overview")) return json({ code: "0", data })
    throw new Error("意外 " + url)
  }
  for (const bad of [false, true, [], [5], " ", "\t", {}]) {
    assert.equal(await INS.referralProgress(ctx, refRoute({ invitedCount: bad, campaign: { inviteLimit: 10 } })), null,
      `invitedCount=${JSON.stringify(bad)} 上游没给数值应隐藏窗口`)
  }
  // 真 0 与数字串仍原样（不误伤）
  assert.equal((await INS.referralProgress(ctx, refRoute({ invitedCount: 0, campaign: { inviteLimit: 10 } }))).invited, 0)
  assert.equal((await INS.referralProgress(ctx, refRoute({ invitedCount: "5", campaign: { inviteLimit: 10 } }))).invited, 5)
  const hotRoute = (cnt) => async (url) => {
    const u = String(url)
    if (u.includes("/available-count")) return json({ code: "0", data: cnt })
    if (u.includes("/api/hotspot-events")) return json({ code: "0", data: { events: [{ title: "X" }] } })
    if (u.includes("/prompt-templates")) return json({ code: "0", data: { templates: [] } })
    throw new Error("意外 " + u)
  }
  for (const bad of [[], false, " ", [5]]) {
    const out = await INS.hotspotTopics(ctx, hotRoute(bad))
    assert.ok(!out.includes("本月可用热点 0 个"), `availableCount=${JSON.stringify(bad)} 不得编造「0 个」`)
  }
  assert.ok((await INS.hotspotTopics(ctx, hotRoute(0))).includes("本月可用热点 0 个"), "真 0 仍报")
  const msgRoute = (unread) => async (url) => {
    const u = String(url)
    if (u.includes("/realtime-unread")) return json({ code: "0", data: unread })
    if (u.includes("/messages/latest")) return json({ code: "0", data: { messages: [] } })
    throw new Error("意外 " + u)
  }
  assert.equal(await INS.messagesDigest(ctx, msgRoute({ rewards: true })), "没有未读消息", "布尔值不得显示成未读数")
  assert.equal(await INS.messagesDigest(ctx, msgRoute({ rewards: [2] })), "没有未读消息", "数组值不得显示成未读数")
  assert.ok((await INS.messagesDigest(ctx, msgRoute({ rewards: 2 }))).includes("rewards 2"))
})

// 第十六轮：messagesDigest 的 data 必须是普通对象（类目→数量映射）。字符串/数组会被
// Object.entries 拆成索引键，把 "123" 编造成「未读：0 1，1 2，2 3」、[5] 编造成「未读：0 5」。
test("code16: messagesDigest data 非对象（字符串/数组）不得拆成索引键编造未读", async () => {
  const ctx = { token: "t", accountId: "1" }
  const route = (unread) => async (url) => {
    const u = String(url)
    if (u.includes("/realtime-unread")) return json({ code: "0", data: unread })
    if (u.includes("/messages/latest")) return json({ code: "0", data: { messages: [] } })
    throw new Error("意外 " + u)
  }
  assert.equal(await INS.messagesDigest(ctx, route("123")), "没有未读消息")
  assert.equal(await INS.messagesDigest(ctx, route([5])), "没有未读消息")
  assert.equal(await INS.messagesDigest(ctx, route(null)), "没有未读消息")
  assert.ok((await INS.messagesDigest(ctx, route({ rewards: 3 }))).includes("rewards 3"), "正常对象仍报")
})

// 第十六轮：planOf 用 ?? 选 vipName，空串/空白不被跳过 ⇒ vipName="" 挡住 currentPlanName
// 并让卡片 plan 显示为空。空串/空白/非字符串视为「读不到」，回退 currentPlanName→isVip→中性。
test("code16: planOf 空串/空白 vipName 回退 currentPlanName/isVip，不显示空 plan", async () => {
  const p = await MusicBuddyPlugin({})
  let acc = 960000
  const run = async (info) => {
    const accountId = String(++acc)
    return withWaf(() => withGlobalFetch(async (url) => {
      const u = String(url)
      if (u.includes("/user/info")) return json({ code: "0", data: info })
      if (u.includes("/points/consumptions")) return json({ code: "0", data: { total: 0, items: [] } })
      if (u.includes("/referral/overview")) return json({ code: "0", data: { invitedCount: null } })
      if (u.includes("/upcoming-expirations")) return json({ code: "0", data: { totalExpiringPoints: 0 } })
      return json({ code: "0", data: { availablePoints: 100, frozenPoints: 0 } })
    }, () => p.auth.usage(async () => ({ access: "token:t", metadata: { token: "t", uid: "u", accountId } }), null, { asked: true })))
  }
  assert.equal((await run({ vipName: "", currentPlanName: "专业版" })).plan, "专业版", "空串 vipName 不得挡住 currentPlanName")
  assert.equal((await run({ vipName: " ", isVip: true })).plan, "会员", "空白 vipName 回退 isVip")
  assert.equal((await run({ vipName: "", isVip: false })).plan, "免费版", "空串 vipName 回退中性")
  assert.equal((await run({ vipName: null, isVip: true })).plan, "会员")
  assert.equal((await run({ vipName: "免费版" })).plan, "免费版", "正常 vipName 原样")
  assert.equal((await run({ vipName: "VIP会员" })).plan, "VIP会员")
})

// ─── 第十七轮 bug 猎查回归 ────────────────────────────────────────────────────
// parseActions 旧版：未配平 span（end<0）直接 break 整段扫描——外壳缺闭括号、
// 或正文里游离的 { 都会把其后所有完整动作一起丢掉（模型忘写外壳闭括号 / 正文
// 提到花括号都是现实偏差）。与第四轮「坏 JSON 外壳重扫」同哲学：从 start+1 重扫；
// work 预算耗尽才收口，病态输入仍有界。
test("code17: parseActions 未闭合外壳/正文游离 { ⇒ 重扫恢复完整动作（旧版 break 全丢）", () => {
  const known = ["read", "pwsh"]
  const A = '{"tool":"read","args":{"file_path":"D:\\\\a.md"}}'
  const B = '{"tool":"pwsh","args":{"command":"Get-Date"}}'
  assert.equal(parseActions('{"result":' + A, known).length, 1, "未闭合外壳内的完整动作必须恢复")
  assert.equal(parseActions(`花括号 { 开头的 JSON：${A}`, known).length, 1, "游离 { 之后的完整动作必须恢复")
  assert.equal(parseActions(`{ 未配平前缀 ${A}\n${B}`, known).length, 2, "其后多个动作全部恢复")
  assert.equal(parseActions('{"result":' + A + '\n' + B, known).length, 2, "未闭合外壳 + 独立动作都恢复")
  // 配平外壳 / 坏 JSON 外壳行为不变（polish17 回归基线）
  assert.equal(parseActions('{"result":' + A + '}', known).length, 1)
  assert.equal(parseActions('{"broken": oops, "inner":' + A + '}', known).length, 1)
  // 命中动作的 span 仍整段跳过：args 嵌套数据不误提取（哲学不变）
  assert.equal(parseActions('{"tool":"read","args":{"meta":' + A + '}}', known).length, 1)
})

test("code17: parseActions 重扫修复后海量未配平 span 仍有界（workCap 收口不挂死）", () => {
  const known = ["read"]
  let t0 = Date.now()
  assert.deepEqual(parseActions('{"a":'.repeat(5000), known), [])
  assert.ok(Date.now() - t0 < 2000, `5000 未配平 span 耗时 ${Date.now() - t0}ms`)
  t0 = Date.now()
  assert.deepEqual(parseActions("{".repeat(100000), known), [])
  assert.ok(Date.now() - t0 < 2000, `10 万游离 { 耗时 ${Date.now() - t0}ms`)
  // 去重哲学不变：键序不同的同一动作仍只执行一次（副作用命令不双发）
  const a1 = '{"tool":"read","args":{"file_path":"x","limit":5}}'
  const a2 = '{"tool":"read","args":{"limit":5,"file_path":"x"}}'
  assert.equal(parseActions("{ 游离 " + a1 + "\n" + a2, known).length, 1)
})

// ─── 第十八轮代码猎查（code18）：协议层畸形输入全矩阵 ──────────────────────────
// 真 bug ①（扣费安全）：audio runChatTurn 旧版无 post-FIN 守卫，晚到 RUN_ERROR 会把
//   已成功的 submit 轮（task_id 已收＝已扣费）翻转成失败 ⇒ 宿主按失败重试作歌 ⇒ 双扣。
//   与 translateAguiStream（第十/十一轮 F31）同口径修复：FIN 后只吸收 CUSTOM，其余忽略。
// 真 bug ②（扣费门类型混淆）：confirmationFromRender 旧版 typeof pending==="object"
//   放行数组，合成空 values 确认卡并提交扣费。与 generationOutcome 剔除数组歌曲同口径拒。
const C18_MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0, 1])
const c18Ready = () => json({ code: "0", data: { generation_task: { task_status: "SUCCESS", songs: [{ song_id: "s1", song_status: "COMPLETED", song_url: "https://cdn.example/a.mp3" }] } } })
const c18Audio = () => new Response(C18_MP3, { status: 200, headers: { "content-type": "audio/mpeg" } })
const c18Sse = (text) => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })

test("code18: 作歌 submit 轮晚到 RUN_ERROR 不翻转已成功终态（扣费安全，与 chat 同口径）", async () => {
  const lateErr = c8Evs({ type: "CUSTOM", name: "card", value: { task_id: "task-1" } }, { type: "RUN_FINISHED" }, JSON.parse('{"type":"RUN_ERROR","code":"rate_limited","message":"late"}'))
  let polls = 0
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
    if (u.endsWith("/api/agui/chat")) { const msg = JSON.parse(init.body).messages[0]; return c18Sse(msg.role === "tool" ? lateErr : C8_QUOTE) }
    if (u.endsWith("/api/agui/generation-status")) { polls++; return c18Ready() }
    if (u.includes("cdn.example")) return c18Audio()
    throw new Error(`意外请求 ${u}`)
  }
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock })
  assert.equal(res.status, 200, "task_id 已收＝已扣费，晚到 RUN_ERROR 不得翻成失败致宿主重试双扣")
  assert.ok(polls >= 1, "应继续轮询出音频")
  // 无回归：RUN_ERROR 在 FIN 之前仍正常失败（守卫只挡晚到错误）
  const earlyErr = c8Evs(JSON.parse('{"type":"RUN_ERROR","code":"safety_revoke","message":"blocked"}'), { type: "RUN_FINISHED" })
  const mock2 = async (url) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
    return c18Sse(earlyErr)
  }
  const r2 = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock2 })
  assert.equal(r2.status, 400)
  assert.equal((await r2.json()).error.code, E.CODES.auditBlocked)
})

test("code18: 作歌 offer 轮晚到 RUN_ERROR 不翻转已收卡；晚到 CUSTOM task_id 仍吸收", async () => {
  const lateErrQuote = c8Evs({ type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "轻快" } } } } }, { type: "RUN_FINISHED" }, JSON.parse('{"type":"RUN_ERROR","code":"internal","message":"late"}'))
  const lateTask = c8Evs({ type: "RUN_FINISHED" }, { type: "CUSTOM", name: "card", value: { task_id: "task-late" } })
  let sawTask = null
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
    if (u.endsWith("/api/agui/chat")) { const msg = JSON.parse(init.body).messages[0]; return c18Sse(msg.role === "tool" ? lateTask : lateErrQuote) }
    if (u.endsWith("/api/agui/generation-status")) { sawTask = JSON.parse(init.body).task_id; return c18Ready() }
    if (u.includes("cdn.example")) return c18Audio()
    throw new Error(`意外请求 ${u}`)
  }
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock })
  assert.equal(res.status, 200, "已收确认卡的 offer 不得被晚到 RUN_ERROR 翻转")
  assert.equal(sawTask, "task-late", "RUN_FINISHED 之后晚到的 CUSTOM task_id 仍须吸收")
})

test("code18: confirmationFromRender 拒绝数组形 pending_confirmation；generationOutcome 非字符串态归 pending", () => {
  assert.equal(confirmationFromRender({ render_id: "r", props: { pending_confirmation: [] } }, "fb"), null, "空数组不是合法确认卡")
  assert.equal(confirmationFromRender({ render_id: "r", props: { pending_confirmation: [{ action: "generate_song" }] } }, "fb"), null, "非空数组也拒（放行会合成空 values 提交扣费）")
  assert.deepEqual(confirmationFromRender({ render_id: "r", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "x", extra: 1 } } } }, ""), { renderId: "r", values: { style: "x" } }, "正常对象仍放行并裁键")
  const song = { song_id: "s1", song_status: "COMPLETED", song_url: "https://x/a.mp3" }
  for (const st of [123, null, {}, [], true, "WEIRD"]) assert.equal(generationOutcome({ task_status: st, songs: [song] }).kind, "pending", "非字符串/未知态保守归 pending")
})

test("code18: parseAguiSSE 多行 data 帧拼接 + 坏帧/心跳/空帧跳过不中断后续", async () => {
  const sse = "event: ping\n\n: keepalive\n\n\n\ndata: {\"type\":\"TEXT_MESSAGE_CONTENT\",\"delta\":\"A\"}\n\ndata: not-json\n\ndata: {\"type\":\"TEXT_MESSAGE_CONTENT\",\ndata: \"delta\":\"B\"}\n\ndata:[DONE]\n\ndata: {\"type\":\"RUN_FINISHED\"}\n\n"
  const events = []
  for await (const e of parseAguiSSE(new Response(sse).body)) events.push(e)
  const texts = events.filter((e) => e?.type === "TEXT_MESSAGE_CONTENT").map((e) => e.delta).join("")
  assert.equal(texts, "AB", "多行 data 按 SSE 规范拼接成合法 JSON；坏帧跳过不中断")
  assert.ok(events.some((e) => e?.type === "RUN_FINISHED"))
})

test("code18: 作歌终态先于 deadline 判定（maxWait=0 首轮 ready 仍出音频，不误报 504）", async () => {
  const res = await handleAudioSpeech({ ...C8_ARGS, maxWaitMs: 0, fetchImpl: c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) return c18Ready()
    if (u.includes("cdn.example")) return c18Audio()
    throw new Error(`意外请求 ${u}`)
  }) })
  assert.equal(res.status, 200, "终态优先于 deadline：ready 不该被 504")
  const r2 = await handleAudioSpeech({ ...C8_ARGS, maxWaitMs: 0, fetchImpl: c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) return json({ code: "0", data: { generation_task: { task_status: "GENERATING", songs: [] } } })
    throw new Error(`意外请求 ${u}`)
  }) })
  assert.equal(r2.status, 409, "pending + deadline 已到 ⇒ 409 不可重试")
  assert.match((await r2.json()).error.message, /请勿重新生成/)
})

test("code18: flattenContent audio 段丢弃不泄 base64；混合多模态降级占位（input.audio=false 门）", () => {
  const b64 = "UklGRgAAAABXQVZFZm10".repeat(40)
  assert.equal(flattenContent([{ type: "text", text: "描述" }, { type: "input_audio", input_audio: { data: b64, format: "wav" } }, { type: "audio", audio: { data: b64 } }]), "描述", "audio 段全丢弃")
  const mixed = flattenContent([{ type: "text", text: "T1" }, { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } }, { type: "file", file: { data: b64 } }, { type: "input_audio", input_audio: { data: b64 } }, { type: "text", text: "T2" }])
  assert.ok(mixed.includes("T1") && mixed.includes("T2") && !mixed.includes(b64), "base64 绝不泄漏")
  assert.equal(mixed.split("\n").length, 4, "text+图片占位+文件占位+text（audio 丢弃）")
  const agui = openaiToAgui({ model: "m", messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "xxxx" } }] }] }, "th", "m")
  assert.ok(typeof agui.messages[0].content === "string" && agui.messages[0].content.length > 0, "audio-only content 给非空占位（线 8）")
})

// ─── 第十九轮代码猎查（code19）：跨路径口径漂移 ────────────────────────────────
// 真 bug：audio 路径漏了 chat 路径已有的 missingAccount 分流。同一上游响应
// （401 + X-Account-Id 文案），chat 报 400 invalid_request + 明确「重新导入」指引，
// audio 旧版落 !res.ok ⇒ 401 upstream_error，会诱导 agent 当作上游故障重试扣费请求
// （与第十八轮 audio 漏 post-FIN 守卫同族）。

test("code19: 作歌报价轮 401+X-Account-Id 文案 ⇒ 400 invalid_request（与 chat 同口径）", async () => {
  const mock = async (url) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th" } })
    if (u.endsWith("/api/agui/chat")) return json({ code: "050001", message: "请求头 X-Account-Id 必须为正整数" }, 401)
    throw new Error(`意外请求 ${u}`)
  }
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock })
  assert.equal(res.status, 400, "账号 ID 不被上游接受是 400 配置问题，不是 401/502 上游故障")
  const doc = await res.json()
  assert.equal(doc.error.code, E.CODES.missingAccount, "code 与 chat 路径同口径（invalid_request）")
  assert.match(doc.error.message, /浏览器登录.*重新导入/, "必须给明确的重新导入指引")
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "不得标 expired 让用户反复重登")
})

test("code19: 作歌轮询 401+X-Account-Id 文案 ⇒ 400 invalid_request（与报价轮同口径）", async () => {
  const mock = c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) return json({ code: "050001", message: "请求头 X-Account-Id 必须为正整数" }, 401)
    throw new Error(`意外请求 ${u}`)
  })
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: mock })
  assert.equal(res.status, 409, "轮询阶段已提交，不能返回可重试状态")
  const doc = await res.json()
  assert.equal(doc.error.code, E.CODES.missingAccount)
})

// ─── 第二十轮代码猎查（code20）：剩余跨路径漂移 + agui fresh-eyes ──────────────
// 真 bug（mock 实证，红绿见 _tmp_code20 探针）：
//  ① createSession 漏 missingAccount 分流（第三处 parseMb 调用点，chat/audio 共用）：
//     401+X-Account-Id 文案旧版落裸 Error 无 status/code ⇒ 上层 catch 吞成 502，
//     chat/audio 均与已修的 /api/agui/chat（400）漂移。② 轮询 200 业务错误信封旧版
//     报「没返回任务对象」丢 code/message；数组形 generation_task 旧版当 pending
//     挂到 deadline 误报 504。③ chat 翻译层漏 TEXT_MESSAGE_CHUNK（audio 自 0.2.0
//     已覆盖）：CHUNK-only 流静默翻成空正文正常 stop（A1 类静默失效）。④ daily 坏/缺
//     occurredTime 的 object 项旧版当日界提前收口，漏计今日还谎报 truncated=false
//     （第十三轮 null 洞同族残余）。

test("code20: createSession 401+X-Account-Id 文案 ⇒ 抛 400 invalid_request+重新导入指引（signIn kept）", async () => {
  let e = null
  try {
    await createSession("t", {}, "1", async (u) => String(u).endsWith("/api/agui/sessions/create")
      ? json({ code: "050001", message: "请求头 X-Account-Id 必须为正整数" }, 401)
      : (() => { throw new Error(`意外请求 ${u}`) })())
  } catch (err) { e = err }
  assert.equal(e?.status, 400)
  assert.equal(e?.code, E.CODES.missingAccount)
  assert.match(e.message, /浏览器登录.*重新导入/)
  assert.notEqual(e?.signIn, "expired", "账号 ID 配置问题不得标 expired")
  // 中文文案同口径
  let e2 = null
  try { await createSession("t", {}, "1", async () => json({ code: "050001", message: "账号 ID 错误" }, 401)) } catch (err) { e2 = err }
  assert.equal(e2?.status, 400)
  // 真过期 401 仍 expired（无回归）
  let e3 = null
  try { await createSession("t", {}, "1", async () => json({ code: "090001" }, 401)) } catch (err) { e3 = err }
  assert.equal(e3?.signIn, "expired")
})

const chat20 = (mock) => withWaf(() => withInjectedFetch(mock, async () => {
  const p = await MusicBuddyPlugin({})
  const ld = await p.auth.loader(async () => ({ access: "token:tok20", metadata: { token: "tok20", accountId: "1" } }))
  return ld.fetch("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", stream: false, messages: U("解释一下量子纠缠是什么现象") }) })
}))

test("code20: handleChat session-create 401+账号文案 ⇒ 400（不再吞成 502），与 /api/agui/chat 同口径", async () => {
  const res = await chat20(async (u) => {
    if (String(u).endsWith("/api/agui/sessions/create")) return json({ code: "050001", message: "请求头 X-Account-Id 必须为正整数" }, 401)
    throw new Error(`意外请求 ${u}`)
  })
  assert.equal(res.status, 400)
  const doc = await res.json()
  assert.equal(doc.error.code, E.CODES.missingAccount)
  assert.match(doc.error.message, /重新导入/)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("code20: handleAudioSpeech session-create 401+账号文案 ⇒ 400（不再吞成 502）", async () => {
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: async (u) => {
    if (String(u).endsWith("/api/agui/sessions/create")) return json({ code: "050001", message: "请求头 X-Account-Id 必须为正整数" }, 401)
    throw new Error(`意外请求 ${u}`)
  } })
  assert.equal(res.status, 400)
  const doc = await res.json()
  assert.equal(doc.error.code, E.CODES.missingAccount)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

test("code20: 轮询 200 业务错误信封 ⇒ 409 不可重试，仍带上游 code+message", async () => {
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) return json({ code: "050001", success: false, message: "系统繁忙，请稍后再试" })
    throw new Error(`意外请求 ${u}`)
  }) })
  assert.equal(res.status, 409)
  const doc = await res.json()
  assert.match(doc.error.message, /050001/, "必须带上游业务码")
  assert.match(doc.error.message, /系统繁忙/, "必须带上游 message")
  assert.ok(!/没返回任务对象/.test(doc.error.message), "业务错误信封不是缺任务对象")
})

test("code20: 数组形 generation_task ⇒ 立即 409（不当 pending 挂到 deadline）；ok 但 task 缺失文案保留", async () => {
  let polls = 0
  const res = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) { polls++; return json({ code: "0", generation_task: [] }) }
    throw new Error(`意外请求 ${u}`)
  }) })
  assert.equal(res.status, 409)
  assert.equal(polls, 1, "畸形任务对象须立即失败，不轮询到 deadline")
  assert.match((await res.json()).error.message, /没返回任务对象/)
  const r2 = await handleAudioSpeech({ ...C8_ARGS, fetchImpl: c8ChatMock(async (u) => {
    if (u.endsWith("/api/agui/generation-status")) return json({ code: "0", data: {} })
    throw new Error(`意外请求 ${u}`)
  }) })
  assert.equal(r2.status, 409)
  assert.match((await r2.json()).error.message, /没返回任务对象/)
})

test("code20: translateAguiStream CHUNK-only 渲染正文（不再静默空 stop）；同 messageId 通道去重；CONTENT 超集无回归", async () => {
  const contentOf = (t) => t.split("\n\n").filter((f) => f.startsWith("data: ") && f.slice(6) !== "[DONE]").map((f) => JSON.parse(f.slice(6))).map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
  const only = c8Evs({ type: "TEXT_MESSAGE_CHUNK", delta: "块内容", messageId: "m1" }, { type: "RUN_FINISHED" })
  assert.equal(contentOf(await translateAguiStream(c18Sse(only), { model: "m" }).text()), "块内容")
  const mixed = c8Evs({ type: "TEXT_MESSAGE_CHUNK", delta: "块", messageId: "m1" }, { type: "TEXT_MESSAGE_CONTENT", delta: "内容", messageId: "m1" }, { type: "RUN_FINISHED" })
  assert.equal(contentOf(await translateAguiStream(c18Sse(mixed), { model: "m" }).text()), "块", "首见 chunk 通道锁定，异通道 content 帧丢弃防双计")
  const plain = c8Evs({ type: "TEXT_MESSAGE_CONTENT", delta: "你好", messageId: "m1" }, { type: "RUN_FINISHED" })
  assert.equal(contentOf(await translateAguiStream(c18Sse(plain), { model: "m" }).text()), "你好", "CONTENT-only 行为不变")
})

test("code20: translateAguiJson CHUNK-only 聚合正文（不再空 content）", async () => {
  const res = await translateAguiJson(c18Sse(c8Evs({ type: "TEXT_MESSAGE_CHUNK", delta: "块内容", messageId: "m1" }, { type: "RUN_FINISHED" })), { model: "m", sessionID: "c20" })
  const doc = await res.json()
  assert.equal(res.status, 200)
  assert.equal(doc.choices[0].message.content, "块内容")
})

test("code20: daily 坏/缺 occurredTime 的 object 项当空洞跳过（不漏计今日/不谎报 truncated）；有效旧日期仍是日界", async () => {
  const { r } = await dRun13([dPage13([dItem13(-2), { title: "t", pointDelta: -3, entryType: "DEDUCTION", occurredTime: "garbage" }, dItem13(-4)])])
  assert.equal(r.spent, 6, "坏时间项跳过，但其后今日扣分必须继续数")
  assert.equal(r.count, 2)
  assert.equal(r.truncated, false)
  const { r: r2 } = await dRun13([dPage13([dItem13(-2), { title: "t", pointDelta: -3, entryType: "DEDUCTION" }, dItem13(-4)])])
  assert.equal(r2.spent, 6, "缺 occurredTime 同理跳过不当日界")
  assert.equal(r2.truncated, false)
  const { r: r3 } = await dRun13([dPage13([dItem13(-2), dItem13(-9, bjDay13(-86400_000))])])
  assert.deepEqual(r3, { spent: 2, count: 1, pages: 1, truncated: false, partial: false }, "有效旧日期仍是日界（无回归）")
})
// ─── 0.2.37：作歌成功清零 WAF 退避 / 错误出口脱敏 ───────────────────────────

test("0.2.37: 作歌成功清零 WAF 退避（被成功隔开的两次独立命中不翻倍）", async () => {
  await withWaf(async (w) => {
    noteWafHit(Date.now() - 120_000)
    assert.equal(w.hits, 1)
    const evs = (...e) => e.map((x) => `data: ${JSON.stringify(x)}\n\n`).join("")
    const quote = evs(
      { type: "RUN_STARTED" },
      { type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "轻快" } } } } },
      { type: "RUN_FINISHED" },
    )
    const confirm = evs({ type: "RUN_STARTED" }, { type: "CUSTOM", name: "musicbuddy_card_state", value: { task_id: "task-9" } }, { type: "RUN_FINISHED" })
    const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3])
    const mock = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th-waf" } })
      if (u.endsWith("/api/agui/chat")) {
        const msg = JSON.parse(init.body).messages[0]
        return new Response(msg.role === "tool" ? confirm : quote, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
      if (u.endsWith("/api/agui/generation-status")) return json({ ok: true, generation_task: { task_status: "SUCCESS", songs: [{ song_id: "s1", song_status: "COMPLETED", song_url: "https://cdn.example/a.mp3" }] } })
      if (u.startsWith("https://cdn.example/")) return new Response(mp3, { status: 200, headers: { "content-type": "audio/mpeg" } })
      throw new Error(`意外请求 ${u}`)
    }
    await withGlobalFetch(mock, async () => {
      const p = await MusicBuddyPlugin({})
      const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
      const r = await loader.fetch("http://x/v1/audio/speech", { method: "POST", body: JSON.stringify({ model: "mureka_9.5", input: "x" }) })
      assert.equal(r.status, 200)
      await r.arrayBuffer()
      assert.equal(w.hits, 0, "成功作歌必须清零风控命中")
      assert.equal(noteWafHit(), 30_000, "下一次独立命中从 30s 档重新起算")
    })
  })
})

test("0.2.37: 作歌轮询 200 业务信封回显 token ⇒ 错误出口脱敏", async () => {
  const TOK = "tok-test-secret-123456"
  const evs = (...e) => e.map((x) => `data: ${JSON.stringify(x)}\n\n`).join("")
  const quote = evs(
    { type: "RUN_STARTED" },
    { type: "CUSTOM", name: "render.generate_song", value: { render_id: "r1", props: { pending_confirmation: { action: "generate_song", fields: [{ key: "style" }], values: { style: "轻快" } } } } },
    { type: "RUN_FINISHED" },
  )
  const confirm = evs({ type: "RUN_STARTED" }, { type: "CUSTOM", name: "musicbuddy_card_state", value: { task_id: "task-9" } }, { type: "RUN_FINISHED" })
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "th-redact" } })
    if (u.endsWith("/api/agui/chat")) {
      const msg = JSON.parse(init.body).messages[0]
      return new Response(msg.role === "tool" ? confirm : quote, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    if (u.endsWith("/api/agui/generation-status")) return json({ code: "050001", success: false, message: `请求头 tme-header-token=${TOK} 无效` })
    throw new Error(`意外请求 ${u}`)
  }
  const res = await handleAudioSpeech({ token: TOK, accountId: "1", body: { model: "mureka_9.5", input: "x" }, fetchImpl: mock, pollIntervalMs: 1, maxWaitMs: 500 })
  assert.equal(res.status, 409)
  const text = await res.text()
  assert.ok(!text.includes(TOK), "完整 token 不得出现在错误体")
  assert.ok(text.includes("tok-…56"), "保留可诊断前缀/后缀")
})

// ─── 0.2.37 第二批：全面自检修复回归（P1×3 / P2×4 / P3×5）─────────────────────

test("0.2.37: httpJson 截断响应（body 中途 RST）立即 settle，不永久挂起", async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.write('[{"type":"page"')
    res.socket.destroy()
  })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  try {
    const t0 = Date.now()
    await assert.rejects(blInternal.httpJson(`http://127.0.0.1:${srv.address().port}/json/list`, 4000), /截断|reset|hang up/i)
    assert.ok(Date.now() - t0 < 3000, "截断必须快速失败，不得挂到超时甚至永不 settle")
  } finally { srv.close() }
})

test("0.2.37: httpJson 半截 body 后正常 FIN 也 settle（JSON 解析失败出口）", async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end('[{"type":"page"')
  })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  try {
    await assert.rejects(blInternal.httpJson(`http://127.0.0.1:${srv.address().port}/json/list`, 4000), /不是 JSON/)
  } finally { srv.close() }
})

test("0.2.37: capabilityDenial 只认自身能力否认，正常结果描述不误判", () => {
  for (const s of [
    "你的歌还没有上传到系统，先在作品里点发布。",
    "这首歌没有进入推荐系统。",
    "我在 D 盘里没有找到这个文件。",
    "没有找到这个文件，请确认路径。",
    "系统里没有找到这个命令。",
  ]) assert.equal(capabilityDenial(s), false, s)
  for (const s of [
    "我是 MusicBuddy，没有本机文件操作能力。",
    "我没有操作你电脑文件的能力。",
    "无法访问你的电脑。",
    "我没有执行本地命令的权限。",
  ]) assert.equal(capabilityDenial(s), true, s)
})

const t37Tools = (n) => Array.from({ length: n }, (_, i) => ({
  type: "function",
  function: { name: `mcp__srv__tool_${i}`, description: "d".repeat(80), parameters: { type: "object", properties: { a: { type: "string" }, b: { type: "string" } } } },
}))
const t37Read = [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: { file_path: { type: "string" } } } } }]
const t37Sse = (text) => c18Sse(c8Evs({ type: "TEXT_MESSAGE_CONTENT", delta: text, messageId: "m1" }, { type: "RUN_FINISHED" }))

test("0.2.37: 工具结果轮不触发纠偏重试（否认句也原样保留，不换 thread）", async () => {
  _internal.threadCache.clear()
  let chatCalls = 0
  await withWaf(() => withGlobalFetch(async (url, init) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ ok: true, session: { id: "th-tt37" } })
    if (u.includes("/api/agui/chat")) { chatCalls++; return t37Sse("我没有操作文件的能力。") }
    throw new Error(`意外请求 ${u}`)
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const ld = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const r = await ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: false, tools: t37Read, messages: [
        { role: "user", content: "读 D:\\a.md" },
        { role: "tool", tool_call_id: "t1", content: "文件不存在" },
      ] }),
    })
    const doc = await r.json()
    assert.equal(chatCalls, 1, "工具结果轮不得换新 thread 重试")
    assert.match(doc.choices[0].message.content, /没有操作文件的能力/, "第一次回答必须原样保留")
  }))
  _internal.threadCache.clear()
})

test("0.2.37: 长用户消息下纠偏文本不被保头截断吃掉", async () => {
  _internal.threadCache.clear()
  const bodies = []
  await withWaf(() => withGlobalFetch(async (url, init) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ ok: true, session: { id: `th-dc37-${bodies.length}` } })
    if (u.includes("/api/agui/chat")) {
      bodies.push(JSON.parse(init.body))
      return bodies.length === 1 ? t37Sse("我是 MusicBuddy，没有本机文件能力。") : t37Sse("好的，我来处理。")
    }
    throw new Error(`意外请求 ${u}`)
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const ld = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const r = await ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: false, tools: t37Tools(60), messages: U("x".repeat(3900)) }),
    })
    const doc = await r.json()
    assert.equal(bodies.length, 2, "真能力否认仍要纠偏重试一次")
    assert.ok(bodies[1].messages[0].content.endsWith(DENIAL_CORRECTION), "纠偏文本必须完整保留在消息尾部")
    assert.equal(doc.choices[0].message.content, "好的，我来处理。")
  }))
  _internal.threadCache.clear()
})

test("0.2.37: bridgeSystemSection 预算钉住规则块，超预算只切清单尾部", () => {
  const tools = t37Tools(60)
  const sec = bridgeSystemSection(tools, { maxChars: 3000 })
  assert.ok(sec.length <= 3000, `整段不得超预算：${sec.length}`)
  assert.ok(sec.includes("5. 最终答复必须是普通文字，不要 JSON。"), "规则块必须完整保留")
  assert.ok(sec.includes("未列出"), "超预算清单要有截断标注")
  const full = bridgeSystemSection(tools)
  assert.ok(full.includes("mcp__srv__tool_59"), "无预算 ⇒ 完整清单（向后兼容）")
})

test("0.2.37: 工具结果轮尾部优先装配（最新结果不被整段丢弃）", async () => {
  _internal.threadCache.clear()
  let sent = null
  await withWaf(() => withGlobalFetch(async (url, init) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ ok: true, session: { id: "th-tr37" } })
    if (u.includes("/api/agui/chat")) { sent = JSON.parse(init.body); return t37Sse("完成。") }
    throw new Error(`意外请求 ${u}`)
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const ld = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    await ld.fetch("http://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", stream: false, tools: t37Tools(60), messages: [
        { role: "user", content: "批量处理" },
        ...[1, 2, 3, 4].map((i) => ({ role: "tool", tool_call_id: `t${i}`, name: `tool_${i}`, content: `RES${i}_` + "x".repeat(2000) })),
      ] }),
    })
    const c = sent.messages[0].content
    assert.ok(c.includes("RES4_"), "最新一条工具结果必须保留")
    assert.ok(c.includes("RES3_"), "次新一条工具结果必须保留")
    assert.ok(!c.includes("RES1_"), "超预算的早期结果应被省略而非挤掉最新")
    assert.ok(c.includes("条工具结果因长度限制省略"), "省略要有标注")
  }))
  _internal.threadCache.clear()
})

test("0.2.37: daily 窗口区分两种读不全文案（超 500 条 vs 翻页中断）", () => {
  const a = DU.dailyUsageWindow({ spent: 100, balance: 900, truncated: true })
  assert.match(a.display, /超过 500 条/)
  const b = DU.dailyUsageWindow({ spent: 100, balance: 900, partial: true })
  assert.match(b.display, /未读全/)
  assert.ok(!b.display.includes("500"), "翻页中断不得宣称超过 500 条")
  const c = DU.dailyUsageWindow({ spent: 100, balance: 900 })
  assert.ok(!c.display.includes("（"), "读全时不加注")
})

test("0.2.37: parseMb 与 chat 共用成功码白名单（200/success 放行，空信封仍失败）", async () => {
  for (const code of ["0", "200", "success", "ok"]) {
    const p = await parseMb(json({ code, data: { x: 1 } }))
    assert.equal(p.ok, true, code)
    assert.equal(p.expired, false, code)
  }
  assert.equal((await parseMb(json({}))).ok, false, "空信封没有成功证据")
  assert.equal((await parseMb(json({ code: "050001", message: "x" }))).ok, false)
})

test("0.2.37: remapActionArgs 目标键已存在时丢弃别名键（不透传非法键）", () => {
  const idx = new Map([["read", ["file_path", "offset", "limit"]]])
  const a = remapActionArgs({ tool: "read", args: { file_path: "D:\\a.md", path: "D:\\b.md" } }, idx)
  assert.deepEqual(a.args, { file_path: "D:\\a.md" })
  const b = remapActionArgs({ tool: "read", args: { path: "D:\\b.md" } }, idx)
  assert.deepEqual(b.args, { file_path: "D:\\b.md" })
})

test("0.2.37: parseActions 顶层 name 单独出现不当工具调用（须带 args）", () => {
  assert.deepEqual(parseActions('{"name":"read","version":1}', ["read"]), [])
  assert.deepEqual(parseActions('{"name":"read","args":{"file_path":"D:/a.md"}}', ["read"]), [{ tool: "read", args: { file_path: "D:/a.md" } }])
  assert.deepEqual(parseActions('{"tool":"read","args":{}}', ["read"]), [{ tool: "read", args: {} }])
})

test("0.2.37: 打开 URL 多目标闸门（逗号/顿号两 URL 不拼假 URL；查询串逗号不误伤）", () => {
  const tools = [{ name: "browser", props: ["url"] }]
  assert.equal(routeLocalAction(U("打开 https://a.com,https://b.com"), tools), null)
  assert.equal(routeLocalAction(U("打开 https://a.com、https://b.com"), tools), null)
  assert.equal(routeLocalAction(U("打开 example.com,example.org"), tools), null)
  assert.deepEqual(routeLocalAction(U("打开 https://a.com/?q=1,2"), tools), { tool: "browser", args: { url: "https://a.com/?q=1,2" } })
})

// --- 0.2.38 third full self-check regression locks ---

test("0.2.38: todayConsumption 成功码与 parseMb 同口径（200/success/ok/ok:true 放行，空信封仍失败）", async () => {
  const day = todayStr()
  const items = [{ occurredTime: `${day} 10:00:00`, entryType: "DEDUCTION", pointDelta: -7 }]
  for (const envelope of [{ code: "0" }, { code: "200" }, { code: "success" }, { code: "ok" }, { success: true }, { ok: true }]) {
    const got = await todayConsumption("t", "1", { fetchImpl: async () => json({ ...envelope, data: { items } }) })
    assert.ok(got, `成功信封必须放行：${JSON.stringify(envelope)}`)
    assert.equal(got.spent, 7)
  }
  assert.equal(await todayConsumption("t", "1", { fetchImpl: async () => json({}) }), null, "空信封没有成功证据")
  assert.equal(await todayConsumption("t", "1", { fetchImpl: async () => json({ code: "050001", data: { items } }) }), null, "业务错误码仍失败")
})

test("0.2.38: verifyToken 上游原话脱敏（token 回显不进登录错误/GUI）", async () => {
  const token = "tok-ABCDEFGH12345678"
  const cases = [
    { status: 401, body: { code: "050001", message: `X-Account-Id 必须为正整数 ${token}` } },
    { status: 200, body: { code: "050001", message: `校验失败 ${token}` } },
  ]
  for (const c of cases) {
    const mock = async (url) => {
      const u = String(url)
      if (u.includes("/user/info")) return json({ code: "0", data: { accountId: 42, singerInfo: { id: 42, name: "n" } } })
      if (u.includes("/points/current")) return json(c.body, c.status)
      throw new Error(`意外请求 ${u}`)
    }
    const v = await verifyToken(token, "42", mock)
    assert.equal(v.ok, false)
    assert.ok(!v.reason.includes(token), `完整 token 不得出现在 reason：${v.reason}`)
    assert.match(v.reason, /tok-…78/, "脱敏保留首尾便于诊断")
  }
})

test("0.2.38: chat 与 parseMb 共用 MISSING_ACCOUNT_RE（identity/subaccount 不误判配置问题）", async () => {
  for (const m of ["account identity invalid", "subaccount id expired", "account zid expired"]) {
    assert.equal(MISSING_ACCOUNT_RE.test(m), false, m)
  }
  for (const m of ["X-Account-Id 必须为正整数", "账号 ID 缺失", "account id missing"]) {
    assert.equal(MISSING_ACCOUNT_RE.test(m), true, m)
  }
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8")
  assert.ok(!/const\s+MISSING_ACCOUNT_RE\s*=/.test(src), "index 不得自持第二份判定正则（注释里提及旧正则不算）")
  assert.ok(/MISSING_ACCOUNT_RE/.test(src), "index 必须引用 credential 的单一真源")
  const { threadCache } = _internal
  threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t1" } })
    return json({ message: "account identity invalid" }, 401)
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "今天天气如何" }] }),
    })
    assert.equal(r.status, 401, "identity 文案是登录失效，不是 400 配置问题")
    const doc = await r.json()
    assert.equal(doc.error.code, E.CODES.sessionExpired)
    assert.equal(r.headers.get("x-magpie-sign-in"), "expired")
  })))
})

test("0.2.38: loadModels/createSession code 缺席兜底体脱敏", async () => {
  const token = "tok-ABCDEFGH12345678"
  const body = { data: { echo: token } }
  const masked = (e) => !e.message.includes(token) && /tok-…78/.test(e.message)
  await assert.rejects(() => loadModels(token, "1", async () => json(body)), masked)
  await assert.rejects(() => createSession(token, {}, "1", async () => json(body)), masked)
})

test("0.2.38: chat 翻译层 RUN_ERROR 脱敏（流式与非流式同口径）", async () => {
  const token = "tok-ABCDEFGH12345678"
  const sse = `data: ${JSON.stringify({ type: "RUN_ERROR", code: "safety_revoke", message: `内容异常 ${token}` })}\n\n`
  const mk = () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  const out = await translateAguiStream(mk(), { model: "m", token }).text()
  assert.ok(!out.includes(token), "流式错误帧不得带完整 token")
  assert.match(out, /tok-…78/)
  const doc = await (await translateAguiJson(mk(), { model: "m", token })).json()
  assert.ok(!doc.error.message.includes(token), "非流式错误体不得带完整 token")
  assert.match(doc.error.message, /tok-…78/)
})

test("0.2.38: bridgeSystemSection 规则块在清单之前（任何截断下规则完整）", () => {
  const tools = Array.from({ length: 60 }, (_, i) => ({
    name: `tool_${i}`, description: "d".repeat(40), parameters: { properties: { a: {} } },
  }))
  const s = bridgeSystemSection(tools, { maxChars: 4000 })
  const rulesAt = s.indexOf("规则：")
  const listAt = s.indexOf("可用工具：")
  assert.ok(rulesAt >= 0 && listAt > rulesAt, "规则必须在清单之前")
  assert.match(s, /最终答复必须是普通文字/, "末条规则不得被截断")
  const tiny = bridgeSystemSection(tools, { maxChars: 60 })
  assert.match(tiny, /规则：/, "极小预算下规则仍在")
  assert.match(tiny, /最终答复必须是普通文字/)
  assert.ok(!tiny.includes("- tool_0"), "极小预算下清单被截掉而不是规则")
})

test("0.2.38: 里程碑兑换成功但上游未报数额 → 不编造 +0 积分", async () => {
  const mk = (data) => async (url) => {
    const u = String(url)
    if (u.includes("/referral/code/claim")) return json({ code: "0", data: { inviteCode: "ABC" } })
    if (u.includes("/referral/milestone/claim")) return json({ code: "0", data })
    throw new Error(`意外请求 ${u}`)
  }
  const ctx = { token: "t", accountId: "1" }
  const unknown = await INS.claimReferralRewards(ctx, mk({ rewardStage: "MILESTONE" }))
  assert.match(unknown, /里程碑兑换成功/)
  assert.ok(!unknown.includes("+0"), "不得编造 +0 积分")
  assert.match(unknown, /未报数额/)
  const known = await INS.claimReferralRewards(ctx, mk({ rewardStage: "MILESTONE", pointsAmount: 500 }))
  assert.match(known, /\+500 积分/)
})

test("0.2.38: package.json 带 repository/homepage（GUI 源码按钮元数据）", () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
  assert.match(pkg?.repository?.url ?? "", /github\.com\/nircikt\/magpie-musicbuddy\.git$/)
  assert.match(pkg?.homepage ?? "", /github\.com\/nircikt\/magpie-musicbuddy/)
})

test("0.2.38: 页面 WS 死掉但浏览器活着 → 重拉 /json/list 换活 target，不空转到超时", async () => {
  const live = c11WsServer({ musicBuddyHeaderToken: "tok-R", "musicBuddyHeaderToken:account": '{"accountId":77,"token":"tok-R"}' })
  await new Promise((r) => live.server.listen(0, "127.0.0.1", r))
  const livePort = live.server.address().port
  let listCalls = 0
  const front = http.createServer((req, res) => {
    listCalls++
    res.setHeader("content-type", "application/json")
    const ws = listCalls === 1
      ? "ws://127.0.0.1:1/devtools/page/dead"
      : `ws://127.0.0.1:${livePort}/devtools/page/mock`
    res.end(JSON.stringify([{ type: "page", webSocketDebuggerUrl: ws }]))
  })
  const oldSpawn = childProcess.spawn, oldExec = childProcess.execFileSync
  let killed = false, profile
  childProcess.spawn = (_p, args) => {
    profile = args.find((x) => x.startsWith("--user-data-dir=")).split("=").slice(1).join("=")
    const port = Number(args.find((x) => x.startsWith("--remote-debugging-port=")).split("=")[1])
    front.listen(port, "127.0.0.1")
    const child = new EventEmitter(); child.pid = 987654321; child.kill = () => { killed = true }; return child
  }
  childProcess.execFileSync = () => { killed = true }
  syncBuiltinESMExports()
  try {
    const out = await browserTokenLogin({
      url: C.ORIGIN, timeoutMs: 8000, browser: { path: "mock-browser" },
      onCapture: async (r) => {
        assert.equal(r.token, "tok-R")
        assert.equal(r.accountId, "77")
        return { done: true, result: "recovered" }
      },
    })
    assert.deepEqual(out, { result: "recovered" })
    assert.ok(listCalls >= 2, "必须重拉 /json/list 换活 target")
    assert.equal(killed, true)
    assert.equal(existsSync(profile), false)
  } finally {
    childProcess.spawn = oldSpawn; childProcess.execFileSync = oldExec; syncBuiltinESMExports()
    await live.close()
    front.closeAllConnections?.()
    await new Promise((r) => front.close(r))
  }
})
