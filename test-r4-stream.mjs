// 第四轮（0.2.39）流式/计费/取消穿透回归：node --test test-r4-stream.mjs
// 全 mock、零真实上游请求、零付费。直接 import 真实源码（不重抄表达式）。
// 覆盖：
//   ① num / chargedPointsOf 严格数值矩阵（null/bool/""/[]/[5] 不编造）
//   ② preferBilling 状态机（settled 终态不可回退、同态取新、pending 不入账）
//   ③ post-FIN JSON/流式 parity（晚到 error/content 不翻转成功轮，settled 吸收）
//   ④ 取消穿透：parseAguiSSE 接 signal、translate 内部 AbortController、
//      下游 cancel / peek replay cancel 立即释放上游（不等 45s 看门狗）
//   ⑤ audio pre-FIN 断流产品守卫（taskId/confirmation 保留，无产品仍失败，取消 499）
//   ⑥ 工具结果尾部优先 / system cap / createSession 超时与 429 边界
import { test } from "node:test"
import assert from "node:assert/strict"
import { getEventListeners } from "node:events"
import * as C from "./src/constants.mjs"
import {
  parseAguiSSE, translateAguiStream, translateAguiJson, peekAguiStream,
  openaiToAgui, chargedPointsOf, billingSnapshot, createSession,
} from "./src/agui.mjs"
import { handleAudioSpeech } from "./src/audio.mjs"

const enc = new TextEncoder()
const frame = (ev) => enc.encode(`data: ${JSON.stringify(ev)}\n\n`)
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } })

/** SSE Response：pull 式逐帧供给，供完后 close（或 error 模拟断流）。
 *  ⚠ 必须 pull 式：start 里 enqueue 后立刻 c.error() 会按 WHATWG 规范 ResetQueue，
 *  已入队帧被丢弃 —— 断流前的产品帧（taskId/确认卡）根本读不到，守卫测了个寂寞。 */
const sseRes = (events, { error = null } = {}) => {
  const queue = events.map(frame)
  return new Response(new ReadableStream({
    pull(c) {
      if (queue.length) { c.enqueue(queue.shift()); return }
      if (error) c.error(error)
      else c.close()
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** pull 式挂死流：逐帧供给，供完后 pull 永不 settle（模拟上游挂死，绝不 close）。
 *  cancel 计数证明上游连接被真正释放（X11：cancel 传播测试用 pull 式不 close 流）。 */
const hangStream = (frames, state = { canceled: 0 }) => {
  const queue = [...frames]
  const stream = new ReadableStream({
    pull(c) { if (queue.length) c.enqueue(queue.shift()) },
    cancel() { state.canceled++ },
  })
  return { resp: new Response(stream), state }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 轮询等待条件成立（默认 1.5s 上限；取消穿透必须远快于 45s 看门狗） */
async function until(cond, ms = 1500, label = "条件未成立") {
  const deadline = Date.now() + ms
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await sleep(10)
  }
}

/** 看门狗竞速：挂死路径若回归（等满 45s）会在 2.5s 处失败而不是拖死测试 */
const withRace = (p, ms = 2500, label = "操作挂死") => {
  let timer
  return Promise.race([
    p,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`看门狗：${label}`)), ms) }),
  ]).finally(() => clearTimeout(timer))
}

const CONTENT = (delta, messageId = "m1") => ({ type: "TEXT_MESSAGE_CONTENT", messageId, delta })
const FIN = { type: "RUN_FINISHED" }
const bill = (chargedPoints, status, updatedAt) => ({
  type: "CUSTOM", name: "musicbuddy.run_billing_summary",
  value: { chargedPoints, status, ...(updatedAt === undefined ? {} : { updatedAt }) },
})
let sidSeq = 0
const sid = () => `r4-sid-${++sidSeq}`

// ─── ① num 严格数值边界（单一真源 constants.num）──────────────────────────────

test("r4: num 只认有限 number 与非空白数字串，其余一律 null（不编造 0/5）", () => {
  assert.equal(C.num(300), 300)
  assert.equal(C.num(0), 0)
  assert.equal(C.num(-2.5), -2.5)
  assert.equal(C.num("300"), 300)
  assert.equal(C.num(" 300 "), 300)
  assert.equal(C.num("0"), 0)
  for (const v of [null, undefined, false, true, "", "   ", [], [5], {}, { a: 1 }, NaN, Infinity, -Infinity, "abc", "12abc", "1e999"]) {
    assert.equal(C.num(v), null, `num(${JSON.stringify(v)}) 应为 null`)
  }
})

