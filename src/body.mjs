// 有界读取响应体：错误体/只读面统一防「首字节后挂死」与超大 body。
// 规则来源 dsh-plugin-dev X1/X2/X3/X4：
//   · 首字节超时只覆盖 headers；错误体读取必须独立 idle + maxBytes
//   · clone() 是 tee；这里只读传入分支，读不完/超限就持 reader.cancel()。
//     tee 分支的 cancel() Promise 要等另一分支也 cancel 才 resolve —— 绝不 await（X3），
//     否则 guardReadOnlyWaf(clone) 会挂到原响应被消费为止。
//   · cancel() 可能返回 rejected Promise，非 await 必须 .catch()（X2）
//   · ms<=0 = 禁用（setTimeout(0) 是立即超时，不是不限时）（X4）
//   · 薄 mock（只有 text()/json() 的回退形状）同样要有界：idle + maxBytes，
//     否则挂死/超大 body 从 mock 形状绕过全部护栏（R8）。
const DEFAULT_MAX_BYTES = 64 * 1024
const DEFAULT_IDLE_MS = 10_000
const MAX_TIMER_MS = 2 ** 31 - 1 // setTimeout 上限，超出会被夹成 1ms 立即超时

const encoder = new TextEncoder()

const looksLikeWaf = (text) => /waf\.tencent\.com|501page\.html|waf\.tencent/i.test(String(text ?? ""))

// 0/负数/非有限 = 禁用；正数夹到定时器上限（AG6：溢出变 1ms 自杀）。
const normIdle = (v) => (Number.isFinite(v) && v > 0 ? Math.min(v, MAX_TIMER_MS) : 0)
// 非有限/负数回退默认，NaN 参与比较会让体积闸永假（绕过上限）。
const normBytes = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_MAX_BYTES)

// promise 必须已 rejection-safe（调用方 .catch 过）；这里只与 idle 定时器赛跑。
// 超时后原 promise 晚到的 resolve/reject 都被 race 挂过的 handler 吸收，无 unhandled。
async function raceIdle(promise, idleMs) {
  if (!(idleMs > 0)) return { value: await promise, timedOut: false }
  let timer = null
  try {
    const value = await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("响应体读取超时"), { bodyIdle: true })), idleMs)
      }),
    ])
    return { value, timedOut: false }
  } catch (e) {
    if (e?.bodyIdle) return { value: "", timedOut: true }
    throw e
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// 按 UTF-8 字节预算截断。字节数 >= 字符数，先按字符 slice 再校验字节，
// 避免为判定 truncated 对超大字符串整体 encode。
function cutToBytes(text, maxBytes) {
  if (text.length > maxBytes) {
    const head = text.slice(0, maxBytes)
    const enc = encoder.encode(head)
    return enc.byteLength <= maxBytes
      ? { text: head, truncated: true }
      : { text: new TextDecoder().decode(enc.slice(0, maxBytes)), truncated: true }
  }
  const enc = encoder.encode(text)
  if (enc.byteLength <= maxBytes) return { text, truncated: false }
  return { text: new TextDecoder().decode(enc.slice(0, maxBytes)), truncated: true }
}

// 薄 mock 回退：没有 body.getReader，只有 text()。同样 idle + maxBytes，
// 读不出（抛错/非字符串）一律回空串，与旧 res.text().catch(() => "") 同语义。
async function readFallbackBounded(res, idleMs, maxBytes) {
  let text = ""
  let timedOut = false
  if (typeof res?.text === "function") {
    let p
    try { p = Promise.resolve(res.text()).then((t) => String(t ?? ""), () => "") } catch { p = Promise.resolve("") }
    p.catch(() => {})
    const r = await raceIdle(p, idleMs)
    text = r.timedOut ? "" : r.value
    timedOut = r.timedOut
    // 超时后尽量释放底层资源（mock 可能没有 body/cancel，防御式调用，拒绝必 .catch）。
    if (timedOut) { try { res?.body?.cancel?.()?.catch?.(() => {}) } catch {} }
  }
  const cut = cutToBytes(text, maxBytes)
  return { text: cut.text, truncated: cut.truncated || timedOut, timedOut }
}

export async function readBodyBounded(res, { idleMs = DEFAULT_IDLE_MS, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const idle = normIdle(idleMs)
  const cap = normBytes(maxBytes)
  if (!res?.body?.getReader) return readFallbackBounded(res, idle, cap)
  const reader = res.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: false })
  const chunks = []
  let bytes = 0
  let timedOut = false
  let truncated = false
  let timer = null
  let idlePromise = null

  const cancel = () => {
    // 不 await：tee 分支的 cancel 要等另一分支，await 会挂死（X3）；拒绝必 .catch（X2）。
    try { reader.cancel()?.catch?.(() => {}) } catch {}
  }
  const arm = () => {
    if (!(idle > 0)) return
    if (timer) clearTimeout(timer)
    idlePromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        cancel()
        reject(Object.assign(new Error("响应体读取超时"), { bodyIdle: true }))
      }, idle)
    })
    idlePromise.catch(() => {})
  }
  arm()
  try {
    while (true) {
      const reads = [reader.read()]
      if (idlePromise) reads.push(idlePromise)
      const { done, value } = await Promise.race(reads)
      if (done) break
      arm()
      // 薄 mock 的 reader 可能吐字符串：不转字节则 byteLength=undefined、
      // bytes=NaN，体积闸永假 = 无界绕过（R8）。
      let chunk = value
      if (typeof chunk === "string") chunk = encoder.encode(chunk)
      else if (!(chunk instanceof Uint8Array)) chunk = new Uint8Array(chunk ?? 0)
      const remaining = cap - bytes
      // 统一按「chunk 是否超出剩余预算」判截断：remaining=0 且下个 chunk 为空
      // 不是超限证据（空 chunk 不携带数据），继续读到 done 则不算 truncated（R8）。
      if (chunk.byteLength > remaining) {
        if (remaining > 0) chunks.push(decoder.decode(chunk.slice(0, remaining), { stream: false }))
        bytes = cap
        truncated = true
        break
      }
      chunks.push(decoder.decode(chunk, { stream: true }))
      bytes += chunk.byteLength
    }
    if (truncated) cancel()
    // idle 超时时 cancel() 会先把挂起的 read 解成 done，可能抢在 idlePromise reject
    // 之前赢下 race：timedOut=true 即正文被拦腰截断，truncated 必须同真（R8）。
    return { text: chunks.join("") + decoder.decode(), truncated: truncated || timedOut, timedOut }
  } catch (e) {
    cancel()
    if (e?.bodyIdle) return { text: chunks.join("") + decoder.decode(), truncated: true, timedOut: true }
    throw e
  } finally {
    if (timer) clearTimeout(timer)
    try { reader.releaseLock?.() } catch {}
  }
}

