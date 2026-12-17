// 第五轮（0.2.40）全面审计回归 —— 16 个确认 bug 的永久锁。
// 全 mock、零真实上游、零扣费。globalThis 缓存/注入 fetch/WAF 用后必还原。
// 覆盖：
//   chat：P2-1 doc.error.status 越界崩溃 / P2-2 非流式取消穿透 / P2-3 createSession 状态透传 /
//         P3-4 空 choices / P3-9 429 HTTP-date Retry-After
//   agui：P3-5 usedInputTokens 严格 num / P3-10 JSON terminalDrain 上限
//   audio：R5-1 taskId+RUN_ERROR 不翻 502 / R5-2 提交轮无产品断流 409（见 test-r4-stream ⑤b）
//   bridge：R5-3 capabilityDenial 第一人称/没办法 / P3-8 省略标注预算
//   browser：R5-4 整参数引号 profile 清扫 / insights：R5-5 inviteCode clip
//   local：R5-6 多段引号命令 / checkin：P3-6 num / action：P3-7 num??num
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as C from "./src/constants.mjs"
import * as E from "./src/errors.mjs"
import { parseAguiSSE, translateAguiJson, createSession, openaiToAgui } from "./src/agui.mjs"
import { capabilityDenial } from "./src/toolbridge.mjs"
import { profileBrowserPids } from "./src/browser-login.mjs"
import { claimReferralRewards, P_REFERRAL_CLAIM_CODE, P_REFERRAL_CLAIM_MILESTONE } from "./src/insights.mjs"
import { routeLocalAction } from "./src/localactions.mjs"
import { resetWafForTest } from "./src/waf.mjs"
import { MusicBuddyPlugin, _internal } from "./index.mjs"

const enc = new TextEncoder()
const frame = (ev) => enc.encode(`data: ${JSON.stringify(ev)}\n\n`)
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } })
const sseRes = (evs) => new Response(evs.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } })
const AUTH = (token = "tok", accountId = "1") => async () => ({ access: `token:${token}`, metadata: { token, accountId } })
const U = (content) => [{ role: "user", content }]
const chatBody = (messages, extra = {}) => JSON.stringify({ model: "m", stream: false, messages, ...extra })
const FIN = { type: "RUN_FINISHED" }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const withRace = (p, ms = 2500, label = "操作挂死") => {
  let timer
  return Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`看门狗：${label}`)), ms) })]).finally(() => clearTimeout(timer))
}
async function withInjectedFetch(mock, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "__mbFetchImpl")
  const prev = globalThis.__mbFetchImpl
  if (mock === undefined) delete globalThis.__mbFetchImpl
  else globalThis.__mbFetchImpl = mock
  try { return await fn() } finally { if (had) globalThis.__mbFetchImpl = prev; else delete globalThis.__mbFetchImpl }
}
async function withGlobalFetch(mock, fn) {
  const prev = globalThis.fetch
  globalThis.fetch = mock
  try { return await fn() } finally { globalThis.fetch = prev }
}
async function withWaf(fn) {
  const w = globalThis.__mbWaf
  const snap = { hits: w.hits, until: w.until }
  resetWafForTest()
  try { return await fn(w) } finally { w.hits = snap.hits; w.until = snap.until }
}
const loaderFor = async (token = "tok", accountId = "1") => {
  const p = await MusicBuddyPlugin({})
  return { p, loader: await p.auth.loader(AUTH(token, accountId)) }
}
const chatMock = (chatResponse) => async (url) => {
  const u = String(url)
  if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t1" } })
  return typeof chatResponse === "function" ? chatResponse() : chatResponse
}
const hangSse = (frames = []) => {
  const queue = frames.map(frame)
  return new Response(new ReadableStream({ pull(c) { if (queue.length) c.enqueue(queue.shift()) } }),
    { status: 200, headers: { "content-type": "text/event-stream" } })
}
const beijingToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" })

