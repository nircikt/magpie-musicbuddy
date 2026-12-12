// R8：src/body.mjs 有界读取回归（dsh-plugin-dev X1/X2/X3/X4 + R8 薄 mock 补洞）。
// 全 mock，不需要登录态。覆盖：
//   1. 首字节后挂死：idle 看门狗释放 + 保留部分正文 + 底层流被 cancel
//   2. 256KB 到 64KB 默认体积截断（单块/多块/恰好贴线）
//   3. clone 截断不吞原响应（tee cancel 永不 await，原 body 完整可读）
//   4. idleMs=0 = 禁用看门狗，慢流读全部
//   5. cancel() 返回 rejected Promise 无 unhandledRejection（超限/idle 两条路）
//   6. 429 默认 Retry-After=60，调用方可覆盖
//   7. 薄 mock（只有 text()/json()）同样有界：挂死释放、体积截断、拒绝回空
//   8. 字符串 chunk 的假 reader 不能靠 byteLength=undefined 绕过体积闸
import assert from "node:assert/strict"
import test from "node:test"
import { readBodyBounded, readTextBounded, readJsonBounded, guardReadOnlyWaf } from "./src/body.mjs"
import { resetWafForTest } from "./src/waf.mjs"
import { errorResponse, CODES } from "./src/errors.mjs"

const enc = new TextEncoder()
const delay = (ms) => new Promise((r) => setTimeout(r, ms))

// 全文件收集 unhandledRejection：cancel() 的拒绝 Promise 必须被 .catch 吸收（X2）。
// node --test 每个文件独立进程，不会与其它测试文件串扰。
const unhandled = []
process.on("unhandledRejection", (e) => { unhandled.push(e) })

// 首字节后挂死：pull 式，第一块之后既不 enqueue 也不 close（X11：cancel 传播用 pull 流）。
function hangStream(firstChunk) {
  let cancelled = false
  let sent = false
  const stream = new ReadableStream({
    pull(c) {
      if (!sent && firstChunk != null) { sent = true; c.enqueue(enc.encode(firstChunk)) }
    },
    cancel() { cancelled = true },
  })
  return { stream, wasCancelled: () => cancelled }
}

// 逐块产出，可带块间延迟；读完 close。
function chunkedStream(chunks, delayMs = 0) {
  let i = 0
  let cancelled = false
  const stream = new ReadableStream({
    async pull(c) {
      if (delayMs) await delay(delayMs)
      if (i >= chunks.length) { c.close(); return }
      c.enqueue(typeof chunks[i] === "string" ? enc.encode(chunks[i]) : chunks[i])
      i++
    },
    cancel() { cancelled = true },
  })
  return { stream, wasCancelled: () => cancelled }
}

// 永不 close 的流：每次 pull 都产同一块。截断后 cancel 必须真正传到 source
// （会 close 的流在 read 解析时就已关闭，cancel 是 no-op，测不出传播）。
function endlessStream(chunk) {
  let cancelled = false
  const bytes = enc.encode(chunk)
  const stream = new ReadableStream({
    pull(c) { c.enqueue(bytes) },
    cancel() { cancelled = true },
  })
  return { stream, wasCancelled: () => cancelled }
}

// cancel() 返回 rejected Promise 的流（X2）。
function rejectingCancelStream(chunks, reason) {
  let i = 0
  return new ReadableStream({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]))
      else c.close()
    },
    cancel() { return Promise.reject(new Error(reason)) },
  })
}

test("R8-body: idle hang is released with partial text and underlying cancel", { timeout: 5000 }, async () => {
  const { stream, wasCancelled } = hangStream("partial-")
  const t0 = Date.now()
  const out = await readBodyBounded(new Response(stream), { idleMs: 60, maxBytes: 1024 })
  assert.ok(Date.now() - t0 < 2000, "idle watchdog must release the read promptly")
  assert.equal(out.timedOut, true)
  assert.equal(out.truncated, true)
  assert.equal(out.text, "partial-")
  await delay(20)
  assert.equal(wasCancelled(), true, "underlying stream must be cancelled on idle timeout")
})

