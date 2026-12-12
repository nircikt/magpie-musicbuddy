// R8 usage/checkin 永久行为回归（0.2.45）—— node --test test-r8-usage.mjs
// 全 mock、零真实上游请求、零扣费。globalThis 缓存/注入 fetch/WAF 用后必还原。
// 钉死的行为（不随实现细节漂移）：
//   ① 同账号换 token：usage/daily 键带 token 代际（acc|tokenLast8 / daily|acc|tokenLast8），
//      新 token 不吃旧 token 的余额/消耗，旧代缓存也不被误顶掉
//   ② 共享 pending 不带调用方 signal：首 caller 中途取消只结束自己的等待，
//      搭车方共享成功，上游只打一次，缓存记成功不记取消
//   ③ 干净成功省略 signIn（宿主靠干净读取清 lapsed）；失败/取消保持 kept
//   ④ cardActions 能力位属于调用方宿主：共享缓存不存 actions，forCaller 按各实例
//      能力位补入 —— 同 key false→true→false 命中缓存也各拿各的
//   ⑤ checkin 取消（含非 AbortError 的取消竞态）绝不报 done，failed 文案可重试
//   ⑥ refresh/forgetAccount 按账号前缀全清 usage/daily 的所有 token 代际键
import { test } from "node:test"
import assert from "node:assert/strict"
import { resetWafForTest } from "./src/waf.mjs"
import { MusicBuddyPlugin } from "./index.mjs"

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...{} } })
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms))
const AUTH = (token, accountId) => async () => ({ access: `token:${token}`, metadata: { token, accountId } })
// 北京日界（Date.now()+8h 取 UTC 日期），与 src/daily-usage.mjs isToday 同口径，与本机 TZ 无关
const todayStamp = () => `${new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)} 10:00:00`
const suf = (t) => String(t).slice(-8)

async function withInjectedFetch(mock, fn) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "__mbFetchImpl")
  const prev = globalThis.__mbFetchImpl
  if (mock === undefined) delete globalThis.__mbFetchImpl
  else globalThis.__mbFetchImpl = mock
  try { return await fn() } finally { if (had) globalThis.__mbFetchImpl = prev; else delete globalThis.__mbFetchImpl }
}
async function withWaf(fn) {
  const w = globalThis.__mbWaf
  const snap = { hits: w.hits, until: w.until }
  resetWafForTest()
  try { return await fn(w) } finally { w.hits = snap.hits; w.until = snap.until }
}
const uc = () => globalThis.__mbUsageCache
const dc = () => globalThis.__mbDailyCache

// ─── ① 同账号换 token：usage/daily 代际隔离 ──────────────────────────────────
test("r8-u1: 同账号换 token 隔离 usage/daily —— 新 token 不吃旧余额/旧消耗，旧代不被顶掉", async () => {
  const acc = "880001", oldTok = "r8oldtok1111AAAA", newTok = "r8newtok2222BBBB"
  const oldKey = `${acc}|${suf(oldTok)}`, newKey = `${acc}|${suf(newTok)}`
  const oldDaily = `daily|${acc}|${suf(oldTok)}`, newDaily = `daily|${acc}|${suf(newTok)}`
  uc().delete(oldKey); uc().delete(newKey); dc().delete(oldDaily); dc().delete(newDaily)
  let pointsCalls = 0
  const stamp = todayStamp()
  const mock = async (url, init = {}) => {
    const u = String(url)
    const tok = init?.headers?.["tme-header-token"] ?? ""
    if (u.includes("/points/current")) {
      pointsCalls++
      return json({ code: "0", data: { availablePoints: tok === oldTok ? 111 : 222 } })
    }
    if (u.includes("/points/consumptions")) {
      const spent = tok === oldTok ? 30 : 5
      return json({ code: "0", data: { items: [{ title: "创作", entryType: "DEDUCTION", pointDelta: -spent, occurredTime: stamp }] } })
    }
    if (u.includes("/user/info")) return json({ code: "0", data: { vipName: "免费版" } })
    return json({ code: "0", data: {} })
  }
  try {
    await withWaf(() => withInjectedFetch(mock, async () => {
      const p = await MusicBuddyPlugin({})
      // 旧 token 先读：111 积分 / 今日消耗 30
      const uOld = await p.auth.usage(AUTH(oldTok, acc))
      assert.equal(uOld.balance, "111 积分")
      assert.equal(uOld.windows[0].name, "今日消耗")
      assert.equal(uOld.windows[0].amount, 30)
      // 不重登、不清缓存，直接换 token：必须打上游拿 222 / 消耗 5，不吃旧代
      const uNew = await p.auth.usage(AUTH(newTok, acc))
      assert.equal(uNew.balance, "222 积分", "新 token 不得吃旧 token 的余额缓存")
      assert.equal(uNew.windows[0].amount, 5, "新 token 不得吃旧 token 的今日消耗")
      assert.equal(pointsCalls, 2, "两代 token 各打一次上游")
      // 两代缓存并存互不顶掉
      assert.equal(uc().get(oldKey)?.value?.balance, "111 积分")
      assert.equal(uc().get(newKey)?.value?.balance, "222 积分")
      assert.equal(dc().get(oldDaily)?.value?.spent, 30)
      assert.equal(dc().get(newDaily)?.value?.spent, 5)
      // TTL 内回读旧 token：吃自己那代的缓存，不再打上游
      const again = await p.auth.usage(AUTH(oldTok, acc))
      assert.equal(again.balance, "111 积分")
      assert.equal(pointsCalls, 2, "旧代缓存命中，不重复打上游")
    }))
  } finally {
    uc().delete(oldKey); uc().delete(newKey); dc().delete(oldDaily); dc().delete(newDaily)
  }
})