// ─── P2-1：doc.error.status 越界不许崩溃（clampStatus 夹到 [200,599]）─────────
test("r5 P2-1: clampStatus 越界/非数回退 fallback，合法值原样", () => {
  for (const bad of [1000, -5, 199, 600, true, NaN, undefined, "abc"]) {
    assert.equal(E.clampStatus(bad, 502), 502, `status=${String(bad)} 应回退 502`)
  }
  assert.equal(E.clampStatus(200, 502), 200)
  assert.equal(E.clampStatus(599, 502), 599)
  assert.equal(E.clampStatus(429, 502), 429)
  assert.equal(E.clampStatus(503.9, 502), 503, "截断小数")
})
test("r5 P2-1: errorResponse/errorFrame 越界 status 不抛 RangeError", () => {
  for (const st of [1000, -5, 199, 600, true]) {
    const r = E.errorResponse("x", E.CODES.upstreamError, { status: st })
    assert.ok(r.status >= 200 && r.status <= 599, `errorResponse status=${st} 越界`)
    const f = E.errorFrame("x", E.CODES.upstreamTimeout, { status: st })
    assert.ok(f.error.status >= 200 && f.error.status <= 599, `errorFrame status=${st} 越界`)
  }
})
test("r5 P2-1: 200 + {error:{status:1000}} → 返回 Response（不崩溃），status 夹取", async () => {
  _internal.threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(chatMock(json({ error: { code: "upstream_error", message: "boom", status: 1000 } })), async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.ok(r instanceof Response, "loader.fetch 必须返回 Response，不得抛 RangeError")
    assert.ok(r.status >= 200 && r.status <= 599)
    const doc = await r.json()
    assert.equal(doc.error.status, r.status)
  })))
})

// ─── P3-4：200 + {choices:[]} 空回答不当成功 ─────────────────────────────────
test("r5 P3-4: 200 + {choices:[]} → 502（空数组也是没有回答）", async () => {
  _internal.threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(chatMock(json({ choices: [] })), async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.equal(r.status, 502)
    const doc = await r.json()
    assert.equal(doc.error.code, E.CODES.upstreamError)
  })))
})
test("r5 P3-4: 200 + 非空 choices → 200 透传（不误伤合法回答）", async () => {
  _internal.threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(chatMock(json({ choices: [{ message: { role: "assistant", content: "晴" }, finish_reason: "stop" }] })), async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.equal(r.status, 200)
  })))
})

// ─── P2-3：createSession 保留的 status 不被吞成 502 ──────────────────────────
test("r5 P2-3: createSession 503 → chat 503 upstream_unavailable（不是 502）", async () => {
  _internal.threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    if (String(url).includes("/sessions/create")) return json({ code: "busy", success: false }, 503)
    return json({})
  }, async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.equal(r.status, 503)
    const doc = await r.json()
    assert.equal(doc.error.code, E.CODES.upstreamUnavailable)
  })))
})
test("r5 P2-3: createSession 网络 TypeError → chat 503（fromNetworkError 同口径）", async () => {
  _internal.threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    if (String(url).includes("/sessions/create")) throw new TypeError("fetch failed")
    return json({})
  }, async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.equal(r.status, 503)
    const doc = await r.json()
    assert.equal(doc.error.code, E.CODES.upstreamUnavailable)
  })))
})

// ─── P3-9：createSession 429 HTTP-date Retry-After 解析 ──────────────────────
test("r5 P3-9: createSession 429 retry-after=HTTP-date(+10s) → chat retry-after≈10（不是 60）", async () => {
  _internal.threadCache.clear()
  const when = new Date(Date.now() + 10_000).toUTCString()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    if (String(url).includes("/sessions/create")) return json({ code: "busy", success: false }, 429, { "retry-after": when })
    return json({})
  }, async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.equal(r.status, 429)
    const ra = Number(r.headers.get("retry-after"))
    assert.ok(ra >= 1 && ra <= 11, `HTTP-date 应解析成 ~10s，实际 ${ra}`)
  })))
})