test("r4: chargedPointsOf 严格矩阵 —— 非法 chargedPoints 一律 null，updatedAt 非有限归 0", () => {
  assert.equal(chargedPointsOf({ type: "RUN_FINISHED" }), null)
  assert.equal(chargedPointsOf({ type: "CUSTOM", name: "other", value: { chargedPoints: 5 } }), null)
  for (const v of [null, undefined, false, true, "", "  ", [], [5], {}, -1, "-1", NaN, Infinity]) {
    assert.equal(chargedPointsOf(bill(v, "settled")), null, `chargedPoints=${JSON.stringify(v)} 应拒`)
  }
  assert.deepEqual(chargedPointsOf(bill(300, "pending")), { points: 300, status: "pending", updatedAt: 0 })
  assert.deepEqual(chargedPointsOf(bill("300", "settled")), { points: 300, status: "settled", updatedAt: 0 })
  assert.deepEqual(chargedPointsOf(bill(0, "settled")), { points: 0, status: "settled", updatedAt: 0 })
  // updatedAt：ISO 日期串 / 对象 → NaN → 归 0（最旧），后续正常帧可覆盖；
  // 布尔 true 经 Number() 是有限数 1，按源语义保留（不是 NaN）
  assert.equal(chargedPointsOf(bill(5, "settled", "2026-12-12T00:00:00Z")).updatedAt, 0)
  assert.equal(chargedPointsOf(bill(5, "settled", {})).updatedAt, 0)
  assert.equal(chargedPointsOf(bill(5, "settled", true)).updatedAt, 1)
  assert.equal(chargedPointsOf(bill(5, "settled", 7)).updatedAt, 7)
  assert.equal(chargedPointsOf(bill(5, "settled", "7")).updatedAt, 7)
  // status 缺席归空串（不是 undefined）
  assert.equal(chargedPointsOf({ type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 5 } }).status, "")
})

// ─── ② preferBilling 状态机（经真实 translateAguiJson 出口验证）──────────────

const withContent = (events) => events.some((e) => e?.type === "TEXT_MESSAGE_CONTENT" || e?.type === "TEXT_MESSAGE_CHUNK")
  ? events
  : [CONTENT("ok"), ...events]
// 计费用例只关心账本/usage，补一个可见正文占位；空正文现在按 BA7 明确报错。
const aggJson = (events, opts = {}) => translateAguiJson(sseRes(withContent(events)), { model: "m", sessionID: sid(), ...opts })

test("r4: pending→settled 跨态升级不受 updatedAt 影响，settled 只记一次账", async () => {
  const before = billingSnapshot()
  const r = await aggJson([bill(300, "pending", 1), FIN, bill(300, "settled", 0)])
  const doc = await r.json()
  assert.equal(r.status, 200)
  assert.equal(doc.usage.charged_points, 300)
  assert.equal(doc.usage.billing_status, "settled")
  assert.equal(billingSnapshot().total - before.total, 300)
  assert.equal(billingSnapshot().runs - before.runs, 1)
})

test("r4: FIN 后收到 settled 立即收口，不等上游关闭流", async () => {
  const frames = [
    `data: ${JSON.stringify(CONTENT("done"))}\n\n`,
    `data: ${JSON.stringify(FIN)}\n\n`,
    `data: ${JSON.stringify(bill(12, "settled"))}\n\n`,
  ].join("")
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(frames)) }, // 故意不 close
  })
  const res = translateAguiStream(new Response(stream), { model: "m", sessionID: "early-settle" })
  const text = await Promise.race([
    res.text(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("settled 后未及时收口")), 1000)),
  ])
  assert.ok(text.includes('"charged_points":12'))
})

test("r4: settled 终态不被晚到 pending 回退（哪怕 pending 的 updatedAt 更新、估价更高）", async () => {
  const before = billingSnapshot()
  const r = await aggJson([bill(7, "settled", 1), FIN, bill(999, "pending", 99)])
  const doc = await r.json()
  assert.equal(doc.usage.charged_points, 7)
  assert.equal(doc.usage.billing_status, "settled")
  assert.equal(billingSnapshot().total - before.total, 7)
  assert.equal(billingSnapshot().runs - before.runs, 1)
})

test("r4: 同态取 updatedAt 更新者；更旧的 settled 不覆盖更新的 settled", async () => {
  const b1 = billingSnapshot()
  const d1 = await (await aggJson([bill(300, "pending", 1), bill(400, "pending", 2), FIN])).json()
  assert.equal(d1.usage.charged_points, 400)
  assert.equal(d1.usage.billing_status, "pending")
  assert.equal(billingSnapshot().total - b1.total, 0, "pending 估价不入账")
  const b2 = billingSnapshot()
  const d2 = await (await aggJson([bill(9, "settled", 5), FIN, bill(4, "settled", 2)])).json()
  assert.equal(d2.usage.charged_points, 9)
  assert.equal(billingSnapshot().total - b2.total, 9)
  assert.equal(billingSnapshot().runs - b2.runs, 1)
})