test("R8-body: 256KB chunks truncate to default 64KB and cancel the live source", { timeout: 5000 }, async () => {
  const { stream, wasCancelled } = endlessStream("a".repeat(64 * 1024))
  const out = await readBodyBounded(new Response(stream))
  assert.equal(out.text.length, 64 * 1024)
  assert.equal(out.truncated, true)
  assert.equal(out.timedOut, false)
  assert.equal(wasCancelled(), true)
})

test("R8-body: 256KB single chunk truncates to default 64KB", { timeout: 5000 }, async () => {
  const { stream } = chunkedStream(["a".repeat(256 * 1024)])
  const out = await readBodyBounded(new Response(stream))
  assert.equal(out.text.length, 64 * 1024)
  assert.equal(out.truncated, true)
  assert.equal(out.timedOut, false)
})

test("R8-body: 256KB in 4x64KB chunks truncates at the byte budget", { timeout: 5000 }, async () => {
  const { stream } = chunkedStream(Array.from({ length: 4 }, () => "b".repeat(64 * 1024)))
  const out = await readBodyBounded(new Response(stream))
  assert.equal(out.text.length, 64 * 1024)
  assert.equal(out.truncated, true)
})

test("R8-body: body exactly at 64KB that closes is NOT truncated", { timeout: 5000 }, async () => {
  const { stream } = chunkedStream(["c".repeat(64 * 1024)])
  const out = await readBodyBounded(new Response(stream))
  assert.equal(out.text.length, 64 * 1024)
  assert.equal(out.truncated, false)
  assert.equal(out.timedOut, false)
})

test("R8-body: guardReadOnlyWaf clone truncation keeps the original response complete", { timeout: 5000 }, async () => {
  resetWafForTest()
  const marker = "<html>error page waf.tencent.com/501page.html</html>"
  const body = marker + "x".repeat(256 * 1024 - marker.length)
  const res = new Response(body)
  const t0 = Date.now()
  const ms = await guardReadOnlyWaf(res, { idleMs: 2000, maxBytes: 64 * 1024 })
  // tee 的 clone 分支 cancel Promise 在原分支消费前永不 resolve：
  // await 它的实现会在这里挂死（X3），必须由 timeout 判红。
  assert.ok(Date.now() - t0 < 2000, "must not await the tee-branch cancel promise")
  assert.ok(ms > 0, "WAF hit must record a cooldown")
  const full = await res.text()
  assert.equal(full.length, 256 * 1024, "original body must stay complete after clone truncation")
  assert.ok(full.startsWith(marker))
  resetWafForTest()
})

test("R8-body: non-WAF oversized clone returns 0 and original stays complete", { timeout: 5000 }, async () => {
  resetWafForTest()
  const res = new Response("y".repeat(256 * 1024))
  assert.equal(await guardReadOnlyWaf(res, { idleMs: 2000 }), 0)
  assert.equal((await res.text()).length, 256 * 1024)
  resetWafForTest()
})

test("R8-body: idleMs=0 disables the watchdog and reads a slow stream fully", { timeout: 5000 }, async () => {
  const { stream } = chunkedStream(["one", "two", "three"], 25)
  const out = await readBodyBounded(new Response(stream), { idleMs: 0 })
  assert.equal(out.text, "onetwothree")
  assert.equal(out.timedOut, false)
  assert.equal(out.truncated, false)
})

test("R8-body: rejected cancel() promises cause no unhandledRejection (cap + idle paths)", { timeout: 5000 }, async () => {
  unhandled.length = 0
  const out = await readBodyBounded(
    new Response(rejectingCancelStream(["z".repeat(2048)], "cancel-boom-cap")),
    { maxBytes: 16, idleMs: 500 },
  )
  assert.equal(out.truncated, true)
  assert.equal(out.text.length, 16)
  const out2 = await readBodyBounded(
    new Response(rejectingCancelStream([], "cancel-boom-idle")),
    { idleMs: 40 },
  )
  // 空流会直接 close：改用真挂死流走 idle 取消路径。
  assert.equal(out2.timedOut, false)
  const out3 = await readBodyBounded(
    new Response(new ReadableStream({ pull() {}, cancel() { return Promise.reject(new Error("idle-boom")) } })),
    { idleMs: 40 },
  )
  assert.equal(out3.timedOut, true)
  await delay(60)
  assert.deepEqual(unhandled, [], "rejected cancel() must be swallowed by .catch")
})