// ─── ② 首 caller 取消不害搭车者 ──────────────────────────────────────────────
test("r8-u2: 首 caller 中途取消不害搭车者 —— 共享成功、上游一次、缓存记成功、后来者吃缓存", async () => {
  const acc = "880002", tok = "r8ridecancel3333CCCC"
  const key = `${acc}|${suf(tok)}`, dailyKey = `daily|${acc}|${suf(tok)}`
  uc().delete(key); dc().delete(dailyKey)
  let calls = 0, release
  const gate = new Promise((r) => { release = r })
  const mock = async (url) => {
    const u = String(url)
    if (u.includes("/points/current")) { calls++; await gate; return json({ code: "0", data: { availablePoints: 100 } }) }
    if (u.includes("/user/info")) return json({ code: "0", data: { vipName: "免费版" } })
    return json({ code: "0", data: { items: [] } })
  }
  try {
    await withWaf(() => withInjectedFetch(mock, async () => {
      const p = await MusicBuddyPlugin({})
      const ac = new AbortController()
      const first = p.auth.usage(AUTH(tok, acc), "musicbuddy", { signal: ac.signal })
      await tick()
      assert.ok(uc().get(key)?.pending, "在途 pending 已登记")
      const second = p.auth.usage(AUTH(tok, acc), "musicbuddy", {})
      ac.abort()
      const f = await first
      assert.ok(f.error, "取消的调用方拿到错误")
      assert.match(String(f.error), /取消/)
      assert.equal(f.signIn, "kept", "取消不是登录失效")
      release()
      const s = await second
      assert.equal(s.balance, "100 积分", "搭车方共享成功，不被首 caller 取消连带")
      assert.equal(calls, 1, "共享单飞：上游只打一次")
      assert.equal(uc().get(key)?.value?.balance, "100 积分", "缓存记共享成功，不记取消失败")
      // TTL 内的后来者直接吃成功缓存
      const third = await p.auth.usage(AUTH(tok, acc), "musicbuddy", {})
      assert.equal(third.balance, "100 积分")
      assert.equal(calls, 1, "后来者吃缓存，不再打上游")
    }))
  } finally {
    uc().delete(key); dc().delete(dailyKey)
  }
})

// ─── ③ 干净成功省略 signIn；失败/取消保持 kept ───────────────────────────────
test("r8-u3: 干净成功省略 signIn（清 lapsed）；失败与取消保持 kept", async () => {
  const acc = "880003", tok = "r8signin4444DDDD"
  const key = `${acc}|${suf(tok)}`, dailyKey = `daily|${acc}|${suf(tok)}`
  uc().delete(key); dc().delete(dailyKey)
  let boom = false
  const mock = async (url) => {
    const u = String(url)
    if (u.includes("/points/current")) {
      if (boom) throw new Error("上游抖动")
      return json({ code: "0", data: { availablePoints: 7 } })
    }
    if (u.includes("/user/info")) return json({ code: "0", data: { vipName: "免费版" } })
    return json({ code: "0", data: { items: [] } })
  }
  try {
    await withWaf(() => withInjectedFetch(mock, async () => {
      const p = await MusicBuddyPlugin({})
      const ok = await p.auth.usage(AUTH(tok, acc))
      assert.equal(ok.balance, "7 积分")
      assert.equal(ok.signIn, undefined, "干净成功不得带 signIn")
      assert.equal(Object.hasOwn(ok, "signIn"), false, "成功 reading 连 signIn 键都不声明（宿主靠干净读取清 lapsed）")
      assert.equal(Object.hasOwn(uc().get(key)?.value ?? {}, "signIn"), false, "共享缓存里的成功值同样不带 signIn")
      // 失败：kept（风控/抖动不是登录失效）
      boom = true
      const bad = await p.auth.usage(AUTH(tok, acc), "musicbuddy", { asked: true })
      assert.match(String(bad.error), /额度读取失败/)
      assert.equal(bad.signIn, "kept")
      // 取消：kept
      const ac = new AbortController(); ac.abort()
      const cancelled = await p.auth.usage(AUTH(tok, acc), "musicbuddy", { signal: ac.signal })
      assert.match(String(cancelled.error), /取消/)
      assert.equal(cancelled.signIn, "kept")
    }))
  } finally {
    uc().delete(key); dc().delete(dailyKey)
  }
})

