// 第四轮全面自检（0.2.39）回归测试 —— index.mjs / credential.mjs 修复面
// 全 mock、零真实上游请求、零扣费。globalThis 缓存/注入 fetch/WAF 用后必还原。
// 覆盖：① 200 错误信封/空信封 ② createSession 超时/429 口径 ③ usage/action 严格数值
//       ④ checkin 脱敏+items 守卫 ⑤ refresh 全清缓存 ⑥ 未登录 models fellBack
//       ⑦ 共享单飞取消不连带搭车方 ⑧ 只读面 WAF 记账 ⑨ 纠偏回放保上下文 ⑩ parseMb code 收口
//       ⑪ credsOf 空 token: ⑫ verifyToken accountId 归一
import { test } from "node:test"
import assert from "node:assert/strict"
import * as C from "./src/constants.mjs"
import * as E from "./src/errors.mjs"
import { parseMb, credsOf, verifyToken } from "./src/credential.mjs"
import { resetWafForTest } from "./src/waf.mjs"
import { MusicBuddyPlugin, _internal } from "./index.mjs"

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } })
const html = (text, status = 200) =>
  new Response(text, { status, headers: { "content-type": "text/html" } })
const WAF_PAGE = '<!DOCTYPE html><html><head><script src="https://waf.tencent.com/501page.html"></script></head><body>blocked</body></html>'
const sseRes = (evs) => new Response(evs.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } })
const AUTH = (token = "tok", accountId = "1") => async () => ({ access: `token:${token}`, metadata: { token, accountId } })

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
const chatBody = (messages, extra = {}) => JSON.stringify({ model: "m", stream: false, messages, ...extra })
const loaderFor = async (token = "tok", accountId = "1") => {
  const p = await MusicBuddyPlugin({})
  return { p, loader: await p.auth.loader(AUTH(token, accountId)) }
}

// ─── ① HTTP 200 错误信封 / 空信封不许当正文透传（A1 新形状）─────────────────
test("r4-1: 200 + {error:{code:rate_limited}} → 429 + Retry-After + 脱敏，不当回答", async () => {
  _internal.threadCache.clear()
  const SECRET = "tok_long_secret_123"
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t1" } })
    return json({ error: { code: "rate_limited", message: `too many; token=${SECRET}`, type: "error" } })
  }, async () => {
    const { loader } = await loaderFor(SECRET)
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.equal(r.status, 429)
    assert.equal(r.headers.get("retry-after"), "60")
    const doc = await r.json()
    assert.equal(doc.error.code, E.CODES.rateLimited)
    assert.ok(!doc.error.message.includes(SECRET), "错误内回显的 token 必须脱敏")
  })))
})

test("r4-1: 200 + {} 空信封 → 502 非预期内容，不当回答", async () => {
  _internal.threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: "t1" } })
    return json({})
  }, async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.equal(r.status, 502)
    const doc = await r.json()
    assert.equal(doc.error.code, E.CODES.upstreamError)
  })))
})

// ─── ② createSession 超时/429 不再吞成 502 ──────────────────────────────────
test("r4-2: createSession 超时 → 504 upstream_timeout（不是 502）", async () => {
  _internal.threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    if (String(url).includes("/sessions/create")) { const e = new Error("create timed out"); e.name = "TimeoutError"; throw e }
    return json({})
  }, async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.equal(r.status, 504)
    const doc = await r.json()
    assert.equal(doc.error.code, E.CODES.upstreamTimeout)
  })))
})

test("r4-2: createSession HTTP 429 → 429 + Retry-After（不是 502）", async () => {
  _internal.threadCache.clear()
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url) => {
    if (String(url).includes("/sessions/create")) return json({ code: "busy", success: false }, 429, { "retry-after": "12" })
    return json({})
  }, async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", { method: "POST", body: chatBody([{ role: "user", content: "今天天气如何" }]) })
    assert.equal(r.status, 429)
    assert.equal(r.headers.get("retry-after"), "12")
    const doc = await r.json()
    assert.equal(doc.error.code, E.CODES.rateLimited)
  })))
})