test("R8-body: 429 errorResponse carries default Retry-After=60, caller can override", { timeout: 5000 }, async () => {
  const r = errorResponse("rate limited", CODES.rateLimited)
  assert.equal(r.status, 429)
  assert.equal(r.headers.get("retry-after"), "60")
  const r2 = errorResponse("rate limited", CODES.rateLimited, { headers: { "retry-after": "7" } })
  assert.equal(r2.headers.get("retry-after"), "7")
  const r3 = errorResponse("boom", CODES.upstreamError)
  assert.equal(r3.headers.get("retry-after"), null)
})

test("R8-body: text-only thin mock is byte-bounded (256KB -> 64KB)", { timeout: 5000 }, async () => {
  const out = await readBodyBounded({ text: async () => "a".repeat(256 * 1024) })
  assert.equal(out.text.length, 64 * 1024)
  assert.equal(out.truncated, true)
  assert.equal(out.timedOut, false)
})

test("R8-body: text-only thin mock hang is released by idle watchdog", { timeout: 5000 }, async () => {
  const t0 = Date.now()
  const out = await readBodyBounded({ text: () => new Promise(() => {}) }, { idleMs: 50 })
  assert.ok(Date.now() - t0 < 2000, "thin mock must not bypass the idle watchdog")
  assert.equal(out.timedOut, true)
  assert.equal(out.text, "")
  assert.equal(out.truncated, true)
})

test("R8-body: text-only thin mock rejection falls back to empty string", { timeout: 5000 }, async () => {
  unhandled.length = 0
  const out = await readBodyBounded({ text: () => Promise.reject(new Error("mock-boom")) }, { idleMs: 50 })
  assert.equal(out.text, "")
  assert.equal(out.timedOut, false)
  await delay(30)
  assert.deepEqual(unhandled, [])
})

test("R8-body: json-only thin mock hang is released; good doc still parses", { timeout: 5000 }, async () => {
  const t0 = Date.now()
  const j = await readJsonBounded({ json: () => new Promise(() => {}) }, { idleMs: 50 })
  assert.ok(Date.now() - t0 < 2000, "json() fallback must not bypass the idle watchdog")
  assert.equal(j.doc, null)
  assert.equal(j.timedOut, true)
  const j2 = await readJsonBounded({ json: async () => ({ ok: 1 }) })
  assert.deepEqual(j2.doc, { ok: 1 })
  assert.equal(j2.timedOut, false)
  const j3 = await readJsonBounded({ text: async () => '{"a":1}' })
  assert.deepEqual(j3.doc, { a: 1 })
})

test("R8-body: json-only thin mock rejection gives doc=null without unhandled", { timeout: 5000 }, async () => {
  unhandled.length = 0
  const j = await readJsonBounded({ json: () => Promise.reject(new Error("json-boom")) }, { idleMs: 50 })
  assert.equal(j.doc, null)
  await delay(30)
  assert.deepEqual(unhandled, [])
})

test("R8-body: string-chunk fake reader cannot bypass the byte budget", { timeout: 5000 }, async () => {
  let i = 0
  const fake = {
    body: {
      getReader() {
        return {
          read: async () => (i++ < 4 ? { done: false, value: "s".repeat(64 * 1024) } : { done: true, value: undefined }),
          cancel: () => Promise.resolve(),
          releaseLock: () => {},
        }
      },
    },
  }
  const out = await readBodyBounded(fake)
  assert.equal(out.text.length, 64 * 1024)
  assert.equal(out.truncated, true)
})

test("R8-body: multibyte UTF-8 cut stays on the byte budget without crashing", { timeout: 5000 }, async () => {
  const { stream } = chunkedStream(["汉汉汉"]) // 9 bytes
  const out = await readBodyBounded(new Response(stream), { maxBytes: 6 })
  assert.equal(out.text, "汉汉")
  assert.equal(out.truncated, true)
  const fb = await readBodyBounded({ text: async () => "汉".repeat(100) }, { maxBytes: 9 })
  assert.equal(fb.text, "汉汉汉")
  assert.equal(fb.truncated, true)
})