// ─── P2-2：非流式 chat 取消穿透（signal 传到 translateAguiJson）──────────────
test("r5 P2-2: 非流式 chat 用户 abort → 499 快收口（不等 45s 看门狗翻 504）", async () => {
  _internal.threadCache.clear()
  const ac = new AbortController()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(chatMock(() => hangSse([])), async () => {
    const { loader } = await loaderFor()
    setTimeout(() => ac.abort(), 30)
    const r = await withRace(loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]), signal: ac.signal }), 2500, "非流式取消未穿透")
    assert.equal(r.status, 499)
  })))
})

// ─── P3-5：usedInputTokens 严格 num（数组/布尔不编造 prompt_tokens）──────────
const ctxUsage = (usedInputTokens) => ({ type: "CUSTOM", name: "context_usage_updated", value: { usedInputTokens } })
const billEv = { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 5, status: "settled" } }
const contentEv = { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "hi" }
for (const bad of [[500], true, [], "  "]) {
  test(`r5 P3-5: JSON usedInputTokens=${JSON.stringify(bad)} → prompt_tokens 不编造`, async () => {
    const r = await translateAguiJson(sseRes([contentEv, ctxUsage(bad), billEv, FIN]), { model: "m", sessionID: "s" })
    const doc = await r.json()
    assert.equal(doc.usage.prompt_tokens, 0, `usedInputTokens=${JSON.stringify(bad)} 不得编成真值`)
  })
}
test("r5 P3-5: JSON usedInputTokens=\"500\" → prompt_tokens 500（数字串合法）", async () => {
  const r = await translateAguiJson(sseRes([contentEv, ctxUsage("500"), billEv, FIN]), { model: "m", sessionID: "s" })
  const doc = await r.json()
  assert.equal(doc.usage.prompt_tokens, 500)
})

