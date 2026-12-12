import test from "node:test"
import assert from "node:assert/strict"
import { parseAguiSSE, peekAguiStream, translateAguiJson, translateAguiStream, loadModels, billingSnapshot } from "./src/agui.mjs"
import { peekAudioStream, handleAudioSpeech } from "./src/audio.mjs"

const enc = new TextEncoder()
const frame = (ev) => `data: ${JSON.stringify(ev)}\n\n`
const response = (text) => new Response(text, { headers: { "content-type": "text/event-stream" } })
const collect = async (text) => { const events = []; for await (const ev of parseAguiSSE(response(text).body, { idleMs: 0 })) events.push(ev); return events }
const failures = [
  [{ success: false, code: "090001", message: "session ended" }, "session_expired", 401],
  [{ error: { code: "rate_limited", message: "slow down" }, choices: [] }, "rate_limited", 429],
  [{ ok: false, code: "safety_revoke", message: "blocked" }, "audit_blocked", 400],
  [{ error: { status: 429, message: "slow down" }, delta: {} }, "rate_limited", 429],
  [{ success: false, code: "050001", message: "business failed", choices: [] }, "upstream_error", 502],
  [{ success: false, status: 401, message: "X-Account-Id invalid" }, "invalid_request", 400],
]
for (const [doc, code, status] of failures) {
  for (const wire of ["bare", "data"]) {
    test(`R8 ${wire} error-first ${code}/${status}: ${JSON.stringify(doc)}`, async () => {
      const body = wire === "bare" ? JSON.stringify(doc) : frame(doc)
      const events = await collect(body)
      assert.equal(events[0]?.type, "RUN_ERROR")
      const res = await translateAguiJson(response(body), { model: "test" })
      const json = await res.json()
      assert.equal(res.status, status)
      assert.equal(json.error.code, code)
      if (status === 401) assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
      if (status === 429) assert.equal(res.headers.get("retry-after"), "60")
      const streamText = await translateAguiStream(response(body), { model: "test" }).text()
      assert.match(streamText, new RegExp(`"code":"${code}"`))
      assert.ok(!streamText.includes("[DONE]"))
    })
  }
}

test("R8 audio SSE-labeled JSON error reaches real status without follow-up/submit", async () => {
  let calls = 0
  const res = await handleAudioSpeech({ token: "fixture-token", accountId: "42", body: { model: "tme-standard", input: "song" }, fetchImpl: async () => {
    calls++
    if (calls === 1) return new Response(JSON.stringify({ code: "0", session: { id: "thread" } }))
    return response(JSON.stringify({ success: false, code: "090001", message: "expired" }))
  } })
  assert.equal(calls, 2)
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  assert.equal((await res.json()).error.code, "session_expired")
})

test("R8 carry guard before newline cancels upstream", async () => {
  let cancelled = 0
  let pulls = 0
  const body = new ReadableStream({ pull(c) { pulls++; c.enqueue(enc.encode("x".repeat(40))) }, cancel() { cancelled++ } }, { highWaterMark: 0 })
  await assert.rejects(async () => { for await (const ev of parseAguiSSE(body, { idleMs: 0, maxCarryBytes: 64 })) void ev }, (e) => e.carryTooLarge === true)
  assert.equal(cancelled, 1)
  assert.ok(pulls <= 2)
})

test("R8 peek byte cap stops probing and replay preserves every event", async () => {
  const events = [
    ...Array.from({ length: 12 }, (_, n) => ({ type: "CUSTOM", name: "reasoning", value: `${n}:` + "z".repeat(80) })),
    { type: "TEXT_MESSAGE_CONTENT", delta: "answer" }, { type: "RUN_FINISHED" },
    { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { chargedPoints: 7, status: "settled" } },
  ]
  let pulls = 0
  const body = new ReadableStream({ pull(c) { if (pulls < events.length) c.enqueue(enc.encode(frame(events[pulls++]))); else c.close() } }, { highWaterMark: 0 })
  const peek = await peekAguiStream(new Response(body), { maxBufferedBytes: 240, peekChars: 10000 })
  assert.equal(peek.ended, false)
  assert.equal(peek.failed, false)
  assert.ok(pulls <= 3, `peek read ${pulls} events`)
  const actual = []
  for await (const ev of parseAguiSSE(peek.replay().body, { idleMs: 0 })) actual.push(ev)
  assert.deepEqual(actual, events)
  assert.throws(() => peek.replay(), /只能消费一次/)
})