test("r4: pending(300)→settled(chargedPoints 缺失) 不被升级成 settled 0（num 修复核心）", async () => {
  const before = billingSnapshot()
  const r = await aggJson([bill(300, "pending"), FIN, bill(null, "settled")])
  const doc = await r.json()
  assert.equal(doc.usage.charged_points, 300)
  assert.equal(doc.usage.billing_status, "pending", "非法 settled 帧必须整帧丢弃，不得把 pending 升级成 0")
  assert.equal(billingSnapshot().total - before.total, 0)
  assert.equal(billingSnapshot().runs - before.runs, 0)
})

// ─── ③ post-FIN JSON/流式 parity ─────────────────────────────────────────────

const LATE_EVENTS = [
  CONTENT("ok"), FIN,
  { type: "RUN_ERROR", code: "rate_limited", message: "late" },
  CONTENT("bad-late"),
  bill(3, "settled"),
]

test("r4: post-FIN 晚到 error/content 不翻转成功轮 —— JSON 与流式同口径（parity）", async () => {
  const bj = billingSnapshot()
  const rj = await aggJson(LATE_EVENTS)
  const dj = await rj.json()
  assert.equal(rj.status, 200, "JSON 路径不得把晚到 RUN_ERROR 翻成 429")
  assert.equal(dj.choices[0].message.content, "ok")
  assert.equal(dj.choices[0].finish_reason, "stop")
  assert.equal(dj.usage.charged_points, 3)
  assert.equal(dj.usage.billing_status, "settled")
  assert.equal(billingSnapshot().total - bj.total, 3)

  const bs = billingSnapshot()
  const out = await translateAguiStream(sseRes(LATE_EVENTS), { model: "m", sessionID: sid() }).text()
  assert.match(out, /"content":"ok"/)
  assert.match(out, /data: \[DONE\]/)
  assert.doesNotMatch(out, /bad-late|"error":/)
  assert.match(out, /"charged_points":3/)
  assert.match(out, /"billing_status":"settled"/)
  assert.equal(billingSnapshot().total - bs.total, 3)
})

test("r4: FIN 前的 RUN_ERROR 仍正常报错 —— JSON 429 必带 Retry-After，流式发 error 帧不发 [DONE]", async () => {
  const events = [CONTENT("half"), { type: "RUN_ERROR", code: "rate_limited", message: "slow down" }]
  const rj = await aggJson(events)
  assert.equal(rj.status, 429)
  assert.equal(rj.headers.get("retry-after"), "60")
  const dj = await rj.json()
  assert.equal(dj.error.code, "rate_limited")
  const out = await translateAguiStream(sseRes(events), { model: "m" }).text()
  assert.match(out, /"finish_reason":"error"/)
  assert.match(out, /"code":"rate_limited"/)
  assert.match(out, /"status":429/)
  assert.doesNotMatch(out, /data: \[DONE\]/)
})

// ─── ④ 取消穿透：立即释放上游，不等 45s 看门狗 ───────────────────────────────

test("r4: parseAguiSSE 接 signal —— abort 立刻 cancel 已锁定 reader 并抛 AbortError", async () => {
  const { resp, state } = hangStream([frame(CONTENT("a"))])
  const ac = new AbortController()
  const gen = parseAguiSSE(resp.body, { signal: ac.signal })
  const first = await gen.next()
  assert.equal(first.value.delta, "a")
  assert.equal(resp.body.locked, true, "reader 锁在解析层手里")
  const pending = gen.next()   // 上游挂死，read 在途
  setTimeout(() => ac.abort(), 20)
  const t0 = Date.now()
  await assert.rejects(pending, (e) => e.name === "AbortError")
  assert.ok(Date.now() - t0 < 1500, "必须立即抛，不等 45s 看门狗")
  await until(() => state.canceled === 1, 1500, "上游 reader 未被取消")
})

test("r4: parseAguiSSE 启动时 signal 已 aborted —— 不读一帧，直接取消并抛", async () => {
  const { resp, state } = hangStream([frame(CONTENT("a"))])
  const ac = new AbortController()
  ac.abort()
  const gen = parseAguiSSE(resp.body, { signal: ac.signal })
  await assert.rejects(gen.next(), (e) => e.name === "AbortError")
  await until(() => state.canceled === 1, 1500, "预 abort 未释放上游")
})

test("r4: translateAguiStream 外部 signal abort —— 499 取消帧 + 上游立即释放（非 504）", async () => {
  const { resp, state } = hangStream([frame(CONTENT("hello"))])
  const ac = new AbortController()
  const out = translateAguiStream(resp, { model: "m", signal: ac.signal }).text()
  setTimeout(() => ac.abort(), 30)
  const text = await withRace(out, 2500, "abort 后流未收口（回归：等满看门狗）")
  assert.match(text, /请求已取消/)
  assert.match(text, /"status":499/)
  assert.doesNotMatch(text, /"status":504/)
  assert.equal(state.canceled, 1, "上游连接必须被立即取消")
})

