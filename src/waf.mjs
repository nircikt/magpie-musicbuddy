// 上游 WAF（腾讯 WAF）拦截的识别与退避。
//
// 为什么单独一个模块：这不是「上游出错了」，而是「上游门口的风控把请求挡了」，
// 两者要用完全不同的策略处理。实测事故（2026-12-09）：
//
//   · 上游被 WAF 挡时返回 **HTTP 501 + 一整页 HTML**（内含 waf.tencent.com/501page.html）。
//   · 旧代码把 501 当普通 5xx **重试一次** ⇒ 同一个必被挡的请求撞两次，
//     加倍请求频率、加重风控。
//   · 旧 codeOfStatus 把 501 映射成 not_implemented（「功能未实现」），
//     并把那页 HTML 原样当错误消息抛给用户 ⇒ 用户看到一堆 <script>，
//     完全不知道发生了什么，也不知道该等还是该改。
//   · agent 收到误导性错误后继续重试 ⇒ 连续撞墙 ⇒ 宿主把 provider
//     自动暂停直至置 off ⇒ 网关不再暴露模型 ⇒ 表现为「这个插件的模型用不了」。
//
// 正确策略：识别 → 不重试 → 进入冷却（指数退避）→ 冷却期内快速失败并说人话。
// 冷却期内**不打上游**，这是打断恶性循环的关键：既保护账号风控，
// 也让宿主拿到 429 而不是 5xx，从而退避而非判定服务不可用。

/** 冷却：首次 30 秒，连续命中翻倍，封顶 5 分钟。成功一次即清零。 */
const BASE_COOLDOWN_MS = 30_000
const MAX_COOLDOWN_MS = 5 * 60_000

// ⚠ 账本挂 globalThis（与 agui.mjs 的计费账本同口径）：宿主可能在同一进程里
//   各加载一份本插件（GUI + 网关），模块级 `let hits/until` 会让两个实例各退避各的，
//   一个实例冷却、另一个还在打上游 —— 风控只会更严。
const W = (globalThis.__mbWaf ??= { hits: 0, until: 0 })

/**
 * 是否是腾讯 WAF 的拦截页。
 * 只认特征串，不认状态码 —— 状态码可能变（501/403/200 都见过风控页），
 * 而页面特征是稳定的。
 */
export function looksLikeWaf(text) {
  const s = String(text ?? "")
  return /waf\.tencent\.com|501page\.html|waf.tencent/i.test(s)
}

/** 剩余冷却毫秒；0 表示可以正常请求。 */
export function wafCooldownRemaining(now = Date.now()) {
  return Math.max(0, W.until - now)
}

/** 记一次 WAF 命中，设置/延长冷却。返回本次冷却毫秒。 */
export function noteWafHit(now = Date.now()) {
  W.hits += 1
  const ms = Math.min(BASE_COOLDOWN_MS * 2 ** (W.hits - 1), MAX_COOLDOWN_MS)
  W.until = now + ms
  return ms
}

/** 请求成功 ⇒ 风控已放行，清零退避。 */
export function clearWaf() {
  W.hits = 0
  W.until = 0
}

/** 供测试重置内部状态。 */
export function resetWafForTest() {
  clearWaf()
}

/** 给用户看的人话（不含 HTML、不含 traceId）。 */
export function wafMessage(remainingMs) {
  const secs = Math.ceil(remainingMs / 1000)
  return `MusicBuddy 上游风控（腾讯 WAF）暂时拦下了请求，不是登录问题也不是内容问题。已自动退避 ${secs} 秒，稍后重试即可；期间请不要连续重发，连续撞风控会让风控更严。`
}