// ─── ③ usage 严格数值：""/false/[]/true 不编造「0 积分」─────────────────────
const usageMock = (avail) => async (url) => {
  const u = String(url)
  if (u.includes("/points/current")) return json({ code: "0", data: { availablePoints: avail } })
  if (u.includes("/user/info")) return json({ code: "0", data: { vipName: "免费版" } })
  if (u.includes("/points/consumptions")) return json({ code: "0", data: { items: [] } })
  if (u.includes("/points/expirations")) return json({ code: "0", data: {} })
  return json({ code: "0", data: {} })
}
for (const bad of ["", "  ", false, [], true]) {
  test(`r4-3: usage availablePoints=${JSON.stringify(bad)} → 不编造余额/耗尽窗口`, async () => {
    await withWaf(() => withInjectedFetch(usageMock(bad), async () => {
      const p = await MusicBuddyPlugin({})
      const out = await p.auth.usage(AUTH(), "musicbuddy", { asked: true })
      assert.equal(out.balance, "", "上游没报余额就不写顶层 balance")
      assert.ok(!out.windows.some((w) => /剩余 0\b/.test(w.display ?? "") && w.name === "积分余额" && w.balance === 0), "不得编造「剩余 0」")
      assert.ok(!out.windows.some((w) => w.name === "今日消耗" && w.used >= 98), "不得编造 used=100 误判耗尽")
    }))
  })
}
test("r4-3: usage availablePoints=100 → 正常报「100 积分」", async () => {
  await withWaf(() => withInjectedFetch(usageMock(100), async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.usage(AUTH(), "musicbuddy", { asked: true })
    assert.equal(out.balance, "100 积分")
  }))
})

// ─── ④ action points 严格数值：不编「共 0 条 / 增加 0 / NaN」─────────────────
test("r4-4: points 缺 total/delta → 不编「共 0 条」「增加 0」", async () => {
  await withWaf(() => withInjectedFetch(async (url) => {
    if (String(url).includes("/points/consumptions")) return json({ code: "0", data: { items: [{ title: "对话", occurredTime: "2026-12-12 10:00:00" }] } })
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.action(AUTH(), "musicbuddy", { id: "points" })
    assert.ok(!out.message.includes("共 0 条"), "total 缺失不编「共 0 条」")
    assert.ok(!out.message.includes("增加 0"), "delta 缺失不编「增加 0」")
    assert.ok(out.message.includes("数额上游未报"))
  }))
})
test("r4-4: points delta=\"abc\" → 不出 NaN", async () => {
  await withWaf(() => withInjectedFetch(async (url) => {
    if (String(url).includes("/points/consumptions")) return json({ code: "0", data: { total: 3, items: [{ title: "对话", pointDelta: "abc" }] } })
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.action(AUTH(), "musicbuddy", { id: "points" })
    assert.ok(!out.message.includes("NaN"))
    assert.ok(out.message.includes("共 3 条"))
  }))
})

// ─── ⑤ checkin 脱敏 + items 非数组守卫 ──────────────────────────────────────
test("r4-5: checkin bootstrap 失败 message 回显 token → 脱敏", async () => {
  const SECRET = "mbtok_R4_SECRET_9f8e7d6c5b4a3210"
  await withWaf(() => withInjectedFetch(async (url) => {
    const u = String(url)
    if (u.includes("/points/consumptions")) return json({ code: "0", data: { items: [] } })
    if (u.includes("/session/bootstrap")) return json({ code: "050001", success: false, message: `请求被拒：tme-header-token=${SECRET} 无效` })
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.checkin(AUTH(SECRET), "musicbuddy", {})
    assert.equal(out.outcome, "failed")
    assert.ok(!out.message.includes(SECRET), "签到失败文案不得含完整 token")
  }))
})
test("r4-5: checkin 流水 items 非数组 → queryFailed，不抛裸 TypeError", async () => {
  await withWaf(() => withInjectedFetch(async (url) => {
    if (String(url).includes("/points/consumptions")) return json({ code: "0", data: { items: { a: 1 } } })
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.checkin(AUTH(), "musicbuddy", {})
    assert.equal(out.outcome, "failed")
    assert.ok(!/is not a function/.test(out.message), "不得把裸英文 TypeError 进卡片")
  }))
})

// ─── ⑥ refresh 全清四缓存（与 forgetAccount 同口径）─────────────────────────
test("r4-6: refresh 清 thread/model/usage/daily 四缓存 + bump 代际", async () => {
  const acc = "999001"
  const tc = globalThis.__mbThreadCache, mc = globalThis.__mbModelCache, uc = globalThis.__mbUsageCache, dc = globalThis.__mbDailyCache, ep = globalThis.__mbAuthEpoch
  tc.set(`${acc}\u0000s`, { threadId: "t", at: Date.now() })
  mc.set(`${acc}|abcdefgh`, { at: Date.now(), models: {} })
  uc.set(acc, { at: Date.now(), ttl: 30000, value: {} })
  dc.set(`daily|${acc}`, { at: Date.now(), value: {} })
  ep.set(acc, 5)
  try {
    const p = await MusicBuddyPlugin({})
    await p.auth.refresh({ access: `token:tok`, metadata: { token: "tok", accountId: acc } })
    assert.ok(![...tc.keys()].some((k) => k.startsWith(`${acc}\u0000`)), "thread 清")
    assert.ok(![...mc.keys()].some((k) => k.startsWith(`${acc}|`)), "model 清")
    assert.ok(!uc.has(acc), "usage 清")
    assert.ok(!dc.has(`daily|${acc}`), "daily 清")
    assert.equal(ep.get(acc), 6, "代际 +1")
  } finally {
    tc.delete(`${acc}\u0000s`); mc.delete(`${acc}|abcdefgh`); uc.delete(acc); dc.delete(`daily|${acc}`); ep.delete(acc)
  }
})

