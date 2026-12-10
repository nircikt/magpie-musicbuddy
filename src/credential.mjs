// 凭据解析 / 校验 / 登录换 token
//
// ⚠ 本插件**不自己落盘凭据**。早前有一份 writeBackup 写到 ~/.cache/magpie/：
//   那个目录属于 magpie（插件的规矩是只读），而且它在 plugin-auth.json 之外
//   多留一份明文 token —— 退出登录清不掉，等于凭据泄漏面翻倍。
//   宿主自己的 client.auth.set 就是唯一真源。
import { createHash, randomUUID } from "node:crypto"
import {
  ORIGIN, API_BASE, LOGIN_URL, CLIENT_VERSION,
  HEADER_TOKEN, P_SMS_SEND, P_MOBILE_LOGIN,
  P_QQ_LOGIN, P_USER_INFO, P_WX_QUICK, P_POINTS_CURRENT,
} from "./constants.mjs"
import { EXPIRED_CODES } from "./errors.mjs"

/** 三级回退解析凭据：access 前缀 → metadata.token → 裸 token。 */
export function credsOf(auth) {
  if (!auth) return {}
  const meta = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const raw = String(auth.access ?? auth.key ?? auth.token ?? "").trim()
  const fromPrefix = raw.startsWith("token:") ? raw.slice("token:".length).trim() : ""
  const cookiePrefix = raw.startsWith("cookie:") ? raw.slice("cookie:".length).trim() : ""
  let token = fromPrefix || String(meta.token ?? "").trim()
  // 从 cookie 头里提取 tme-header-token / musicBuddyHeaderToken
  if (!token && cookiePrefix) {
    const m = cookiePrefix.match(/(?:tme-header-token|musicBuddyHeaderToken)=([^;]+)/i)
    if (m) token = m[1].trim()
  }
  if (!token && raw && !raw.includes("{") && !raw.startsWith("cookie:")) token = raw
  const uid = String(meta.uid ?? auth.uid ?? "") || (token ? createHash("sha256").update(token).digest("hex").slice(0, 12) : "")
  return {
    token,
    uid,
    // ⚠ 兼容 0.1.3 及更早写的账号记录：accountId 在顶层，metadata 里没有。
    //   新版 recordOf 写到 metadata.accountId，但旧凭据不会被重写；只读 meta.accountId
    //   会把老账号误判成「缺 X-Account-Id」，登录态明明有效却发不出消息。
    accountId: String(meta.accountId ?? auth.mbAccountId ?? auth.accountId ?? ""),
    displayName: String(meta.displayName ?? auth.accountId ?? auth.name ?? ""),
    phone: String(meta.phone ?? ""),
    source: String(meta.source ?? ""),
  }
}

/** magpie 账号记录（顶层字段 + 精简 metadata） */
export const recordOf = ({ token, uid, accountId = "", displayName = "", phone = "", source = "" }) => ({
  type: "oauth",
  access: `token:${token}`,
  refresh: "",
  // ⚠ 必须是 0：MusicBuddy 没有 refresh 端点（契约：expires 为 0 或不存在 ⇒ 永不续期）。
  //   早前写 Date.now()+30 天，意味着第 30 天宿主开始按 refreshLead 反复调 refresh，
  //   而它永远返回 undefined —— 契约把「到期了却什么都没换回来」算作一次失败续期，
  //   于是 30s→30min 退避重试，日志里全是无意义的续期失败。真实失效靠 401 兜底。
  expires: 0,
  uid,
  accountId: displayName || uid,
  metadata: { kind: "token", token, uid, accountId: String(accountId ?? ""), displayName, phone, source },
})

export function successOf(creds, extra = {}) {
  // type 必须最后写：recordOf 带 type:"oauth"，放前面会覆盖 success（BUG #3 类问题）
  return { ...recordOf(creds), ...extra, type: "success" }
}

/** 自持备份已移除：见文件头的说明（凭据只由宿主保管）。 */

// ─── 公共请求头构造 ──────────────────────────────────────────────────────────
export function mbHeaders(token, accountId = "", extra = {}) {
  const h = {
    "Content-Type": "application/json;charset=utf-8",
    Accept: "application/json, text/plain, */*",
    Origin: ORIGIN,
    Referer: `${ORIGIN}/app`,
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    "X-MusicBuddy-Client-Version": CLIENT_VERSION,
  }
  if (token) {
    h[HEADER_TOKEN] = token
    h["tme-header-herf"] = `${ORIGIN}/app`
    h["tme-header-trace"] = randomUUID().replaceAll("-", "")
    h["tme-source-platform"] = "web"
    // AG-UI / 积分接口强制要求：缺了它一律 401「请求头 X-Account-Id 必须为正整数」
    if (accountId) h["X-Account-Id"] = String(accountId)
  }
  return { ...h, ...extra }
}