test("r4: translateAguiStream 预 aborted signal —— 立即 499 收口并释放上游", async () => {
  const { resp, state } = hangStream([frame(CONTENT("hello"))])
  const ac = new AbortController()
  ac.abort()
  const text = await withRace(translateAguiStream(resp, { model: "m", signal: ac.signal }).text(), 2500, "预 abort 未收口")
  assert.match(text, /"status":499/)
  assert.equal(state.canceled, 1)
})

test("r4: translateAguiStream 下游 reader.cancel() —— body 已 locked 仍立即释放上游，close 不报错", async () => {
  const { resp, state } = hangStream([frame(CONTENT("hello"))])
  const out = translateAguiStream(resp, { model: "m" })
  assert.equal(resp.body.locked, true, "翻译期间 body 被解析层锁定（直接 body.cancel 会 TypeError）")
  const reader = out.body.getReader()
  const first = await withRace(reader.read(), 2500, "首帧未送达")
  assert.equal(first.done, false)
  await reader.cancel()   // 下游取消 ⇒ 必须穿透到上游 reader
  await until(() => state.canceled === 1, 1500, "下游 cancel 未穿透到上游")
  // start() 的收尾（catch/finally）在 cancel 之后执行：enqueue/close 都不得抛错。
  // 若 controller.close() 在 cancel 后裸抛，会在这里以 unhandled rejection 形式炸掉测试。
  await sleep(60)
  assert.equal(state.canceled, 1, "上游只取消一次，不重复取消")
})

test("r4: translateAguiJson 接 signal —— abort 归 499 而非 504，上游释放", async () => {
  const { resp, state } = hangStream([frame(CONTENT("hello"))])
  const ac = new AbortController()
  const p = translateAguiJson(resp, { model: "m", signal: ac.signal })
  setTimeout(() => ac.abort(), 30)
  const r = await withRace(p, 2500, "JSON 聚合未收口")
  assert.equal(r.status, 499)
  const doc = await r.json()
  assert.equal(doc.error.code, "invalid_request")
  assert.equal(state.canceled, 1)
})

test("r4: peek 窗口满后 replay 下游 cancel —— 立即穿透原 gen 释放上游（locked reader）", async () => {
  // 窗口 100 字符：供 200 字符正文（无动作信号），供完后挂死 ⇒ gen 活着、窗口满
  const { resp, state } = hangStream([frame(CONTENT("x".repeat(200)))])
  const probe = await peekAguiStream(resp, { peekChars: 100 })
  assert.equal(probe.signalled, false)
  assert.equal(probe.ended, false)
  assert.equal(probe.failed, false)
  assert.equal(resp.body.locked, true)
  const replayed = probe.replay()
  const reader = replayed.body.getReader()
  const first = await withRace(reader.read(), 2500, "replay 首帧未送达")
  assert.equal(first.done, false)
  await reader.cancel()
  await until(() => state.canceled === 1, 1500, "replay cancel 未穿透到原 gen（回归：等满 45s）")
})

test("r4: peek 窗口期间外部 abort —— failed=true、上游立即释放，replay 重抛归 499", async () => {
  const { resp, state } = hangStream([frame(CONTENT("short"))])
  const ac = new AbortController()
  const p = peekAguiStream(resp, { peekChars: 400, signal: ac.signal })
  setTimeout(() => ac.abort(), 20)
  const probe = await withRace(p, 2500, "peek 窗口未收口")
  assert.equal(probe.failed, true)
  assert.equal(state.canceled, 1)
  const r = await translateAguiJson(probe.replay(), { model: "m" })
  assert.equal(r.status, 499)
})

test("r4: peek replay 正常消费等价原始上游（FIN + 晚到 settled 不丢）", async () => {
  const events = [CONTENT("hello world"), FIN, bill(11, "settled")]
  const before = billingSnapshot()
  const probe = await peekAguiStream(sseRes(events), { peekChars: 400 })
  assert.equal(probe.ended, true)
  const out = await translateAguiStream(probe.replay(), { model: "m", sessionID: sid() }).text()
  assert.match(out, /hello world/)
  assert.match(out, /data: \[DONE\]/)
  assert.match(out, /"charged_points":11/)
  assert.equal(billingSnapshot().total - before.total, 11)
})