// ─── P3-10：JSON 聚合 post-FIN terminalDrain 上限（机制 + 调用点锁）──────────
test("r5 P3-10: parseAguiSSE terminalDrainMs 小上限 → FIN 后持续滴帧仍按时收口", async () => {
  // FIN 后每 5ms 滴一帧 CUSTOM（setTimeout 让出事件循环，避免同步洪泛），idle 不断续期；
  // terminalDrainMs=150 是硬上限，必须按时收口而不是无限挂死。
  let n = 0
  let stopped = false
  const stream = new ReadableStream({
    pull(c) {
      if (stopped || n > 400) { try { c.close() } catch {} ; return }
      const ev = n === 0 ? FIN : { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 1, status: "settled" } }
      n++
      setTimeout(() => { if (!stopped) { try { c.enqueue(frame(ev)) } catch {} } }, 5)
    },
    cancel() { stopped = true },
  })
  const resp = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const t0 = Date.now()
  let count = 0
  for await (const _ of parseAguiSSE(resp.body, { idleMs: 50, terminalDrainMs: 150 })) count++
  const dt = Date.now() - t0
  assert.ok(dt < 1500, `terminalDrain 应在 ~150ms 收口，实际 ${dt}ms`)
  assert.ok(count >= 1)
})
test("r5 P3-10: translateAguiJson 调用点必须传 terminalDrainMs（源码锁）", () => {
  const src = readFileSync(new URL("./src/agui.mjs", import.meta.url), "utf8")
  const jsonFn = src.slice(src.indexOf("export async function translateAguiJson"))
  const call = jsonFn.slice(0, jsonFn.indexOf("for await"))
  assert.match(jsonFn, /parseAguiSSE\(upstream\.body,\s*\{[^}]*terminalDrainMs:\s*SSE_TERMINAL_DRAIN_MS/, "JSON 聚合必须传 terminalDrainMs 上限")
})

// ─── R5-3：capabilityDenial 第一人称锚 + 没办法变体 + 去裸「工具」─────────────
test("r5 R5-3: capabilityDenial 真否认（含没办法/无主语你的资源）命中", () => {
  for (const s of [
    "我是 MusicBuddy，没有本机文件操作能力。",
    "我没有操作你电脑文件的能力。",
    "无法访问你的电脑。",
    "我没有执行本地命令的权限。",
    "我这边没法访问你电脑上的文件。",
    "我没办法打开你的文件。",
    "我无法读取本机磁盘路径。",
  ]) assert.equal(capabilityDenial(s), true, s)
})
test("r5 R5-3: capabilityDenial 第三方故障描述/正常结果不误判", () => {
  for (const s of [
    "转换失败的原因：ffmpeg 无法读取文件头，数据可能损坏。",
    "我没有找到这个文件，可能是工具参数写错了。",
    "该进程无法访问文件 C:\\x\\y.log，因为它正被另一进程使用。",
    "你的歌还没有上传到系统，先在作品里点发布。",
    "我在 D 盘里没有找到这个文件。",
    "没有找到这个文件，请确认路径。",
    "系统里没有找到这个命令。",
    "好的，我来帮你写一首关于夏天的歌。",
  ]) assert.equal(capabilityDenial(s), false, s)
})

// ─── R5-4：profileBrowserPids 整参数引号形态（含空格路径）────────────────────
test("r5 R5-4: profileBrowserPids 认整参数引号 + 空格路径（Node spawn 形态）", () => {
  const profile = "C:\\temp\\my profile\\musicbuddy-login-abc"
  const procs = [
    // 整参数引号（路径含空格时 Node spawn 的真实形态）——旧正则漏掉的就是这条
    { pid: 101, name: "chrome.exe", commandLine: `"C:\\app\\chrome.exe" -e x -- "--user-data-dir=${profile}"` },
    // 值引号形态
    { pid: 102, name: "chrome.exe", commandLine: `"C:\\app\\chrome.exe" --user-data-dir="${profile}"` },
    // 前缀相似的另一个 profile（abcd）不得误杀
    { pid: 201, name: "chrome.exe", commandLine: `"C:\\app\\chrome.exe" -- "--user-data-dir=C:\\temp\\my profile\\musicbuddy-login-abcd"` },
    // 用户自己的浏览器不得误杀
    { pid: 301, name: "chrome.exe", commandLine: `"C:\\app\\chrome.exe" --user-data-dir="C:\\Users\\me\\AppData\\Local\\Google\\Chrome"` },
  ]
  const got = profileBrowserPids(procs, profile).sort((a, b) => a - b)
  assert.deepEqual(got, [101, 102], "整参数引号/值引号都要命中，前缀相似与用户浏览器不得误杀")
})
test("r5 R5-4: profileBrowserPids 裸形态（无空格路径）仍命中", () => {
  const profile = "C:\\temp\\musicbuddy-login-xyz"
  const procs = [
    { pid: 11, name: "chrome.exe", commandLine: `"C:\\app\\chrome.exe" --user-data-dir=${profile} --other` },
    { pid: 12, name: "chrome.exe", commandLine: `"C:\\app\\chrome.exe" --user-data-dir=${profile}` },
  ]
  assert.deepEqual(profileBrowserPids(procs, profile).sort((a, b) => a - b), [11, 12])
})

// ─── R5-5：insights inviteCode clip + 判型 ───────────────────────────────────
const claimMock = (inviteCode) => async (url) => {
  const u = String(url)
  if (u.includes(P_REFERRAL_CLAIM_CODE)) return json({ code: "0", data: { inviteCode } })
  if (u.includes(P_REFERRAL_CLAIM_MILESTONE)) return json({ code: "0", data: { rewardStage: "NONE" } })
  return json({ code: "0", data: {} })
}
test("r5 R5-5: inviteCode 超长 → clip 到 60，不无界进卡片", async () => {
  const out = await claimReferralRewards({ token: "t", accountId: "1" }, claimMock("X".repeat(50000)))
  const line = out.split("\n").find((l) => l.includes("你的邀请码"))
  assert.ok(line, "应有邀请码行")
  assert.ok(line.length <= 80, `邀请码行应被 clip，实际长度 ${line.length}`)
})
test("r5 R5-5: inviteCode 对象/null → 走「已领过」分支，不出 [object Object]", async () => {
  for (const v of [{ a: 1 }, null, undefined, []]) {
    const out = await claimReferralRewards({ token: "t", accountId: "1" }, claimMock(v))
    assert.ok(!out.includes("[object Object]"), `inviteCode=${JSON.stringify(v)} 不得出 [object Object]`)
    assert.ok(out.includes("已领过或活动未开放"), `inviteCode=${JSON.stringify(v)} 应走已领过分支`)
  }
})
test("r5 R5-5: inviteCode 正常字符串 → 原样显示", async () => {
  const out = await claimReferralRewards({ token: "t", accountId: "1" }, claimMock("ABC123"))
  assert.ok(out.includes("你的邀请码：ABC123"))
})

// ─── R5-6：localactions 多段引号命令不剥壳 ───────────────────────────────────
test("r5 R5-6: 多段引号命令 → null（不合成损坏语法）", () => {
  assert.equal(routeLocalAction(U('运行 "Get-Date" "extra"'), ["pwsh"]), null)
  assert.equal(routeLocalAction(U('运行 "Get-Content \'a\' -Raw" -Encoding "utf8"'), ["pwsh"]), null)
})
test("r5 R5-6: 单段引号命令仍正常剥壳", () => {
  assert.deepEqual(routeLocalAction(U('运行 "Get-Date"'), ["pwsh"]), { tool: "pwsh", args: { command: "Get-Date" } })
  assert.deepEqual(routeLocalAction(U('运行 "Get-Date -Format o"'), ["pwsh"]), { tool: "pwsh", args: { command: "Get-Date -Format o" } })
})

// ─── P3-6：checkin queryToday 严格 num（数组 pointDelta 不编造到账）──────────
test("r5 P3-6: checkin pointDelta=[1000] → 不虚报 done credit 1000", async () => {
  const today = beijingToday()
  await withWaf(() => withInjectedFetch(async (url) => {
    const u = String(url)
    if (u.includes("/points/consumptions")) return json({ code: "0", data: { items: [{ entryType: "GRANT", pointDelta: [1000], title: "每日登录MusicBuddy赠送", occurredTime: `${today} 10:00:00` }] } })
    if (u.includes("/session/bootstrap")) return json({ code: "050001", success: false })
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.checkin(AUTH(), "musicbuddy", {})
    assert.notEqual(out.outcome, "done", "数组形 pointDelta 不得判成已签到")
    assert.notEqual(out.credit, 1000, "不得编造 credit 1000")
  }))
})
test("r5 P3-6: checkin pointDelta=1000（真值）→ done credit 1000（不误伤合法）", async () => {
  const today = beijingToday()
  await withWaf(() => withInjectedFetch(async (url) => {
    if (String(url).includes("/points/consumptions")) return json({ code: "0", data: { items: [{ entryType: "GRANT", pointDelta: 1000, title: "每日登录MusicBuddy赠送", occurredTime: `${today} 10:00:00` }] } })
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.checkin(AUTH(), "musicbuddy", {})
    assert.equal(out.outcome, "done")
    assert.equal(out.credit, 1000)
  }))
})

// ─── P3-7：action points delta 先各自 num 再 ??（空串回落 displayDelta）──────
test("r5 P3-7: points pointDelta=\"\" displayDelta=\"-300\" → 消耗 300（不报数额未报）", async () => {
  await withWaf(() => withInjectedFetch(async (url) => {
    if (String(url).includes("/points/consumptions")) return json({ code: "0", data: { total: 1, items: [{ title: "对话", pointDelta: "", displayDelta: "-300" }] } })
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.action(AUTH(), "musicbuddy", { id: "points" })
    assert.ok(out.message.includes("消耗 300"), `应回落 displayDelta，实际：${out.message}`)
    assert.ok(!out.message.includes("数额上游未报"))
  }))
})

// ─── P3-8：桥工具回合省略标注预算（源码锁 + openaiToAgui 同口径行为）─────────
test("r5 P3-8: 桥路径循环预留 markerBudget（源码锁）", () => {
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8")
  assert.match(src, /const markerBudget = `（更早的 \$\{blocks\.length\} 条工具结果因长度限制省略）/, "桥路径必须预留省略标注预算")
  assert.match(src, /used \+ block\.length \+ sep \+ markerBudget > budget/, "桥路径循环条件必须含 markerBudget")
})
test("r5 P3-8: openaiToAgui 超预算保最新 + 标注省略（同口径行为锁）", () => {
  const messages = [{ role: "user", content: "q" }, ...Array.from({ length: 9 }, (_, i) => ({ role: "tool", name: "tool", content: `LATEST-${i} ` + "x".repeat(1480) }))]
  const text = openaiToAgui({ messages }, "th", "m").messages[0].content
  assert.ok(text.length <= C.MAX_FORWARDED_USER_CHARS)
  assert.match(text, /LATEST-8/, "最新结果必须保留")
})

// ─── 调用点接线源码锁（防历轮「修函数漏调用点」复发）─────────────────────────
test("r5 wiring: translateAguiJson 两个生产调用点都传 signal（P2-2）", () => {
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8")
  const calls = [...src.matchAll(/translateAguiJson\([^)]*\)/g)].map((m) => m[0])
  assert.ok(calls.length >= 2, "应有非桥 JSON 与桥 aggregate 两个调用点")
  for (const c of calls) assert.match(c, /signal/, `translateAguiJson 调用点漏传 signal：${c}`)
})
test("r5 wiring: choices 守卫查 length（P3-4）+ checkin/action 用 num（P3-6/P3-7）", () => {
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8")
  assert.match(src, /!Array\.isArray\(doc\?\.choices\) \|\| !doc\.choices\.length/, "choices 守卫必须查 length")
  assert.match(src, /const pd = num\(x\?\.pointDelta\)/, "checkin queryToday 必须用 num")
  assert.match(src, /const delta = num\(last\?\.pointDelta\) \?\? num\(last\?\.displayDelta\)/, "action delta 必须先各自 num 再 ??")
})

// ─── 臃肿清理回归（A2/A3/A4，行为不变）──────────────────────────────────────
test("r5 A4: fetchWithRetry 上游 500 只打一次（POST 绝不重试铁律钉死）", async () => {
  _internal.threadCache.clear()
  let chatCalls = 0
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t1" } })
    if (u.includes("/api/agui/chat")) { chatCalls++; return json({ code: "boom", success: false }, 500) }
    return json({})
  }, async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.ok(r.status >= 400, "500 应映射成错误")
    assert.equal(chatCalls, 1, "上游 500 绝不重试（重发＝双倍计费）")
  })))
})
test("r5 A2/A3: agui 死导入已清 + uuid 不再导出（源码锁）", () => {
  const src = readFileSync(new URL("./src/agui.mjs", import.meta.url), "utf8")
  const importBlock = src.slice(0, src.indexOf("// ─── 计费账本"))
  for (const dead of ["createHash", "PROVIDER", "AGUI_BASE", "CLIENT_VERSION", "P_RUN_STREAM", "MAX_UPSTREAM_TOOLS"]) {
    assert.ok(!new RegExp(`\\b${dead}\\b`).test(importBlock), `agui 死导入 ${dead} 应已清`)
  }
  assert.match(src, /export \{ flattenContent \}/, "uuid 外部零引用，不再导出")
  assert.equal(C.MAX_UPSTREAM_TOOLS, 64, "常量本身保留（test.mjs 断言值）")
})