/**
 * 统一 fetch 出口（K6/M8）：显式注入 > 宿主工厂挂的 globalThis.__mbFetchImpl > 原生 fetch。
 * 只读通道（insights / daily-usage）缺省走它：宿主注入 fetch 后不改调用点也生效。
 * globalThis 在**调用时**动态求值，单测 mock globalThis.fetch / __mbFetchImpl 都照常生效。
 */
export const mbFetch = (fetchImpl) =>
  fetchImpl ?? ((...a) => (globalThis.__mbFetchImpl ?? globalThis.fetch)(...a))

/** 统一业务响应解析：HTTP200 + code 090001 = 未登录。 */
export async function parseMb(res) {
  let doc
  try { doc = await res.json() } catch { doc = null }
  const code = String(doc?.code ?? "")
  const message = String(doc?.message ?? doc?.msg ?? "")
  const ok = doc?.ok === true || doc?.success === true || code === "0"
  // ⚠ 401 有两种含义，混成一种的后果很严重：
  //   · token 过期      → expired（标账号、要人重登）
  //   · 缺/错 X-Account-Id → missingAccount（请求头问题，重登也修不好，
  //     因为新登录拿到的 token 一样缺这个头）
  // 上游报错有中英文两种写法，正则两样都认（「账号 ID」/ "X-Account-Id"）
  const missingAccount = res.status === 401 && /x-account-id|账号\s*id|account.?id/i.test(message)
  // 登录失效业务码（login-re 实测集合，真源 errors.mjs）：100007 / 040003 / 090001；HTTP401 同义
  const expired = !missingAccount &&
    (EXPIRED_CODES.includes(code) || res.status === 401)
  return { doc, ok, expired, missingAccount, code, message }
}

/**
 * 校验 token 是否可用。
 *
 * ⚠ 只打 /user/info 是不够的：那个端点**不需要 X-Account-Id**，token 对、accountId
 *   空或写错时它照样 200。于是「校验通过 → 保存 → 所有 AG-UI 请求 401」，
 *   用户只会看到登录成功却什么都发不出去。所以拿到 accountId 后必须再验一个
 *   **确实要求这个头**的端点（用 points/current，最轻）。
 */
export async function verifyToken(token, accountId = "", fetchImpl, signal) {
  if (!token) return { ok: false, reason: "空令牌" }
  // 0.2.15：缺省走统一注入链（mbFetch），宿主注入 fetch 的代理环境登录校验不再走原生 fetch
  const f = mbFetch(fetchImpl)
  let doc, ok, expired, code
  try {
    const res = await f(`${API_BASE}${P_USER_INFO}`, {
      headers: mbHeaders(token, accountId),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    })
    ;({ doc, ok, expired, code } = await parseMb(res))
  } catch (e) {
    return { ok: false, reason: `网络失败：${e?.message ?? e}` }
  }
  if (expired) return { ok: false, reason: `登录失效（code ${code}）` }
  if (!ok) return { ok: false, reason: `校验失败（code ${code}）` }

  const data = doc?.data ?? {}
  const singer = data?.singerInfo ?? doc?.singerInfo ?? data
  const uid = String(singer?.id ?? data?.accountId ?? createHash("sha256").update(token).digest("hex").slice(0, 12))
  const displayName = String(singer?.name ?? data?.displayName ?? "")
  // 尽量从 user/info 里把账号 ID 捞出来（抓包只确认过 localStorage 那份，接口有就更好）
  const guessed = String(data?.accountId ?? data?.account?.id ?? "").replace(/\D/g, "")
  const acc = String(accountId ?? "").trim() || guessed

  if (!acc) {
    return {
      ok: false,
      reason: "这个令牌可用，但缺少账号 ID（X-Account-Id）。AG-UI 接口缺它一律 401 —— 请在第二个输入框填写 localStorage 里 musicBuddyHeaderToken:account 的 accountId 数字，或改用浏览器登录自动抓取。",
    }
  }

  // 真验一次要求 X-Account-Id 的端点
  try {
    const probe = await f(`${API_BASE}${P_POINTS_CURRENT}`, {
      headers: mbHeaders(token, acc),
      // 用户取消登录要立刻生效：第二探针同样尊重传入 signal（此前只挂 15s 超时，取消仍拖满）
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    })
    const p = await parseMb(probe)
    if (p.missingAccount) {
      return { ok: false, reason: `账号 ID 不被上游接受：X-Account-Id 必须是这个 token 对应的正整数 accountId（上游原话：${p.message.slice(0, 80)}）` }
    }
    if (p.expired) return { ok: false, reason: `登录失效（code ${p.code}）` }
    if (!p.ok && !p.doc?.data) {
      return { ok: false, reason: `账号 ID 校验失败（code ${p.code}）：${p.message.slice(0, 120)}` }
    }
  } catch (e) {
    return { ok: false, reason: `账号 ID 校验失败：${e?.message ?? e}` }
  }

  return { ok: true, creds: { token, uid, accountId: acc, displayName, source: "paste" } }
}

