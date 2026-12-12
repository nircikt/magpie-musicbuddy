// 凭据解析 / 校验 / 登录换 token
//
// ⚠ 本插件**不自己落盘凭据**。早前有一份 writeBackup 写到 ~/.cache/magpie/：
//   那个目录属于 magpie（插件的规矩是只读），而且它在 plugin-auth.json 之外
//   多留一份明文 token —— 退出登录清不掉，等于凭据泄漏面翻倍。
//   宿主自己的 client.auth.set 就是唯一真源。
import { createHash, randomUUID } from "node:crypto"
import {
  ORIGIN, API_BASE, LOGIN_URL, CLIENT_VERSION,
  HEADER_TOKEN, P_USER_INFO, P_POINTS_CURRENT, SUCCESS_BIZ_CODES,
} from "./constants.mjs"
import { EXPIRED_CODES, redact } from "./errors.mjs"
import { readJsonBounded } from "./body.mjs"

/**
 * 缺/错 X-Account-Id 的判定正则 —— **单一真源**（0.2.38）。
 * 0.2.25（BUG #178）已加英文单词边界排除 identity/subaccount/zid，但当时只改了
 * 本文件，index.mjs 的 chat 路径仍自持 0.2.16 的宽正则 `account.?id`，
 * "account identity invalid" 会被误判 missingAccount（400 重新导入）而真身是
 * 登录失效（401 重登）。现导出共用，chat 与只读面不再各持一份。
 * 上游报错有中英文两种写法（「账号 ID」/ "X-Account-Id"）。
 */
export const MISSING_ACCOUNT_RE = /\bx-account-id\b|账号\s*id\b|\baccount[\s_-]?id\b/i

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
  if (!token && raw && !raw.includes("{") && !raw.startsWith("cookie:") && !/^token:\s*$/i.test(raw)) token = raw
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
  // 0.2.45：有界读（X1）—— 旧版 res.json() 无 idle 无体积上限，错误体挂死时
  // 整条只读面（usage/checkin/insights/作歌轮询）永久挂住，首字节超时管不到 body。
  const { doc } = await readJsonBounded(res, { idleMs: 10_000, maxBytes: 2 * 1024 * 1024 })
  // 0.2.39：code 是上游可控任意文本 —— 实测信封会回显请求头 token（BUG #166 同族），
  // 旧版把任意长 code 原样内插进 reason/错误/fellBackWhy（5000 字无截断、token 直进 GUI）。
  // 单一真源收口：只认短业务码形状（字母数字._- ≤16），其余归 "unknown"（仍非成功码，
  // 走错误出口）；空串保留（= 信封没有 code 字段）。
  const rawCode = String(doc?.code ?? "")
  const code = rawCode === "" || /^[\w.-]{1,16}$/.test(rawCode) ? rawCode : "unknown"
  const message = String(doc?.message ?? doc?.msg ?? "")
  // 0.2.37：与 chat 路径共用成功码白名单（单一真源 constants.SUCCESS_BIZ_CODES）。
  // 旧版只认 code:"0"，上游回 "200"/"success" 时整条只读面集体误报失败。
  // 空 code 不算成功：只读端点的 {} 空信封没有数据，不能当成功（chat 路径另行放行
  // 无 code 的 OpenAI 形状 JSON，那是另一类响应）。
  const ok = doc?.ok === true || doc?.success === true || (code !== "" && SUCCESS_BIZ_CODES.has(code))
  // ⚠ 401 有两种含义，混成一种的后果很严重：
  //   · token 过期      → expired（标账号、要人重登）
  //   · 缺/错 X-Account-Id → missingAccount（请求头问题，重登也修不好，
  //     因为新登录拿到的 token 一样缺这个头）
  // 上游报错有中英文两种写法，正则两样都认（「账号 ID」/ "X-Account-Id"）
  const missingAccount = res.status === 401 && MISSING_ACCOUNT_RE.test(message)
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
    return { ok: false, reason: redact(`网络失败：${e?.message ?? e}`, [token]) }
  }
  if (expired) return { ok: false, reason: `登录失效（code ${code}）` }
  if (!ok) return { ok: false, reason: `校验失败（code ${code}）` }

  const data = doc?.data ?? {}
  const singer = data?.singerInfo ?? doc?.singerInfo ?? data
  const uid = String(singer?.id ?? data?.accountId ?? createHash("sha256").update(token).digest("hex").slice(0, 12))
  const displayName = String(singer?.name ?? data?.displayName ?? "")
  // 尽量从 user/info 里把账号 ID 捞出来（抓包只确认过 localStorage 那份，接口有就更好）
  const guessed = String(data?.accountId ?? data?.account?.id ?? "").replace(/\D/g, "")
  // 0.2.39：显式 accountId 也做 \D 归一（与 guessed 同口径）——"42abc" 原样入库会让
  // X-Account-Id 头带脏值，上游 401 后误标 expired。现有调用方都预归一，这是防御纵深。
  const acc = String(accountId ?? "").replace(/\D/g, "") || guessed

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
    // 0.2.38：上游 message 可控且实测会回显请求头 token（BUG #166）。这两条 reason
    // 经登录 callback → browser-login lastError / 粘贴登录错误直接进 GUI，必须脱敏。
    if (p.missingAccount) {
      return { ok: false, reason: `账号 ID 不被上游接受：X-Account-Id 必须是这个 token 对应的正整数 accountId（上游原话：${redact(p.message, [token]).slice(0, 80)}）` }
    }
    if (p.expired) return { ok: false, reason: `登录失效（code ${p.code}）` }
    if (!p.ok) {
      return { ok: false, reason: `账号 ID 校验失败（code ${p.code}）：${redact(p.message, [token]).slice(0, 120)}` }
    }
  } catch (e) {
    return { ok: false, reason: redact(`账号 ID 校验失败：${e?.message ?? e}`, [token]) }
  }

  return { ok: true, creds: { token, uid, accountId: acc, displayName, source: "paste" } }
}

// ─── 短信/QQ/微信换票原语已删（0.2.21，第七轮）────────────────────────────────
// sendSms / mobileLogin / qqExchange / wxExchange 全仓库零引用（含测试与导出面），
// 与 0.2.13 删 dailyGrant 同口径：不留没有调用方、没有测试覆盖的登录代码路径。
// 端点存档（逆向事实，常量仍在 constants.mjs）：
//   · POST /openapi/musicbuddy/sms/verifycode/sendByPhoneVerify（type 34=登录 35=绑定）
//     —— 强制腾讯滑块 ticket/randstr，纯文本 prompt 走不通（实测 010001「消息校验凭据不能为空」）
//   · POST /openapi/musicbuddy/mobile/login {phone, identifycode}
//   · POST /passport/v1/qqunion/login {code, redirectUri, namespace:"musicbuddy"}
//   · GET  /passport/v1/wx/quickAppLogin?code&loginType=1&tenant=musician&namespace=musicbuddy
// 手机号/QQ/微信登录一律走「浏览器登录」（隔离 Chromium 完成滑块后 CDP 抓 token）。

export { LOGIN_URL }