test("R8-body: truncated JSON that forms a valid prefix must NOT parse (doc=null)", { timeout: 5000 }, async () => {
  // '{"a":1}' + 空白填充：按 16 字节截断后仍是合法 JSON——解析它就是伪成功。
  const res = new Response('{"a":1}' + " ".repeat(4096))
  const j = await readJsonBounded(res, { maxBytes: 16 })
  assert.equal(j.truncated, true)
  assert.equal(j.doc, null, "truncated body must be treated as unreadable, not parsed")
  assert.ok(j.text.startsWith('{"a":1}'))
  // 完整且限额内的 JSON 照常解析
  const j2 = await readJsonBounded(new Response('{"a":1}'))
  assert.deepEqual(j2.doc, { a: 1 })
  assert.equal(j2.truncated, false)
})

test("R8-body: idle-timed-out JSON with parseable partial text gives doc=null", { timeout: 5000 }, async () => {
  const { stream } = hangStream('{"a":1}')
  const j = await readJsonBounded(new Response(stream), { idleMs: 50 })
  assert.equal(j.timedOut, true)
  assert.equal(j.truncated, true)
  assert.equal(j.doc, null, "timed-out body must not yield a doc even if the partial text parses")
})

test("R8-body: json-only thin mock is byte-bounded via stringify (oversize doc=null)", { timeout: 5000 }, async () => {
  const huge = { blob: "a".repeat(256 * 1024) }
  const j = await readJsonBounded({ json: async () => huge })
  assert.equal(j.doc, null, "oversize serialized doc must be treated as unreadable")
  assert.equal(j.truncated, true)
  assert.equal(j.timedOut, false)
  assert.ok(Buffer.byteLength(j.text, "utf8") <= 64 * 1024, "returned text must respect the byte budget")
  // 显式小预算：序列化后超限同样 doc=null
  const j2 = await readJsonBounded({ json: async () => ({ a: "x".repeat(100) }) }, { maxBytes: 16 })
  assert.equal(j2.doc, null)
  assert.equal(j2.truncated, true)
  assert.ok(Buffer.byteLength(j2.text, "utf8") <= 16)
  // 预算内：doc 原样、text 为序列化结果
  const j3 = await readJsonBounded({ json: async () => ({ ok: 1 }) })
  assert.deepEqual(j3.doc, { ok: 1 })
  assert.equal(j3.text, '{"ok":1}')
  assert.equal(j3.truncated, false)
})

test("R8-body: json-only thin mock with unserializable doc gives doc=null without throwing", { timeout: 5000 }, async () => {
  const circ = {}
  circ.self = circ
  const j = await readJsonBounded({ json: async () => circ }, { idleMs: 50 })
  assert.equal(j.doc, null)
  assert.equal(j.truncated, false)
  assert.equal(j.timedOut, false)
})

test("R8-body: exact-budget body followed by an empty chunk is NOT truncated", { timeout: 5000 }, async () => {
  const { stream } = chunkedStream(["c".repeat(64 * 1024), ""])
  const out = await readBodyBounded(new Response(stream))
  assert.equal(out.text.length, 64 * 1024)
  assert.equal(out.truncated, false, "empty chunk carries no data; it is not evidence of overflow")
  assert.equal(out.timedOut, false)
})

test("R8-body: empty chunk then overflow still truncates at the byte budget", { timeout: 5000 }, async () => {
  const { stream } = chunkedStream(["", "a".repeat(64 * 1024), "b"])
  const out = await readBodyBounded(new Response(stream))
  assert.equal(out.text.length, 64 * 1024)
  assert.equal(out.truncated, true)
})

test("R8-body: errored stream reads as empty via readTextBounded, no unhandled", { timeout: 5000 }, async () => {
  unhandled.length = 0
  const s = new ReadableStream({ start(c) { c.error(new Error("stream-boom")) } })
  assert.equal(await readTextBounded(new Response(s)), "")
  await delay(30)
  assert.deepEqual(unhandled, [])
})

test("R8-body: guardReadOnlyWaf on consumed body or clone-less mock returns 0", { timeout: 5000 }, async () => {
  resetWafForTest()
  const res = new Response("waf.tencent.com")
  await res.text()
  assert.equal(await guardReadOnlyWaf(res), 0)
  assert.equal(await guardReadOnlyWaf({ text: async () => "waf.tencent.com" }), 0)
  resetWafForTest()
})