/** 有界读文本：读不出（body 已消费/无 body/流报错）一律回空串，调用方按「读不到」处理。 */
export async function readTextBounded(res, opts) {
  try { return (await readBodyBounded(res, opts)).text } catch { return "" }
}

/** 有界读 JSON：非 JSON / 读不出一律 doc=null（与旧 res.json().catch 同语义）。 */
export async function readJsonBounded(res, opts) {
  // 只有 json() 没有 body/text 的响应形状（宿主或测试给的薄包装）：退回 json()，
  // 不因为有界读而把本来能解析的响应判成读不到。回退同样有 idle + maxBytes（R8）：
  // json() 挂死不能绕过护栏；doc 经 JSON.stringify 后按字节预算截断，超限 doc=null
  // （不完整正文按「读不到」处理，与主路径同口径）；晚到 reject 已被吸收。
  if (!res?.body?.getReader && typeof res?.text !== "function" && typeof res?.json === "function") {
    const idle = normIdle(opts?.idleMs ?? DEFAULT_IDLE_MS)
    const cap = normBytes(opts?.maxBytes ?? DEFAULT_MAX_BYTES)
    let p
    try { p = Promise.resolve(res.json()).catch(() => null) } catch { p = Promise.resolve(null) }
    p.catch(() => {})
    const r = await raceIdle(p, idle).catch(() => ({ value: null, timedOut: false }))
    if (r.timedOut) return { doc: null, text: "", truncated: true, timedOut: true }
    const value = r.value ?? null
    let text = ""
    try { text = value == null ? "" : (JSON.stringify(value) ?? "") } catch { return { doc: null, text: "", truncated: false, timedOut: false } }
    const cut = cutToBytes(text, cap)
    return { doc: cut.truncated ? null : value, text: cut.text, truncated: cut.truncated, timedOut: false }
  }
  const { text, truncated, timedOut } = await readBodyBounded(res, opts).catch(() => ({ text: "", truncated: false, timedOut: false }))
  let doc = null
  // 截断/超时的正文可能恰好是合法前缀 JSON（如尾部填充空白被切掉），解析它会伪成功（R8）：
  // 不完整正文一律 doc=null，调用方按「读不到」走错误出口；flags 原样透传供上层判定。
  if (!truncated && !timedOut) {
    try { doc = JSON.parse(text) } catch { /* 非 JSON 由调用方按未知内容处理 */ }
  }
  return { doc, text, truncated, timedOut }
}

/** 只读端点：有界判 WAF，不消费原 body；命中记冷却并返回剩余毫秒。
 *  只走 clone()：薄 mock 无 clone 时返回 0（读原 body 会消费它，破坏调用方二次读取）。 */
export async function guardReadOnlyWaf(res, opts = {}) {
  if (typeof res?.clone !== "function") return 0
  const { wafCooldownRemaining, noteWafHit } = await import("./waf.mjs")
  let text = ""
  try { text = (await readBodyBounded(res.clone(), opts)).text } catch { return 0 }
  if (!looksLikeWaf(text)) return 0
  return wafCooldownRemaining() || noteWafHit()
}