test("r4: peek 终态后 replay 下游 cancel —— gen 悬在 yield 也立即释放上游", async () => {
  // FIN 后上游挂死（计费帧永不到来）：窗口 ended=true，gen 悬在 yield
  const { resp, state } = hangStream([frame(FIN)])
  const probe = await peekAguiStream(resp, { peekChars: 400 })
  assert.equal(probe.ended, true)
  const reader = probe.replay().body.getReader()
  await withRace(reader.read(), 2500, "replay 首帧未送达")
  await reader.cancel()
  await until(() => state.canceled === 1, 1500, "终态后 cancel 未释放上游")
})

test("r4: cancel propagation releases source even when source cancel promise never settles", async () => {
  let canceled = 0
  const ac = new AbortController()
  const body = new ReadableStream({
    cancel() { canceled++; return new Promise(() => {}) },
  })
  const pending = parseAguiSSE(body, { signal: ac.signal }).next()
  setTimeout(() => ac.abort(), 20)
  await assert.rejects(withRace(pending), (e) => e.name === "AbortError")
  assert.equal(canceled, 1)
  assert.equal(body.locked, false)
})

test("r4: successful parsing and translation detach external abort listeners", async () => {
  for (const mode of ["parse", "translate", "peek"]) {
    const ac = new AbortController()
    const before = getEventListeners(ac.signal, "abort").length
    if (mode === "parse") {
      for await (const ev of parseAguiSSE(sseRes([FIN]).body, { signal: ac.signal })) assert.equal(ev.type, "RUN_FINISHED")
    } else if (mode === "translate") {
      await translateAguiStream(sseRes([FIN]), { model: "m", signal: ac.signal }).text()
    } else {
      const probe = await peekAguiStream(sseRes([CONTENT("x"), FIN]), { signal: ac.signal })
      await translateAguiJson(probe.replay(), { model: "m" })
    }
    assert.equal(getEventListeners(ac.signal, "abort").length, before, mode)
  }
})

test("r4: peek replay abort while original next is pending releases original source", async () => {
  const { resp, state } = hangStream([frame(CONTENT("x".repeat(200)))])
  const ac = new AbortController()
  const probe = await peekAguiStream(resp, { peekChars: 100, signal: ac.signal })
  const p = translateAguiJson(probe.replay(), { model: "m" })
  setTimeout(() => ac.abort(), 20)
  const r = await withRace(p)
  assert.equal(r.status, 499)
  assert.equal(state.canceled, 1)
  assert.equal(getEventListeners(ac.signal, "abort").length, 0)
})

// ─── ⑤ audio pre-FIN 断流产品守卫（mock，零付费）─────────────────────────────

const CONFIRM_EV = {
  type: "CUSTOM", name: "render.generate_song",
  value: {
    render_id: "r-1",
    props: { pending_confirmation: { action: "generate_song", fields: [{ key: "prompt" }], values: { prompt: "雪的歌", extra: "drop" } } },
  },
}
const TASK_EV = { type: "CUSTOM", name: "generation.task", value: { task_id: "task-r4" } }
const AUDIO_BYTES = Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x00, 0x00, 0x00])

/** 作歌全链路 mock：chat 响应按序供给，轮询直接 ready，下载回 ID3 头字节 */
function audioMock(chatResponses, { onChat } = {}) {
  const calls = { chat: [], poll: 0, download: 0 }
  const fetchImpl = async (url, init = {}) => {
    const u = String(url)
    if (u.includes(C.P_SESSION_CREATE)) return json({ code: "0", session: { id: "th-r4" } })
    if (u.includes(C.P_CHAT)) {
      calls.chat.push(init.body ? JSON.parse(init.body) : null)
      onChat?.(calls.chat.length)
      const next = chatResponses.shift()
      if (!next) throw new Error("mock：chat 响应耗尽")
      return typeof next === "function" ? next() : next
    }
    if (u.includes(C.P_GENERATION_STATUS)) {
      calls.poll++
      return json({ code: "0", generation_task: { task_status: "SUCCESS", songs: [{ song_id: "s1", song_status: "SUCCESS", song_url: "https://cdn.example.test/s1.mp3" }] } })
    }
    if (u.includes("cdn.example.test") || u.includes(C.P_AUDIO_CONTENT)) {
      calls.download++
      return new Response(AUDIO_BYTES, { status: 200, headers: { "content-type": "audio/mpeg" } })
    }
    throw new Error(`mock：未预期的 URL ${u}`)
  }
  return { calls, fetchImpl }
}
const speech = (fetchImpl, extra = {}) => handleAudioSpeech({
  token: "tok-r4", accountId: "42", body: { model: "tme-standard", input: "来一首关于雪的歌" }, fetchImpl, ...extra,
})