// ─── ④ cardActions 能力位按调用方：同 key false→true→false 缓存命中各拿各的 ──
test("r8-u4: cardActions 按调用方能力位 —— 同 key false→true→false 在途/缓存命中都各拿各的", async () => {
  const acc = "880004", tok = "r8actions5555EEEE"
  const key = `${acc}|${suf(tok)}`, dailyKey = `daily|${acc}|${suf(tok)}`
  uc().delete(key); dc().delete(dailyKey)
  let calls = 0, release
  const gate = new Promise((r) => { release = r })
  const mock = async (url) => {
    const u = String(url)
    if (u.includes("/points/current")) { calls++; await gate; return json({ code: "0", data: { availablePoints: 50 } }) }
    if (u.includes("/user/info")) return json({ code: "0", data: { vipName: "免费版" } })
    return json({ code: "0", data: { items: [] } })
  }
  const IDS = ["points", "hotspot", "works", "referral-claim"]
  try {
    await withWaf(() => withInjectedFetch(mock, async () => {
      // 三个实例共享 globalThis 缓存（陷阱 #90 口径），能力位各不同
      const pF = await MusicBuddyPlugin({ magpie: { cardActions: false } })
      const pT = await MusicBuddyPlugin({ magpie: { cardActions: true } })
      const pD = await MusicBuddyPlugin({})   // 缺省：未声明能力
      const auth = AUTH(tok, acc)
      // 在途搭车阶段：false 发起，true / 缺省搭车
      const rF = pF.auth.usage(auth)
      await tick()
      const rT = pT.auth.usage(auth)
      const rD = pD.auth.usage(auth)
      release()
      const [f, t, d] = await Promise.all([rF, rT, rD])
      assert.equal(calls, 1, "三实例共享单飞")
      assert.equal(f.balance, "50 积分")
      assert.equal(f.actions, undefined, "cardActions=false 不声明按钮")
      assert.equal(d.actions, undefined, "缺省能力位不声明按钮")
      assert.deepEqual(t.actions?.map((a) => a.id), IDS, "cardActions=true 拿到恰好 4 个按钮")
      for (const a of t.actions) assert.equal(typeof a.label, "string")
      // 共享缓存不得存调用方能力（否则 actions 随首实例固化）
      assert.equal(Object.hasOwn(uc().get(key)?.value ?? {}, "actions"), false, "共享缓存值不带 actions")
      // 缓存命中阶段：同 key true→false→缺省，各拿各的，不再打上游
      const t2 = await pT.auth.usage(auth)
      assert.deepEqual(t2.actions?.map((a) => a.id), IDS, "缓存命中：true 实例仍拿到按钮")
      const f2 = await pF.auth.usage(auth)
      assert.equal(f2.actions, undefined, "缓存命中：false 实例不被首实例固化出按钮")
      const d2 = await pD.auth.usage(auth)
      assert.equal(d2.actions, undefined, "缓存命中：缺省实例不声明按钮")
      assert.equal(calls, 1, "缓存命中阶段零上游")
    }))
  } finally {
    uc().delete(key); dc().delete(dailyKey)
  }
})

// ─── ⑤ checkin 取消不报 done（含非 AbortError 的取消竞态）────────────────────
test("r8-u5: checkin 预先取消 → failed 可重试文案，零上游", async () => {
  const acc = "880005", tok = "r8checkin6666FFFF"
  let calls = 0
  const mock = async () => { calls++; return json({ code: "0", data: { items: [] } }) }
  await withWaf(() => withInjectedFetch(mock, async () => {
    const p = await MusicBuddyPlugin({})
    const ac = new AbortController(); ac.abort()
    const out = await p.auth.checkin(AUTH(tok, acc), "musicbuddy", { signal: ac.signal })
    assert.equal(out.outcome, "failed", "取消绝不报 done")
    assert.match(out.message, /已取消/)
    assert.match(out.message, /可再次查询积分流水/, "取消文案需要可重试指引")
    assert.equal(calls, 0, "预先取消一个字节都不打上游")
  }))
})