test("R8 audio probeMs=0 waits for delayed bytes and replays losslessly", async () => {
  const bytes = enc.encode("ID3fixture-more-than-twelve-bytes")
  let sent = false
  const body = new ReadableStream({ async pull(c) { if (sent) { c.close(); return }; sent = true; await new Promise((r) => setTimeout(r, 25)); c.enqueue(bytes) } })
  const audio = await peekAudioStream(new Response(body), 0)
  assert.equal(audio.mime, "audio/mpeg")
  assert.deepEqual(new Uint8Array(await new Response(audio.stream).arrayBuffer()), bytes)
})

test("R8 parser keeps successful CUSTOM payload codes and late billing", async () => {
  const events = [ { type: "TEXT_MESSAGE_CONTENT", delta: "ok" }, { type: "RUN_FINISHED" }, { type: "CUSTOM", name: "musicbuddy.run_billing_summary", value: { code: "090001", chargedPoints: 7, status: "settled", updatedAt: 1 } } ]
  assert.deepEqual(await collect(events.map(frame).join("")), events)
  const before = billingSnapshot().total
  const res = await translateAguiJson(response(events.map(frame).join("")), { model: "test", sessionID: "r8-late-billing" })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).usage.charged_points, 7)
  assert.equal(billingSnapshot().total - before, 7)
})

test("R8 formatted bare JSON survives internal blank lines without SSE truncation", async () => {
  const doc = { success: false, error: { code: "rate_limited", message: "line one\n\nline two" } }
  const events = await collect(JSON.stringify(doc, null, 2))
  assert.equal(events.length, 1)
  assert.equal(events[0].type, "RUN_ERROR")
  assert.equal(events[0].message, "line one\n\nline two")
  assert.equal((await translateAguiJson(response(JSON.stringify(doc, null, 2)), { model: "test" })).status, 429)
})

test("R8 bare JSON error on open stream cancels immediately rather than waiting for EOF/idle", async () => {
  let cancelled = 0
  let sent = false
  const body = new ReadableStream({ pull(c) { if (sent) return; sent = true; c.enqueue(enc.encode(JSON.stringify({ success: false, code: "090001", message: "expired" }))) }, cancel() { cancelled++ } }, { highWaterMark: 0 })
  const events = []
  const start = Date.now()
  for await (const ev of parseAguiSSE(body, { idleMs: 5000 })) { events.push(ev); break }
  assert.equal(events[0].type, "RUN_ERROR")
  assert.ok(Date.now() - start < 1000)
  assert.equal(cancelled, 1)
})

test("R8 audio SSE-labeled oversized JSON error is not swallowed as empty success", async () => {
  let calls = 0
  const res = await handleAudioSpeech({ token: "fixture-token", accountId: "42", body: { model: "tme-standard", input: "song" }, fetchImpl: async () => {
    calls++
    if (calls === 1) return new Response(JSON.stringify({ code: "0", session: { id: "thread" } }))
    return response(JSON.stringify({ success: false, code: "090001", message: "expired", padding: "x".repeat(300000) }))
  } })
  assert.equal(calls, 2)
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("R8 dynamic models reject bounded-read truncated legal JSON prefix", async () => {
  const doc = { code: "0", models: [{ id: "fixture", category: "text" }] }
  await assert.rejects(loadModels("fixture-token", "42", async () => new Response(JSON.stringify(doc) + " ".repeat(2 * 1024 * 1024))), /超限|完整|截断/)
})

test("R8 dynamic models preserve missingAccount and redact malformed business code", async () => {
  await assert.rejects(loadModels("fixture-token", "42", async () => new Response(JSON.stringify({ message: "X-Account-Id invalid" }), { status: 401 })), (e) => e.status === 400 && e.signIn !== "expired")
  await assert.rejects(loadModels("fixture-token", "42", async () => new Response(JSON.stringify({ code: "fixture-token".repeat(20) }))), (e) => !e.message.includes("fixture-token"))
})