// ─── ⑦ 未登录 models：given 优先 + fellBack 标记 ────────────────────────────
test("r4-7: 未登录 models 交回 given.models 且带 fellBack 标记", async () => {
  const p = await MusicBuddyPlugin({})
  const given = { models: { "m-old": { id: "m-old" } } }
  const out = await p.provider.models(given, { auth: { access: "token:", metadata: {} } })
  assert.equal(out, given.models, "原样交回 given.models")
  assert.equal(out[Symbol.for("magpie.fellBack")], true)
  assert.ok(out[Symbol.for("magpie.fellBackWhy")])
})

// ─── ⑧ 共享单飞：首调用方取消不连带搭车方（0.2.45 AC8 语义）─────────────────
// 旧版把首 caller.signal 带进上游，取消 ⇒ 上游 reject ⇒ 钉「不缓存失败」。
// 0.2.45 起 pending 不带任何调用方 signal：首 caller 中途取消只结束自己的等待，
// 共享请求继续，第二 caller 搭车拿成功，上游只打一次，缓存记成功。
test("r4-8: usage 首调用方中途取消 → 搭车方共享成功（上游延迟健康，只打一次）", async () => {
  let calls = 0, release
  const gate = new Promise((r) => { release = r })
  const mock = async (url) => {
    const u = String(url)
    if (u.includes("/points/current")) {
      calls++
      await gate   // 上游延迟但健康：不 reject，等放行后正常返回
      return json({ code: "0", data: { availablePoints: 100 } })
    }
    if (u.includes("/user/info")) return json({ code: "0", data: { vipName: "免费版" } })
    return json({ code: "0", data: { items: [] } })
  }
  const key = `777001|${"tokcancel".slice(-8)}`
  await withWaf(() => withInjectedFetch(mock, async () => {
    const p = await MusicBuddyPlugin({})
    const ac = new AbortController()
    const first = p.auth.usage(AUTH("tokcancel", "777001"), "musicbuddy", { signal: ac.signal })
    await new Promise((r) => setTimeout(r, 10))
    const second = p.auth.usage(AUTH("tokcancel", "777001"), "musicbuddy", {})
    ac.abort()
    const f = await first
    assert.ok(f.error, "取消的调用方拿到取消错误")
    assert.match(String(f.error), /取消/)
    release()
    const s = await second
    assert.equal(s.balance, "100 积分", "搭车方共享成功，不被首调用方取消连带")
    assert.equal(calls, 1, "共享单飞：上游只打一次")
    assert.equal(globalThis.__mbUsageCache.get(key)?.value?.balance, "100 积分", "缓存记的是共享成功，不是取消失败")
  }))
  globalThis.__mbUsageCache.delete(key)
  globalThis.__mbDailyCache.delete(`daily|${key}`)
})

test("r4-8b: usage 所有调用方都取消 → 真正中止上游子请求，不缓存取消失败", async () => {
  let aborted = false
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.includes("/points/current")) {
      return new Promise((resolve, reject) => {
        const onAbort = () => { aborted = true; reject(new DOMException("aborted", "AbortError")) }
        if (init.signal?.aborted) onAbort()
        else init.signal?.addEventListener("abort", onAbort, { once: true })
      })
    }
    return json({ code: "0", data: {} })
  }
  const key = `777003|${"tokallcancel".slice(-8)}`
  await withWaf(() => withInjectedFetch(mock, async () => {
    const p = await MusicBuddyPlugin({})
    const ac = new AbortController()
    const first = p.auth.usage(AUTH("tokallcancel", "777003"), "musicbuddy", { signal: ac.signal })
    await new Promise((r) => setTimeout(r, 10))
    ac.abort()
    const f = await first
    assert.match(String(f.error), /取消/)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(aborted, true, "最后一个等待方取消后必须 abort 上游 fetch")
    assert.equal(globalThis.__mbUsageCache.get(key)?.value?.error, undefined, "取消不得写成失败缓存")
  }))
  globalThis.__mbUsageCache.delete(key)
})