test("r8-u5: checkin 在途取消 + 上游抛非 AbortError → 仍按取消收口，不报 done 不报通用失败", async () => {
  const acc = "880005", tok = "r8checkin6666FFFF"
  let bootStarted = false, releaseBoot
  const bootGate = new Promise((r) => { releaseBoot = r })
  const mock = async (url) => {
    const u = String(url)
    if (u.includes("/points/consumptions")) return json({ code: "0", data: { items: [] } })
    if (u.includes("/session/bootstrap")) {
      bootStarted = true
      await bootGate
      // 取消竞态：signal 已 abort，但上游 reject 的是普通网络错误（非 AbortError）
      throw new Error("socket hang up")
    }
    return json({ code: "0", data: {} })
  }
  await withWaf(() => withInjectedFetch(mock, async () => {
    const p = await MusicBuddyPlugin({})
    const ac = new AbortController()
    const ci = p.auth.checkin(AUTH(tok, acc), "musicbuddy", { signal: ac.signal })
    for (let i = 0; i < 400 && !bootStarted; i++) await tick(5)
    assert.ok(bootStarted, "bootstrap 应已在途")
    ac.abort()
    releaseBoot()
    const out = await ci
    assert.equal(out.outcome, "failed", "取消绝不报 done")
    assert.match(out.message, /已取消/, "非 AbortError 的取消也按取消收口（catch 认 signal.aborted）")
    assert.match(out.message, /可再次查询积分流水/)
    assert.ok(!/自动签到失败/.test(out.message), "取消不得误报通用失败文案")
  }))
})

test("r8-u5: checkin 未取消时普通网络错误仍报通用失败（取消判定不误伤）", async () => {
  const acc = "880005", tok = "r8checkin6666FFFF"
  const mock = async (url) => {
    const u = String(url)
    if (u.includes("/points/consumptions")) return json({ code: "0", data: { items: [] } })
    if (u.includes("/session/bootstrap")) throw new Error("socket hang up")
    return json({ code: "0", data: {} })
  }
  await withWaf(() => withInjectedFetch(mock, async () => {
    const p = await MusicBuddyPlugin({})
    const out = await p.auth.checkin(AUTH(tok, acc), "musicbuddy", {})
    assert.equal(out.outcome, "failed")
    assert.match(out.message, /自动签到失败/)
    assert.match(out.message, /socket hang up/)
    assert.ok(!/已取消/.test(out.message), "未取消不得误报取消文案")
  }))
})

// ─── ⑥ refresh 按账号前缀全清 usage/daily 所有 token 代际键 ──────────────────
test("r8-u6: refresh 全清该账号 usage/daily 的所有 token 代际键（含旧格式裸键），他账号不误删", async () => {
  const acc = "880006", other = "880007"
  const ep = globalThis.__mbAuthEpoch
  const keysU = [`${acc}|aaaa1111`, `${acc}|bbbb2222`, acc, `${other}|cccc3333`]
  const keysD = [`daily|${acc}|aaaa1111`, `daily|${acc}|bbbb2222`, `daily|${acc}`, `daily|${other}|cccc3333`]
  for (const k of keysU) uc().set(k, { at: Date.now(), ttl: 30000, value: {} })
  for (const k of keysD) dc().set(k, { at: Date.now(), value: { spent: 1 } })
  try {
    await withWaf(() => withInjectedFetch(async () => json({ code: "0", data: {} }), async () => {
      const p = await MusicBuddyPlugin({})
      await p.auth.refresh({ access: "token:r8refresh7777GGGG", metadata: { token: "r8refresh7777GGGG", accountId: acc } })
      for (const k of keysU.slice(0, 3)) assert.equal(uc().has(k), false, `usage 键 ${k} 应被清`)
      for (const k of keysD.slice(0, 3)) assert.equal(dc().has(k), false, `daily 键 ${k} 应被清`)
      assert.equal(uc().has(`${other}|cccc3333`), true, "他账号 usage 键不误删")
      assert.equal(dc().has(`daily|${other}|cccc3333`), true, "他账号 daily 键不误删")
    }))
  } finally {
    for (const k of keysU) uc().delete(k)
    for (const k of keysD) dc().delete(k)
    ep.delete(acc)
  }
})