// ─── 手机验证码登录 ──────────────────────────────────────────────────────────
/** 发送短信验证码。type: 34=登录, 35=绑定（前端字面量） */
export async function sendSms(phone, { type = 34, ticket = "", randstr = "", countryCode = "+86", fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ORIGIN}${P_SMS_SEND}`, {
    method: "POST",
    headers: mbHeaders(null),
    body: JSON.stringify({ phone, type, ticket, randstr, countryCode }),
    signal: AbortSignal.timeout(20_000),
  })
  const { doc, ok, code } = await parseMb(res)
  return { ok, doc, code }
}

/** 手机号 + 验证码登录 → token */
export async function mobileLogin(phone, identifycode, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ORIGIN}${P_MOBILE_LOGIN}`, {
    method: "POST",
    headers: mbHeaders(null),
    body: JSON.stringify({ phone, identifycode }),
    signal: AbortSignal.timeout(20_000),
  })
  const { doc, ok, code, expired } = await parseMb(res)
  // token 可能在 data.token / data / token；前端把响应 data 当字符串 token
  const token = typeof doc?.data === "string" ? doc.data : String(doc?.data?.token ?? doc?.token ?? "")
  if (!ok || !token) return { ok: false, reason: `登录失败（code ${code}）`, doc }
  const creds = { token, uid: createHash("sha256").update(token).digest("hex").slice(0, 12), phone, displayName: phone, source: "sms" }
  return { ok: true, creds, doc, expired }
}

// ─── QQ / 微信授权码换 token ─────────────────────────────────────────────────
/** QQcode → token：POST /passport/v1/qqunion/login {code, redirectUri, namespace:"musicbuddy"} */
export async function qqExchange(code, redirectUri, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${ORIGIN}${P_QQ_LOGIN}`, {
    method: "POST",
    headers: mbHeaders(null),
    body: JSON.stringify({ code, redirectUri, namespace: "musicbuddy" }),
    signal: AbortSignal.timeout(20_000),
  })
  let doc
  try { doc = await res.json() } catch { doc = null }
  const token = typeof doc?.data === "string" ? doc.data : String(doc?.data?.token ?? "")
  if (!token) return { ok: false, reason: `QQ 换票失败（HTTP ${res.status}）`, doc }
  const creds = { token, uid: createHash("sha256").update(token).digest("hex").slice(0, 12), displayName: "", source: "qq" }
  return { ok: true, creds, doc }
}

/** 微信快捷登录 code → token：GET /passport/v1/wx/quickAppLogin?code&loginType=1&tenant=musician&namespace=musicbuddy */
export async function wxExchange(code, { fetchImpl = fetch } = {}) {
  const url = new URL(`${ORIGIN}${P_WX_QUICK}`)
  url.searchParams.set("code", code)
  url.searchParams.set("loginType", "1")
  url.searchParams.set("tenant", "musician")
  url.searchParams.set("namespace", "musicbuddy")
  const res = await fetchImpl(url.toString(), { headers: mbHeaders(null), signal: AbortSignal.timeout(20_000) })
  let doc
  try { doc = await res.json() } catch { doc = null }
  const token = typeof doc?.data === "string" ? doc.data : String(doc?.data?.token ?? "")
  if (!token) return { ok: false, reason: `微信换票失败（HTTP ${res.status}）`, doc }
  const creds = { token, uid: createHash("sha256").update(token).digest("hex").slice(0, 12), displayName: "", source: "wechat" }
  return { ok: true, creds, doc }
}

export { LOGIN_URL }