// ─── ⑨ 只读面 WAF 守卫：风控页命中余额端点记冷却 ────────────────────────────
test("r4-9: usage 余额端点回 WAF 页 → 记冷却 + 说人话（不报通用 code 错误）", async () => {
  await withWaf(async (w) => withInjectedFetch(async (url) => {
    if (String(url).includes("/points/current")) return html(WAF_PAGE, 501)
    return json({ code: "0", data: {} })
  }, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.usage(AUTH("tokwaf", "777002"), "musicbuddy", {})
    assert.ok(/风控|WAF/.test(out.error), "应说人话而非通用 code 错误")
    assert.ok(w.until > Date.now(), "必须记冷却（旧版只读面不记账）")
  }))
  globalThis.__mbUsageCache.delete(`777002|${"tokwaf".slice(-8)}`)
  globalThis.__mbDailyCache.delete(`daily|777002|${"tokwaf".slice(-8)}`)
})

// ─── ⑩ 纠偏换 thread 回放历史，动作重绑不丢上下文 ───────────────────────────
test("r4-10: 能力否认纠偏新 thread 回放早期上下文（动作重绑不失忆）", async () => {
  _internal.threadCache.clear()
  const tools = [{ type: "function", function: { name: "read", description: "读文件", parameters: { type: "object", properties: { file_path: { type: "string" } } } } }]
  let chatCalls = 0
  let correctionBody = null
  const denial = sseRes([
    { type: "TEXT_MESSAGE_CONTENT", delta: "我是 MusicBuddy，我没有本机文件操作能力" },
    { type: "RUN_FINISHED" },
  ])
  const action = sseRes([
    { type: "TEXT_MESSAGE_CONTENT", delta: '{"tool":"read","args":{"file_path":"D:\\\\a.md"}}' },
    { type: "RUN_FINISHED" },
  ])
  await withWaf(() => withInjectedFetch(undefined, () => withGlobalFetch(async (url, init = {}) => {
    const u = String(url)
    if (u.includes("/sessions/create")) return json({ code: "0", ok: true, session: { id: chatCalls === 0 ? "th-1" : "th-2" } })
    if (u.includes("/api/agui/chat")) {
      chatCalls++
      if (chatCalls === 1) return denial
      correctionBody = JSON.parse(init.body)
      return action
    }
    return json({})
  }, async () => {
    const { loader } = await loaderFor()
    const r = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      body: chatBody([
        { role: "user", content: "记住项目代号 SECRET-PROJECT-ALPHA" },
        { role: "assistant", content: "好的，记住了。" },
        { role: "user", content: "解释一下什么是递归算法" },
      ], { tools }),
    })
    assert.equal(r.status, 200)
    assert.ok(correctionBody, "应触发纠偏重试")
    const sent = correctionBody.messages[0].content
    assert.ok(sent.includes("SECRET-PROJECT-ALPHA"), "纠偏新 thread 必须回放早期项目上下文")
    assert.ok(sent.includes("系统纠偏"), "纠偏指令保留")
  })))
})

// ─── ⑪ parseMb code 收口：token 回显/超长 code → unknown ────────────────────
test("r4-11: parseMb code 回显 token → unknown（不内插进 reason）", async () => {
  const SECRET = "mbtok_R4_SECRET_9f8e7d6c5b4a3210"
  const p = await parseMb(json({ code: SECRET, success: false, message: "x" }))
  assert.equal(p.code, "unknown")
  assert.ok(!p.code.includes(SECRET))
})
test("r4-11: parseMb 5000 字 code → unknown（截断收口）", async () => {
  const p = await parseMb(json({ code: "a".repeat(5000), success: false }))
  assert.equal(p.code, "unknown")
})
test("r4-11: parseMb 正常短码保留（0/200/success/ok/空）", async () => {
  for (const c of ["0", "200", "success", "ok", ""]) {
    const p = await parseMb(json({ code: c, success: c !== "" ? undefined : undefined, ok: true }))
    assert.equal(p.code, c)
  }
})

// ─── ⑫ credsOf 空 token: 前缀不当 token ─────────────────────────────────────
test("r4-12: credsOf access=\"token:\" → 无 token（不绕过未登录守卫）", () => {
  assert.equal(credsOf({ access: "token:" }).token, "")
  assert.equal(credsOf({ access: "token:  " }).token, "")
  assert.equal(credsOf({ access: "token:real" }).token, "real")
})

// ─── ⑬ verifyToken 显式 accountId \D 归一 ───────────────────────────────────
test("r4-13: verifyToken accountId=\"42abc\" → 归一成 42", async () => {
  const mock = async (url) => {
    const u = String(url)
    if (u.includes("/user/info")) return json({ code: "0", data: { singerInfo: { id: "u1", name: "n" } } })
    if (u.includes("/points/current")) return json({ code: "0", data: { availablePoints: 1 } })
    return json({ code: "0", data: {} })
  }
  const out = await verifyToken("tok", "42abc", mock)
  assert.equal(out.ok, true)
  assert.equal(out.creds.accountId, "42")
})