test("r4: audio 提交轮 FIN 前断流但已收 taskId —— 保留产品继续轮询，不抛 502 诱发双扣", async () => {
  const { calls, fetchImpl } = audioMock([
    sseRes([CONFIRM_EV, FIN]),
    sseRes([TASK_EV], { error: new Error("connection reset") }),
  ])
  const r = await withRace(speech(fetchImpl), 4000, "作歌链路挂死")
  assert.equal(r.status, 200, "已扣费轮断流不得翻成 502（宿主会重试 ⇒ 双扣）")
  assert.equal(r.headers.get("content-type"), "audio/mpeg")
  assert.deepEqual(new Uint8Array(await r.arrayBuffer()), AUDIO_BYTES)
  assert.equal(calls.chat.length, 2)
  assert.equal(calls.poll, 1, "断流后必须继续轮询已提交的任务")
  // 确认提交 values 裁到 fields[].key（多键整单被拒）
  const submit = JSON.parse(calls.chat[1].messages[0].content)
  assert.deepEqual(submit.values, { prompt: "雪的歌" })
  assert.equal(submit.confirmed, true)
})

test("r4: audio 报价轮 FIN 前断流但已收确认卡 —— 直接进提交轮，不抛 502", async () => {
  const { calls, fetchImpl } = audioMock([
    sseRes([CONFIRM_EV], { error: new Error("reset") }),
    sseRes([TASK_EV, FIN]),
  ])
  const r = await withRace(speech(fetchImpl), 4000, "作歌链路挂死")
  assert.equal(r.status, 200)
  assert.equal(calls.chat.length, 2, "拿到确认卡就应提交，而不是追问/报错")
  assert.equal(calls.poll, 1)
})

test("r4: audio pre-FIN clean EOF preserves confirmation and taskId", async () => {
  const { calls, fetchImpl } = audioMock([sseRes([CONFIRM_EV]), sseRes([TASK_EV])])
  const r = await withRace(speech(fetchImpl), 4000)
  assert.equal(r.status, 200)
  assert.equal(calls.chat.length, 2)
  assert.equal(calls.poll, 1)
})

test("r4: audio upstream AbortError without caller abort preserves collected product", async () => {
  const { calls, fetchImpl } = audioMock([
    sseRes([CONFIRM_EV, FIN]),
    sseRes([TASK_EV], { error: new DOMException("transport aborted", "AbortError") }),
  ])
  const r = await withRace(speech(fetchImpl), 4000)
  assert.equal(r.status, 200)
  assert.equal(calls.poll, 1)
})

test("r4: audio FIN 前断流且无产品 —— 仍按失败上抛（502），不静默成功", async () => {
  const { calls, fetchImpl } = audioMock([
    sseRes([CONTENT("聊聊")], { error: new Error("reset") }),
  ])
  const r = await withRace(speech(fetchImpl), 4000, "作歌链路挂死")
  assert.equal(r.status, 502)
  const doc = await r.json()
  assert.match(doc.error.message, /reset/)
  assert.equal(calls.chat.length, 1)
  assert.equal(calls.poll, 0)
})

test("r4: audio 流正常结束但无 FIN 无产品 —— 首轮即 502 流中断（throw 不进追问循环）", async () => {
  const { calls, fetchImpl } = audioMock([
    sseRes([CONTENT("聊聊")]),
  ])
  const r = await withRace(speech(fetchImpl), 4000, "作歌链路挂死")
  assert.equal(r.status, 502)
  const doc = await r.json()
  assert.match(doc.error.message, /流中断/)
  assert.equal(calls.chat.length, 1)
  assert.equal(calls.poll, 0)
})

test("r4: audio 三轮完整结束都无确认卡 —— 首轮 + 两条中性追问后 502", async () => {
  const { calls, fetchImpl } = audioMock([
    sseRes([CONTENT("聊聊"), FIN]),
    sseRes([CONTENT("再聊聊"), FIN]),
    sseRes([CONTENT("还聊聊"), FIN]),
  ])
  const r = await withRace(speech(fetchImpl), 4000, "作歌链路挂死")
  assert.equal(r.status, 502)
  const doc = await r.json()
  assert.match(doc.error.message, /确认卡/)
  assert.equal(calls.chat.length, 3, "首轮 + 两条中性追问")
  assert.equal(calls.poll, 0)
})

