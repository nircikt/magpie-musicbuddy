// 错误出口：状态码 + code + message 三件齐全，宿主/agent/用户各能做出下一步决定。
// 词表来自 MYCF711/magpie-plugin-scaffold 的 ERROR-CODES.md v1（冻结）。
//
// 为什么必须三个都给：
//   · 只有 message → 宿主不知道该退避还是换号，只能瞎猜
//   · 只有 status  → agent 只会说「模型不可用」，真实原因可能是超时
//   · 只有 code    → 用户看不懂

export const CODES = {
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  /** 缺/错 X-Account-Id：是请求头配置问题，不是登录失效 —— 重登修不好。
   *  ⚠ 词表纪律：ERROR-CODES v1 是冻结的，不许自造 code。这类归 invalid_request（400），
   *  区别靠 message 说清，不靠新 code。 */
  missingAccount: "invalid_request",
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  rateLimited: "rate_limited",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  /** 上游风控/审核拦截（实测 RUN_ERROR code=safety_revoke）：是内容问题，
   *  重试和换号都没用，必须 400 让人改内容 */
  auditBlocked: "audit_blocked",
  internalError: "internal_error",
  notImplemented: "not_implemented",
}

/** code → 默认状态码。未知 code 落 502（上游给了错误体但归不了类）。 */
export const STATUS_OF = {
  [CODES.signInRequired]: 401,
  [CODES.sessionExpired]: 401,
  [CODES.invalidRequest]: 400,
  [CODES.modelNotFound]: 404,
  [CODES.rateLimited]: 429,
  [CODES.upstreamUnavailable]: 503,
  [CODES.upstreamTimeout]: 504,
  [CODES.upstreamError]: 502,
  [CODES.auditBlocked]: 400,
  [CODES.internalError]: 502,
  [CODES.notImplemented]: 501,
}

/**
 * 把可能出现在上游原文里的凭据遮蔽掉。
 *
 * 为什么需要：错误要保留上游原文（否则没人能诊断），但上游有时会把请求头
 * 回显在错误体里。两者冲突时优先保护凭据 —— 错误信息进日志、进 GUI、进 issue。
 */
export function redact(text, secrets = []) {
  let out = String(text ?? "")
  for (const s of secrets) {
    const v = String(s ?? "")
    // 太短的值（如 1 位的 accountId）整段替换会把错误信息打成马赛克，跳过
    if (v.length < 8) continue
    out = out.split(v).join(`${v.slice(0, 4)}…${v.slice(-2)}`)
  }
  return out
}

/** HTTP status 夹取（0.2.40，R5-chat P2-1）：上游可控的 error.status 可能是 1000/-5/199/
 *  600/true 等越界值，直接进 new Response({status}) 会抛 RangeError，让 loader.fetch reject
 *  而非返回 Response（宿主拿不到任何错误体）。统一夹到 [200,599]，越界/非数回退 fallback。 */
export const clampStatus = (st, fallback) => {
  const n = Number(st)
  return Number.isFinite(n) && n >= 200 && n <= 599 ? Math.trunc(n) : fallback
}

/**
 * @param {string} message 必须保留上游原文（可加中文前缀），不许只写「服务异常」
 * @param {string} code    CODES 里的值
 * @param {{status?: number, signIn?: "kept"|"expired"|"renewed", headers?: Record<string,string>}} [opts]
 */
export function errorResponse(message, code = CODES.upstreamError, { status, signIn = "kept", headers } = {}) {
  const st = clampStatus(status, STATUS_OF[code] || 502)
  return new Response(JSON.stringify({
    error: { message: String(message ?? ""), type: "error", code, status: st },
  }), {
    status: st,
    headers: {
      "content-type": "application/json",
      // 非登录问题的 401 必须带 kept，否则宿主会把账号永久标成要重新登录
      ...(signIn ? { "x-magpie-sign-in": signIn } : {}),
      // 429 带 Retry-After（默认兜底 60，调用方可覆盖）：宿主退避而不是指数重试放大
      ...(st === 429 ? { "retry-after": "60" } : {}),
      ...(headers ?? {}),
    },
  })
}

/** 从上游 HTTP 状态挑 code（只用于「上游回了非 2xx」这类） */
export function codeOfStatus(status) {
  // 只有 401 才是登录失效。403 是权限/风控/内容拒绝，不能标 expired 逼用户重登。
  if (status === 401) return CODES.sessionExpired
  if (status === 403) return CODES.upstreamError
  if (status === 404) return CODES.modelNotFound
  if (status === 429) return CODES.rateLimited
  if (status === 501) return CODES.notImplemented
  if (status === 504) return CODES.upstreamTimeout
  if (status >= 500) return CODES.upstreamUnavailable
  if (status >= 400) return CODES.invalidRequest
  return CODES.upstreamError
}

/** 网络层异常（fetch 抛出）→ 超时 504 / 其它 503 */
export function fromNetworkError(e) {
  const name = String(e?.name ?? "")
  const msg = String(e?.message ?? e)
  if (name === "TimeoutError" || name === "AbortError") {
    return { status: 504, code: CODES.upstreamTimeout, signIn: "kept", message: `等待 MusicBuddy 响应超时：${msg}` }
  }
  return { status: 503, code: CODES.upstreamUnavailable, signIn: "kept", message: `连不上 MusicBuddy：${msg}` }
}

/** 流式错误帧：ERROR-CODES R6 要求帧里同时带 code 和 status */
export function errorFrame(message, code = CODES.upstreamTimeout, { status } = {}) {
  return {
    error: {
      message: String(message ?? ""),
      type: "upstream_error",
      code,
      status: clampStatus(status, STATUS_OF[code] || 504),
    },
  }
}

/** AG-UI RUN_ERROR 的 code → 本插件的 code。
 *  safety_revoke 是内容被风控拦（400），不是上游故障（502）——
 *  报成 502 会让宿主换号重试，而同样的内容换到哪个号都会被拦。 */
export function codeOfRunError(upstreamCode, message = "") {
  const c = String(upstreamCode ?? "")
  if (c === "safety_revoke" || /safety|违规|内容生成异常/i.test(String(message))) return CODES.auditBlocked
  if (c === "rate_limited") return CODES.rateLimited
  if (c === "timeout") return CODES.upstreamTimeout
  // R8：登录失效精确业务码 → session_expired（401，宿主据此标 expired），不再降 502。
  if (EXPIRED_CODES.includes(c)) return CODES.sessionExpired
  // 已知词表码原样透传（上游 200 SSE 错误信封可能直接携带本词表的 code）。
  if (Object.hasOwn(STATUS_OF, c)) return c
  return CODES.upstreamError
}

/** 业务码 → 是否登录失效（login-re 实测集合）。
 *  单一真源：constants.mjs 从这里重导出（旧 import 路径兼容），credential.parseMb 也用它。
 *  别再在任何文件里硬编码第二份数组。 */
export const EXPIRED_CODES = ["090001", "100007", "040003"]