test("r4: audio 已收 taskId 后用户 abort —— 499 取消（不 502、不继续轮询诱导重试）", async () => {
  const ac = new AbortController()
  const hangState = { canceled: 0 }
  const { calls, fetchImpl } = audioMock([
    sseRes([CONFIRM_EV, FIN]),
    () => {
      // 提交轮：TASK_EV 已下发后挂死；30ms 后用户取消
      const stream = new ReadableStream({
        start(c) { c.enqueue(frame(TASK_EV)); setTimeout(() => ac.abort(), 30) },
        cancel() { hangState.canceled++ },
      })
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  ])
  const r = await withRace(speech(fetchImpl, { signal: ac.signal }), 4000, "取消未收口")
  assert.equal(r.status, 499)
  assert.equal(calls.poll, 0, "用户已取消，不得继续提交后的轮询链路")
  await until(() => hangState.canceled === 1, 1500, "取消未穿透到作歌 SSE reader")
})

test("r4: audio FIN 后晚到 RUN_ERROR 不翻转已扣费轮（第十八轮守卫回归）", async () => {
  const { calls, fetchImpl } = audioMock([
    sseRes([CONFIRM_EV, FIN]),
    sseRes([TASK_EV, FIN, { type: "RUN_ERROR", code: "rate_limited", message: "late" }]),
  ])
  const r = await withRace(speech(fetchImpl), 4000, "作歌链路挂死")
  assert.equal(r.status, 200)
  assert.equal(calls.poll, 1)
})

// ─── ⑤b 第五轮（0.2.40）audio 产品守卫剩余缺口（R5-1 / R5-2，mock 零付费）─────

test("r5: audio 提交轮 taskId 已收后 RUN_ERROR（无 FIN）—— 不翻 502，继续轮询（R5-1 双扣缺口）", async () => {
  // RUN_ERROR 是 AG-UI 正常终态之一。task_id 已收＝已扣费，failure 不得先抛诱导重试。
  const { calls, fetchImpl } = audioMock([
    sseRes([CONFIRM_EV, FIN]),
    sseRes([TASK_EV, { type: "RUN_ERROR", code: "internal_error", message: "upstream hiccup after task creation" }]),
  ])
  const r = await withRace(speech(fetchImpl), 4000, "作歌链路挂死")
  assert.equal(r.status, 200, "taskId 已收的 RUN_ERROR 不得翻成 502（宿主重试 ⇒ 同一首双扣）")
  assert.equal(calls.poll, 1, "有 taskId 一律交 generation-status 轮询定真伪")
  assert.equal(calls.chat.length, 2)
})

test("r5: audio 提交轮 task_id 前断流（确认已提交）—— 409 不可重试，不 502 诱发双扣（R5-2）", async () => {
  // 确认已提交＝上游已受理冻结扣费，task_id 前断流无产品可轮询，但不得落 502 诱导重试。
  const { calls, fetchImpl } = audioMock([
    sseRes([CONFIRM_EV, FIN]),
    sseRes([], { error: new Error("connection reset (mock)") }),
  ])
  const r = await withRace(speech(fetchImpl), 4000, "作歌链路挂死")
  assert.equal(r.status, 409, "提交轮无产品断流归不可重试 409，而非 502")
  const doc = await r.json()
  assert.match(doc.error.message, /请勿自动重试/)
  assert.equal(calls.poll, 0)
})

test("r5: audio 报价轮 task_id 前断流（未提交）—— 仍 502 可重试（R5-2 不误伤报价轮）", async () => {
  // 报价轮未提交确认，断流不扣费，应保留可重试 502（与提交轮 409 区分）。
  const { calls, fetchImpl } = audioMock([
    sseRes([CONTENT("聊聊")], { error: new Error("reset") }),
  ])
  const r = await withRace(speech(fetchImpl), 4000, "作歌链路挂死")
  assert.equal(r.status, 502)
  assert.equal(calls.poll, 0)
})

// ─── ⑥ 工具结果尾部优先 / system cap / createSession 边界 ────────────────────

test("r4: 工具结果尾部优先 —— 超预算时丢最旧、保最新，标注省略条数", () => {
  const tools = Array.from({ length: 7 }, (_, i) => ({ role: "tool", content: `R${i}-HEAD ` + "x".repeat(2000) }))
  const body = { messages: [{ role: "user", content: "q" }, { role: "assistant", tool_calls: [] }, ...tools] }
  const out = openaiToAgui(body, "th", "m")
  const text = out.messages[0].content
  assert.ok(text.length <= C.MAX_FORWARDED_USER_CHARS, `组合后 ${text.length} 超 8000 硬限`)
  assert.match(text, /R6-HEAD/, "最新结果必须保留（旧版保头截断会丢最新）")
  assert.match(text, /R2-HEAD/)
  assert.doesNotMatch(text, /R0-HEAD|R1-HEAD/, "最旧两条应被省略")
  assert.match(text, /更早的 2 条工具结果因长度限制省略/)
})

test("r4: 工具结果边界 —— 单条不加省略标注、空结果占位、带工具名标签、reminder 不截断工具轮", () => {
  const single = openaiToAgui({ messages: [{ role: "user", content: "q" }, { role: "tool", name: "read_file", content: "file-body" }] }, "th", "m")
  assert.match(single.messages[0].content, /【工具 read_file返回】file-body/)
  assert.doesNotMatch(single.messages[0].content, /省略/)
  const empty = openaiToAgui({ messages: [{ role: "user", content: "q" }, { role: "tool", content: "" }] }, "th", "m")
  assert.match(empty.messages[0].content, /\(空\)/)
  // reminder 夹在工具结果后：仍取真实用户消息之后的工具结果，不重发原问题
  const withReminder = openaiToAgui({ messages: [
    { role: "user", content: "q" },
    { role: "tool", content: "R1-HEAD data" },
    { role: "user", content: "<system-reminder>time</system-reminder>" },
  ] }, "th", "m")
  assert.match(withReminder.messages[0].content, /R1-HEAD data/)
  assert.doesNotMatch(withReminder.messages[0].content, /system-reminder/)
})

test("r4: tool result budget includes omission marker and caps huge tool labels", () => {
  const messages = [{ role: "user", content: "q" }, ...Array.from({ length: 9 }, (_, i) => ({
    role: "tool", name: i === 8 ? "N".repeat(9000) : "tool", content: `LATEST-${i} ` + "x".repeat(1480),
  }))]
  const text = openaiToAgui({ messages }, "th", "m").messages[0].content
  assert.ok(text.length <= C.MAX_FORWARDED_USER_CHARS)
  assert.match(text, /LATEST-8/)
  assert.match(text, /LATEST-7/)
})

test("r4: system cap —— 超长截断到 4000、多段合并、图片降级占位、无 system 不写键", () => {
  const long = openaiToAgui({ messages: [{ role: "system", content: "s".repeat(9000) }, { role: "user", content: "q" }] }, "th", "m")
  assert.equal(long.state.system_prompt.length, C.MAX_SYSTEM_PROMPT_CHARS)
  assert.match(long.state.system_prompt, /内容过长已截断/)
  const two = openaiToAgui({ messages: [{ role: "system", content: "A".repeat(3000) }, { role: "system", content: "B".repeat(3000) }, { role: "user", content: "q" }] }, "th", "m")
  assert.equal(two.state.system_prompt.length, C.MAX_SYSTEM_PROMPT_CHARS)
  assert.ok(two.state.system_prompt.startsWith("A"))
  const short = openaiToAgui({ messages: [{ role: "system", content: "be nice" }, { role: "user", content: "q" }] }, "th", "m")
  assert.equal(short.state.system_prompt, "be nice")
  const none = openaiToAgui({ messages: [{ role: "user", content: "q" }] }, "th", "m")
  assert.ok(!("system_prompt" in none.state))
  const img = openaiToAgui({ messages: [
    { role: "system", content: [{ type: "text", text: "instr" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJDRA==" } }] },
    { role: "user", content: "q" },
  ] }, "th", "m")
  assert.match(img.state.system_prompt, /instr/)
  assert.match(img.state.system_prompt, /\[图片/)
  assert.doesNotMatch(img.state.system_prompt, /QUJDRA/, "base64 不得进 system_prompt")
})

test("r4: createSession 网络超时 —— TimeoutError 归 504/upstream_timeout，不吞成 502", async () => {
  const fetchImpl = async () => { throw new DOMException("The operation timed out", "TimeoutError") }
  await assert.rejects(createSession("tok", {}, "42", fetchImpl), (e) => {
    assert.equal(e.status, 504)
    assert.equal(e.code, "upstream_timeout")
    return true
  })
})

test("r4: createSession 429 —— 保留状态码与 Retry-After（封顶 60s），缺省 60s", async () => {
  const mk = (headers) => async () => json({ code: "050001", message: "limited" }, 429, headers)
  await assert.rejects(createSession("tok", {}, "42", mk({ "retry-after": "2" })), (e) => {
    assert.equal(e.status, 429)
    assert.equal(e.code, "rate_limited")
    assert.equal(e.retryAfterMs, 2000)
    return true
  })
  await assert.rejects(createSession("tok", {}, "42", mk({})), (e) => {
    assert.equal(e.retryAfterMs, 60000)
    return true
  })
  await assert.rejects(createSession("tok", {}, "42", mk({ "retry-after": "999" })), (e) => {
    assert.equal(e.retryAfterMs, 60000)
    return true
  })
})

test("r4: createSession 401 分流 —— 账号 ID 配置 400/kept，登录失效标 expired，成功取 id", async () => {
  await assert.rejects(
    createSession("tok", {}, "42", async () => json({ code: "090013", message: "X-Account-Id 必须为正整数" }, 401)),
    (e) => { assert.equal(e.status, 400); assert.equal(e.code, "invalid_request"); assert.notEqual(e.signIn, "expired"); return true },
  )
  await assert.rejects(
    createSession("tok", {}, "42", async () => json({ code: "090001", message: "未登录" })),
    (e) => { assert.equal(e.signIn, "expired"); return true },
  )
  const id = await createSession("tok", {}, "42", async () => json({ code: "0", session: { id: "s-1" } }))
  assert.equal(id, "s-1")
})
