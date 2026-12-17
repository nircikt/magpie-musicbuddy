// magpie provider plugin —— MusicBuddy（腾讯音乐 AI 音乐创作平台）反代插件
//
// 逆向依据：musicbuddy-re/evidence/{api-map.md,agui-protocol.md,login-flow.md}
// 工厂钩子：config / provider.models / "chat.headers" / auth.{provider,icon,options,methods,refresh,loader,usage}
// loader.fetch 把 OpenAI 请求翻译成 AG-UI，再把 AG-UI SSE 翻译回 OpenAI chunk。
//
// 契约依据（本机 magpie 0.1.5560 二进制内嵌的插件契约，见参考实现）：
//   · config 路径读 `limit.context` / `limit.output`，不读 `context` / `maxTokens`
//   · provider.models 的返回值**原样**当 Model 用，要 `api` + `capabilities` 全套
//   · usage 顶层 balance 只认字符串；窗口 balance 只认数字；没有 used 的窗口路由不计入
//   · expires 为 0 ⇒ 永不续期（没有 refresh 端点的插件必须这么写）
//   · auth.options 是**布尔开关**，default 只认 true/false

import { createHash, randomUUID } from "node:crypto"
import {
  PROVIDER, PROVIDER_NAME, API_BASE, ICON, CLIENT_VERSION,
  staticModels, DEFAULT_MODEL,
  P_POINTS_CURRENT, P_POINTS_CONSUMPTIONS, P_POINTS_EXPIRATIONS, P_CHAT, LOGIN_URL, INVITE_URL,
  P_SESSION_BOOTSTRAP,
  MAX_FORWARDED_USER_CHARS, MAX_FORWARDED_SYSTEM_CHARS, MAX_TOOL_RESULT_CHARS, CONTEXT_REPLAY_MAX_CHARS, SUCCESS_BIZ_CODES, capForUpstream, num,
  REASONING_MODELS,
} from "./src/constants.mjs"
import {
  credsOf, recordOf, successOf, mbHeaders,
  verifyToken, parseMb, MISSING_ACCOUNT_RE,
} from "./src/credential.mjs"
import {
  loadModels, createSession, openaiToAgui, translateAguiStream, translateAguiJson, flattenContent, peekAguiStream, isReminderMessage, historyTranscript, modelCandidates
} from "./src/agui.mjs"
import { browserTokenLogin } from "./src/browser-login.mjs"
import { looksLikeWaf, wafCooldownRemaining, noteWafHit, clearWaf, wafMessage, guardReadOnlyWaf } from "./src/waf.mjs"
import { readBodyBounded, readTextBounded } from "./src/body.mjs"
import { bridgeSystemSection, bridgeUserNote, bridgeIdentityNote, normalizeClientTools, selectPromptTools, parseActions, hasToolMarkup, looksLikeToolIntent, capabilityDenial, personaDenial, DENIAL_CORRECTION, toolCallJsonResponse, toolCallSseResponse, contentJsonResponse, contentSseResponse, localPersonaAnswer, IDENTITY_LINE } from "./src/toolbridge.mjs"
import { routeLocalAction } from "./src/localactions.mjs"
import { todayConsumption, dailyUsageWindow, isToday } from "./src/daily-usage.mjs"
import { handleAudioSpeech, lastSongTask, songTaskStatus } from "./src/audio.mjs"
import { referralProgress, hotspotTopics, worksOverview, messagesDigest, toolPrices, claimReferralRewards } from "./src/insights.mjs"
import { CODES, errorResponse, codeOfStatus, fromNetworkError, EXPIRED_CODES, redact, STATUS_OF, clampStatus } from "./src/errors.mjs"

const snapshotModels = () => staticModels()
const QUOTA_ACTIONS = [
  { id: "points", label: "查消费明细" },
  { id: "hotspot", label: "热点选题" },
  { id: "works", label: "作品数据" },
  { id: "referral-claim", label: "领邀请奖励" },
]

// 契约的 auth.options 只支持布尔开关，数字型会被归一成 false（`o.default === true`），
// 所以超时用常量，不放 options。
const TIMEOUT_MS = 180_000
const LOGIN_TIMEOUT_MS = 5 * 60_000

// 桥接探测窗口（0.2.13）：流式请求先缓存前 ~400 字符文本探测动作信号。
// 窗口内有动作 ⇒ 照旧聚合走 tool_calls；没有 ⇒ 真流式透传（首字节不再等全轮）。
// 窗口之后才出现的动作按普通正文走 —— 宁可漏判不可错判（与本地路由同哲学）。
const BRIDGE_PEEK_CHARS = 400
// 无论客户端 system prompt 多长，都给工具桥规则/清单保留的最小预算。
const BRIDGE_SYSTEM_MIN = 1600

// 站点账号行显示「并发 8」，这是上游给这个账号的事实额度
const MAX_CONCURRENCY = 8

// 缺/错 X-Account-Id 的判定：**单一真源 credential.MISSING_ACCOUNT_RE**（0.2.38）。
// 旧版本文件自持 0.2.16 的宽正则 `account.?id`，0.2.25（BUG #178）只修了 credential
// 那份，chat 路径漏改 ⇒ "account identity invalid" 被误判 missingAccount（400 重新导入）
// 而真身是登录失效（401 重登）。403 仍只认字面 X-Account-Id（403 多为权限/内容/风控，
// 宽正则易误伤）。
const MISSING_ACCOUNT_403_RE = /X-Account-Id/i

// HTTP 200 + 业务码信封里的「成功码」白名单：单一真源 constants.SUCCESS_BIZ_CODES
// （0.2.37 起 credential.parseMb 也用它，两条路径不再各持一份）。

// 模型目录缓存：60 秒。宿主短时间内会连续调 models 钩子。
const MODEL_TTL_MS = 60_000
// 失败短 TTL（0.2.17，第三轮猎查）：上游故障期宿主仍会反复调 models 钩子，
// 失败不缓存时每次调用都打一次上游（各带 15s 超时），放大限流/风控面。
// 失败兜底缓存 30 秒；refresh:true（用户明确刷新）绕过。
const MODEL_FAIL_TTL_MS = 30_000

/**
 * 上游请求出口（统一 WAF 判定 + 冷却记账）。
 *
 * ⚠ POST 绝不重试（契约铁律）：chat/作歌确认都是**扣费动作**，上游 5xx 时
 *   那一轮可能已经跑了一半，重发 = 双倍计费。429  likewise 交给宿主退避。
 *   0.2.40：重试循环已删（全部调用点 retries 恒 0，退避分支永不可达＝死代码）。
 * 取消要立刻停，不能把用户已经放弃的请求又发一遍。
 */
// 宿主注入的 fetch 优先（绕开 Bun 启动固化的代理，M8）；没注入时动态读 globalThis.fetch，
// 单测 mock globalThis.fetch 才生效（捕获快照会让 mock 失效）。
// ⚠ 0.2.12（D5）：注入点挂 globalThis，不再用模块级变量。宿主可能在同一进程里
//   各加载一份本插件（GUI + 网关），模块级 `let injectedFetch` 会被后建实例覆盖，
//   先建实例的请求就用错实现（账本已按同一口径挂 globalThis，见 agui.mjs）。
const upstreamFetch = (url, init) => (globalThis.__mbFetchImpl ?? globalThis.fetch)(url, init)

/** 剥 token:/Bearer 前缀。迭代处理复合顺序（"token: Bearer x" / "Bearer token: x"）：
 *  单次链式 replace 会因前缀剥离后留下的前导空格漏剥第二个前缀，上游收到
 *  "Bearer x" 当 token 一律 401，有效令牌被误判失效。 */
const stripTokenPrefixes = (raw) => {
  let v = String(raw ?? "").trim()
  for (let i = 0; i < 3; i++) {
    const next = v.replace(/^token:/i, "").replace(/^Bearer\s+/i, "").trim()
    if (next === v) break
    v = next
  }
  return v
}
/** 调用方取消只结束自己的等待，不取消共享请求或改变共享缓存。 */
function raceCallerSignal(pending, signal) {
  if (!signal) return pending
  const cancelled = () => ({ error: "额度读取已取消", windows: [], signIn: "kept" })
  if (signal.aborted) return Promise.resolve(cancelled())
  return new Promise((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener("abort", onAbort); resolve(cancelled()) }
    signal.addEventListener("abort", onAbort, { once: true })
    pending.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value) },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error) },
    )
  })
}

/** 共享额度读取的调用方登记：只有最后一个等待方取消时才 abort 上游子请求。 */
function trackUsageCaller(work, signal) {
  if (!work) return () => {}
  const callers = (work.__callers ??= new Set())
  // 没有 signal 的调用方同样算一个等待者：不能让前一个可取消调用方
  // 取消时把共享请求 abort 掉，导致搭车方也被取消。
  if (!signal) {
    const keep = () => {}
    callers.add(keep)
    return () => callers.delete(keep)
  }
  const onAbort = () => {
    callers.delete(onAbort)
    // 让同一 tick 内刚发起/刚搭车的调用方先完成登记；仍然为空才真正 abort。
    setTimeout(() => {
      if (callers.size === 0) {
        try { work.abort() } catch {}
      }
    }, 0)
  }
  callers.add(onAbort)
  if (signal.aborted) onAbort()
  else signal.addEventListener("abort", onAbort, { once: true })
  return () => {
    callers.delete(onAbort)
    signal.removeEventListener("abort", onAbort)
  }
}

async function fetchWithRetry(url, init, { retries = 0, signal } = {}) {
  // 0.2.40（臃肿清理 A4）：旧版带重试/退避循环，但全部调用点 retries 恒 0 ⇒ 循环恒单圈、
  // retriable/body.cancel/Retry-After/sleep 分支永不可达（死代码，~18 行）。删掉循环把
  // 「POST 绝不重试」铁律钉死。retries 参数保留只为调用点签名兼容（恒 0，无重试语义）。
  if (signal?.aborted) throw Object.assign(new Error("请求已取消"), { aborted: true })
  const res = await upstreamFetch(url, init)
  // ⚠ WAF 拦截（501 + HTML 风控页）**绝不能重试**：同一个请求必然再被挡，
  //   重试只是加倍撞风控，把账号推向更严的封禁，最终让宿主把 provider 置 off。
  //   这里靠页面特征判断，不靠状态码（风控页的状态码并不稳定）。
  //   命中即记账冷却 —— 放在出口统一做，chat 与作歌两条路都受保护。
  const ct = res.headers?.get?.("content-type") ?? ""
  // 风控页状态码不稳定（501/403/200/5xx 都见过）：非流式响应一律过特征判定。
  // SSE/音频流不能 clone().text()（会把整条流缓冲住），跳过。
  const streamish = ct.includes("event-stream") || ct.includes("audio") || ct.includes("octet-stream")
  if (!streamish && (res.status === 501 || res.status === 403 || res.status === 200 || res.status >= 500)) {
    // 0.2.45：peek 也走有界读（X1/X2）—— 旧版 clone().text() 无 idle 无体积上限，
    // 501/200 大页面或挂死体能把每次 chat/audio 出口拖死（首字节超时管不到 body）。
    const peek = await readTextBounded(res.clone(), { idleMs: 10_000, maxBytes: 64 * 1024 })
    if (looksLikeWaf(peek)) noteWafHit()
  }
  return res
}
// ⚠ 陷阱 #90：宿主可能在同一进程里加载两份插件模块（网关对话 + GUI 模型测试）。
// 模块级 Map 会各持一份 → 同 key 并发双打上游、同一会话建两个上游 thread（上下文
// 分裂）、重登清缓存只清自己那份。与 agui.mjs 计费账本 / waf.mjs 同口径挂 globalThis。
const modelCache = (globalThis.__mbModelCache ??= new Map())   // key -> { at, models } | { pending }

// 额度缓存：宿主画卡片会频繁读，每次打两个接口（points + user/info）太浪费。
// 成功 30 秒、失败 5 秒：失败要快速重试，成功没必要。
const USAGE_OK_MS = 30_000
const USAGE_FAIL_MS = 5_000
const usageCache = (globalThis.__mbUsageCache ??= new Map())   // key -> { at, ttl, value } | { pending }
const dailyCache = (globalThis.__mbDailyCache ??= new Map())   // key -> { at, value }  今日消耗（翻页取，比余额贵）
const DAILY_TTL_MS = 60_000
const planCache = (globalThis.__mbPlanCache ??= new Map())     // 会员名（user/info）
const expCache = (globalThis.__mbExpCache ??= new Map())       // 即将过期积分
const PLAN_TTL_MS = 60_000
const EXP_TTL_MS = 60_000

// 重登代际（第七轮）：accountId -> 代数，forgetAccount/refresh 时 +1。
// 纠偏重试这类**没有 pending 登记**的异步写回，无法用「pending 仍是登记的那个」做守卫，
// 用代际判断：请求开始时记一代，写回时代数变了（期间发生过重登）就不写。
// 挂 globalThis 与四缓存同口径（多实例共用同一份代际）。
const authEpoch = (globalThis.__mbAuthEpoch ??= new Map())

// ── AG-UI 会话缓存 ────────────────────────────────────────────────────────
// 上限 500 条 + 30 分钟 TTL：会话 id 由上游签发，攒着不管就是内存泄漏，
// 而且换账号后旧条目永远不会再被读到。
const THREAD_TTL_MS = 30 * 60_000
const THREAD_MOST = 500
const threadCache = (globalThis.__mbThreadCache ??= new Map())

function threadGet(key) {
  const hit = threadCache.get(key)
  if (!hit) return ""
  if (Number.isFinite(hit.at) && Date.now() - hit.at > THREAD_TTL_MS) {
    threadCache.delete(key)
    return ""
  }
  // 命中即续期并**重排**：Map 保持插入顺序，删掉再 set 把它挪到队尾（最新）。
  // 只改 at 不重排时，threadSet 仍按插入顺序淘汰，活跃会话会被误删。
  // ⚠ at 必须同时刷新（0.2.12 改重排时曾把续期丢掉）：TTL 若只按创建时间算，
  //   活跃会话满 30 分钟后的下一轮会命中过期分支 → 新建 thread → 上游上下文丢失（失忆）。
  hit.at = Date.now()
  threadCache.delete(key)
  threadCache.set(key, hit)
  return hit.id
}

function threadSet(key, id) {
  threadCache.set(key, { id, at: Date.now() })
  // 真 LRU：从队头（最久未用）开始丢，而不是按最初插入顺序。
  while (threadCache.size > THREAD_MOST) {
    const oldest = threadCache.keys().next().value
    if (oldest === undefined) break
    threadCache.delete(oldest)
  }
}

export const MusicBuddyPlugin = async ({ client, magpie } = {}, options = {}) => {
  // ⚠ 注入点必须写 globalThis：模块级 `let injectedFetch` 已删，ESM 严格模式下
  //   残留赋值会直接 ReferenceError，插件连实例化都做不到。
  //   多实例场景（GUI + 网关同进程各加载一份）后者覆盖前者是预期——账本口径
  //   已与 agui.mjs / waf.mjs 统一挂 globalThis；没注入时 upstreamFetch 动态
  //   回落 globalThis.fetch，单测 mock 仍然生效。
  if (typeof options?.fetch === "function") globalThis.__mbFetchImpl = options.fetch
  const log = (message, level = "info") => {
    try { client?.app?.log?.({ service: PROVIDER, level, message }) } catch {}
  }

  // 重登/换号后的缓存失效（persist 与 import 共用）：旧 thread 绑在旧会话上，
  // 旧额度是旧账号的数。thread 的键是 `${accountId}\u0000${sessionID}`，分隔符是 NUL。
  const forgetAccount = (acc) => {
    if (!acc) return
    // 代际 +1：在途的纠偏重试等异步写回据此放弃落缓存（第七轮）
    authEpoch.set(acc, (authEpoch.get(acc) ?? 0) + 1)
    for (const k of [...threadCache.keys()]) if (k.startsWith(`${acc}\u0000`)) threadCache.delete(k)
    // 模型目录键带 token 后缀（acc|tokenLast8）：只删新 token 键会把旧 token 键永久留下
    // （无人再读、无淘汰，随重登次数累积）。按账号前缀全清，与 thread 同款（第十四轮）。
    // 在途 pending 被清后，其写回守卫（pending 仍是登记的那个）自然失效，不会写回陈旧目录。
    for (const k of [...modelCache.keys()]) if (k.startsWith(`${acc}|`)) modelCache.delete(k)
    // 0.2.45（O8）：usage/daily 的键同样带 token 代际（acc|tokenLast8 / daily|acc|tokenLast8），
    // 按账号前缀全清 —— 只删当前代会把旧 token 的余额/消耗永久留下（无淘汰、内存累积）。
    for (const k of [...usageCache.keys()]) if (k === acc || k.startsWith(`${acc}|`)) usageCache.delete(k)
    for (const k of [...dailyCache.keys()]) if (k === `daily|${acc}` || k.startsWith(`daily|${acc}|`)) dailyCache.delete(k)
    for (const k of [...planCache.keys()]) if (k.startsWith(`${acc}|`)) planCache.delete(k)
    for (const k of [...expCache.keys()]) if (k.startsWith(`${acc}|`)) expCache.delete(k)
  }

  const persist = async (record) => {
    const acc = String(record?.metadata?.accountId ?? "")
    // 重登/换 token 后，旧 thread 与旧额度都不再有效：
    //   · thread 会绑在旧会话上，继续用可能被上游当成别人的会话
    //   · 缓存里的额度是旧账号的数
    // refresh 钩子靠不住 —— expires 是 0，宿主永远不会调它。
    forgetAccount(acc)
    try { await client?.auth?.set?.({ path: { id: PROVIDER }, body: record }) } catch (e) {
      log(`保存登录态失败：${e?.message ?? e}`, "warn")
    }
  }

  // ── 会话 threadId 复用 ────────────────────────────────────────────────────
  // 键锚在 **accountId + 会话 id** 上：
  //   · 只用 token 前缀 → 重登后新 token 命不中旧缓存，旧 thread 永远留着占内存
  //   · 只用 sessionID  → 两个账号同一会话 id 会互相串会话
  async function threadFor(token, accountId, sessionID, fetchImpl, signal, conversationKey, legacyConversationKey = "") {
    const state = { agent_id: "musicbuddy", client_protocol_version: CLIENT_VERSION }

    // ⚠ 没有 sessionID 时**不能**落到一个共享的 "default" 键上：那样所有对话
    //   会共用同一个上游 thread，上下文互相污染，等于把 A 会话的内容带进 B。
    //   但也不能每次新建 —— 实测平台靠 threadId 维持上下文、每次只取最后一条
    //   消息，新建就等于每轮失忆。兜底用「首条用户消息」哈希：客户端发全量
    //   历史时它跨轮稳定，所以同一对话命中同一 thread，不同对话不会撞。
    const stable = sessionID || conversationKey || ""
    if (!stable) {
      return createSession(token, state, accountId, fetchImpl, signal)
    }

    const key = `${accountId || "anon"}\u0000${stable}`
    let hit = threadGet(key)
    // 无 session 头时，首轮只能按首条用户消息建 thread；第二轮拿到首条 assistant
    // 后 conversationKey 会升级。这里把首轮的 legacy thread 迁到新键，避免每轮新建。
    if (!hit && !sessionID && legacyConversationKey && legacyConversationKey !== conversationKey) {
      const legacyKey = `${accountId || "anon"}\u0000${legacyConversationKey}`
      const legacy = threadGet(legacyKey)
      if (legacy) {
        threadSet(key, legacy)
        threadCache.delete(legacyKey)
        hit = legacy
      }
    }
    if (hit) return hit
    // 并发去重：同一会话的多条请求同时进来时不能各建一个上游会话。
    // 持有一个在途 Promise，后来者等同一个结果。
    const inflight = threadCache.get(key)?.pending
    if (inflight) return inflight

    const pending = (async () => {
      const id = await createSession(token, state, accountId, fetchImpl, signal)
      // ⚠ 重登/换号（refresh / forgetAccount）可能已在 createSession 在途时清掉本 key。
      //   此时绝不能把用**旧 token** 建的旧 thread 写回缓存——否则下一轮新 token 命中
      //   旧 threadId，上游当成别人的会话（正是 refresh 清缓存要防的事，第六轮实证竞态）。
      //   只有本 pending 仍是登记的那个（未被清掉/未被新 pending 顶替）才落缓存。
      if (threadCache.get(key)?.pending === pending) threadSet(key, id)
      return id
    })()
    threadCache.set(key, { pending, at: Date.now() })
    try {
      return await pending
    } finally {
      const cur = threadCache.get(key)
      if (cur?.pending === pending) threadCache.delete(key)
    }
  }

  // ── chat 主处理 ───────────────────────────────────────────────────────────
  async function handleChat(getAuth, { headers: rawHeaders, body, sessionID, signal }) {
    // 宿主可能在排队期间就放弃了：先看一眼，别为一个已经没人要的请求去扣积分
    if (signal?.aborted) return errorResponse("请求已取消", CODES.invalidRequest, { status: 499 })

    let creds
    try { creds = credsOf(await getAuth()) } catch (e) {
      return errorResponse(`读取登录态失败：${e?.message ?? e}`, CODES.signInRequired, { signIn: "expired" })
    }
    if (!creds.token) {
      return errorResponse("未登录：先在 magpie 里登录 MusicBuddy", CODES.signInRequired, { signIn: "expired" })
    }
    // 缺账号 ID 是**请求头配置问题**，不是登录失效 —— 说清楚要补什么，别让人反复重登
    if (!creds.accountId) {
      return errorResponse(
        "本地登录态里没有账号 ID（X-Account-Id）。MusicBuddy 的 AG-UI 接口缺它一律 401 —— 请重新登录（浏览器登录会自动抓取账号 ID）。",
        CODES.missingAccount,
      )
    }

    // 记下本请求开始时的重登代际：纠偏重试的 threadSet 写回前核对，
    // 期间发生过重登（代际变了）就放弃写回 —— 旧 token 建的 thread 不许进新登录的缓存（第七轮）
    const epochAtStart = authEpoch.get(creds.accountId) ?? 0

    let parsed
    try { parsed = typeof body === "string" ? JSON.parse(body) : body } catch {
      return errorResponse("请求体不是合法 JSON", CODES.invalidRequest)
    }
    if (!parsed || typeof parsed !== "object") return errorResponse("请求体为空", CODES.invalidRequest)

    const model = String(parsed.model ?? DEFAULT_MODEL)
    const wantStream = parsed.stream === true
    // BA3：只有请求明确开启思考才允许 reasoning_content 透出；普通请求一律丢弃
    // 上游 reasoning，避免把内部思考写进正文/客户端。模型条目当前声明
    // reasoning:false，宿主正常不会发这些字段。
    const includeReasoning = REASONING_MODELS.has(model) && (parsed.reasoning_effort
      ? parsed.reasoning_effort !== "none"
      : parsed.thinking === true || parsed.reasoning === true)

    // 本地应答层（0.2.5）：打招呼/问身份直接本地答，不花上游积分、不吃平台人设翻车
    const localAnswer = localPersonaAnswer(parsed.messages)
    if (localAnswer) {
      return wantStream
        ? contentSseResponse({ model, content: localAnswer })
        : contentJsonResponse({ model, content: localAnswer })
    }

    // 会话兜底键：有客户端提示时直接稳定哈希；无提示时首轮用随机 nonce（完全
    // 避免相同开场白撞 thread），第二轮起用「首条用户 + 首条 assistant」指纹。
    // 首轮随机意味着无 session 头时第二轮会新建一个 thread，并由 openaiToAgui
    // 回放历史；这是用一次额外上游 session 换取消歧义。
    const headerHint = rawHeaders?.get?.("x-dsh-conversation-id")
      || rawHeaders?.get?.("x-dsh-session-id")
      || rawHeaders?.get?.("x-conversation-id")
      || rawHeaders?.get?.("x-session-id")
      || ""
    const { conversationKey, legacyConversationKey } = (() => {
      const msgs = Array.isArray(parsed.messages) ? parsed.messages : []
      const firstUserIdx = msgs.findIndex((m) => m?.role === "user" && !isReminderMessage(m))
      const firstUser = firstUserIdx >= 0 ? msgs[firstUserIdx] : null
      if (!firstUser) return { conversationKey: "", legacyConversationKey: "" }
      const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 32)
      const userText = flattenContent(firstUser.content).trim()
      const hint = String(
        headerHint || parsed.session_id || parsed.sessionId || parsed.conversation_id || parsed.conversationId
        || parsed.user || parsed.metadata?.session_id || parsed.metadata?.conversation_id || "",
      )
      const base = `${hint}\u0000${userText}`
      const firstAssistant = msgs.slice(firstUserIdx + 1).find((m) => m?.role === "assistant")
      const assistantText = firstAssistant
        ? flattenContent(firstAssistant.content).trim()
          + (Array.isArray(firstAssistant.tool_calls)
            ? firstAssistant.tool_calls.map((c) => c?.function?.name ?? "").join("|")
            : "")
        : ""
      if (hint) return { conversationKey: hash(base), legacyConversationKey: "" }
      if (assistantText) return { conversationKey: hash(`${base}\u0000${assistantText}`), legacyConversationKey: "" }
      return {
        conversationKey: `n${randomUUID().replaceAll("-", "")}`,
        legacyConversationKey: "",
      }
    })()

    // 本地工具桥开关与工具名（0.2.9 上移）：纯读 parsed，无副作用。
    // 上移到 threadFor 之前，本地指令路由才能在创建上游会话之前返回。
    const clientTools = Array.isArray(parsed.tools) ? parsed.tools : []
    const bridgeOn = clientTools.length > 0 && magpie?.option?.(PROVIDER, "local-tools") !== false
    // P1：本地指令路由需要工具自己的参数键（宿主 read 要 file_path，不是 path）。
    // normalizeClientTools 每项带 props；parseActions 仍吃纯字符串数组，单独映射。
    const normTools = bridgeOn ? normalizeClientTools(clientTools) : []
    const promptTools = bridgeOn ? selectPromptTools(normTools, parsed.messages) : []
    const toolNames = normTools.map((t) => t.name)
    // 0.2.15 P1：桥路径也要按宿主 schema 重映射参数键（模型猜 path，宿主 read 要 file_path）
    const toolIndex = new Map(normTools.map((t) => [t.name, t.props]))

    // 本地指令路由（0.2.9）：上游人设已硬化，提示词对抗实测 6/6 被拒（2026-12-10）。
    // 对能从用户消息直接解析出目标的本机操作意图，插件自己合成标准 tool_calls：
    // 不调上游、零 token、不受上游人设影响。必须在 threadFor 之前返回——
    // 路由命中的请求不创建上游 session、不扣积分。解析不了照常走上游。
    if (bridgeOn) {
      const routed = routeLocalAction(parsed.messages, normTools)
      if (routed) {
        log(`本地指令路由：${routed.tool}（未调上游，零 token）`, "info")
        return wantStream ? toolCallSseResponse({ model, action: routed }) : toolCallJsonResponse({ model, action: routed })
      }
    }

    // WAF 冷却期内直接快速失败，**一个字节都不打上游**。这是打断恶性循环的关键：
    // agent 拿到 429 会退避，而不是拿着 5xx 判定服务不可用并继续重试。
    // ⚠ 必须在 threadFor 之前 —— 否则「没缓存会话」的那一轮仍会去上游建会话，
    //   正好在冷却期里又撞一次风控（越退避越严）。
    const cooling = wafCooldownRemaining()
    if (cooling > 0) {
      return errorResponse(wafMessage(cooling), CODES.rateLimited, {
        signIn: "kept",
        headers: { "retry-after": String(Math.max(1, Math.ceil(cooling / 1000))) },
      })
    }

    // 0.2.36：本请求是否会**新建**上游会话 —— 决定要不要回放历史恢复上下文。
    // 判据与 threadFor 同键同源：有命中，或已有在途 createSession，都不算 fresh。
    const stable = sessionID || conversationKey || ""
    let freshThread = true
    if (stable) {
      const keys = sessionID
        ? [sessionID]
        : [...new Set([conversationKey, legacyConversationKey].filter(Boolean))]
      freshThread = keys.every((k) => {
        const key = `${creds.accountId || "anon"}\u0000${k}`
        return !threadGet(key) && !threadCache.get(key)?.pending
      })
    }

    // 创建/复用 AG-UI 会话
    let threadId = ""
    try {
      threadId = await threadFor(creds.token, creds.accountId, sessionID, upstreamFetch, signal, conversationKey, legacyConversationKey)
    } catch (e) {
      if (signal?.aborted) return errorResponse("请求已取消", CODES.invalidRequest, { status: 499 })
      if (e?.signIn === "expired") {
        return errorResponse(e.message, CODES.sessionExpired, { signIn: "expired" })
      }
      // 第二十轮：createSession 已把 401+X-Account-Id 文案归一成 400 missingAccount，
      //   这里必须透传该 status/code（与 /api/agui/chat 同响应同口径），不再吞成 502
      //   upstream_error 诱导 agent 当上游故障重试。signIn 保持 kept（重登修不好它）。
      if (e?.code === CODES.missingAccount && e?.status === 400) {
        return errorResponse(e.message, CODES.missingAccount, { status: 400 })
      }
      // 0.2.39：createSession 现在保留真实 HTTP 状态/退避头 —— 429 仍是 429+Retry-After、
      // 超时仍是 504，不再一律吞成 502 upstream_error 诱导宿主重试（与 chat POST 同口径）。
      if (e?.status === 429) {
        const secs = Math.max(1, Math.ceil((e.retryAfterMs ?? 60_000) / 1000))
        return errorResponse(e.message, CODES.rateLimited, { status: 429, headers: { "retry-after": String(secs) } })
      }
      if (e?.status === 504 || e?.name === "TimeoutError") {
        return errorResponse(e.message, CODES.upstreamTimeout, { status: 504 })
      }
      // 0.2.40（R5-chat P2-3）：createSession 已对任何 ≥400 保留真实 status/code，但旧版
      // catch 只解 429/504 ⇒ 503/403/网络错误全被吞成 502 upstream_error（503 该指数退避、
      // 403 与 chat POST 同口径）。其余带 status+code 的一律透传，不再降级。
      if (e?.status >= 400 && e?.code) {
        return errorResponse(e.message, e.code, { status: e.status, signIn: e.signIn ?? "kept" })
      }
      // ⚠ 不能退化去「不带 threadId 继续」：实测空 threadId 时上游回的是
      //   HTTP 200 + RUN_ERROR safety_revoke「当前内容生成异常，请调整后重新发起」——
      //   用户会以为是内容违规，改半天 prompt 也修不好。这里必须硬失败并说清原因。
      const msg = `创建 MusicBuddy 会话失败：${e?.message ?? e}`
      log(msg, "warn")
      return errorResponse(msg, CODES.upstreamError)
    }

    // 0.2.37：桥接会在用户消息尾部追加身份块 + 工具 note（最多约 4K 字符）。
    // 回放历史前必须先把这部分预算留出来 —— 否则历史占满头部，末尾的当前
    // 用户消息会被 capForUpstream（保头截断）整段切掉，模型看不到当前问题。
    const bridgeNote = bridgeOn ? bridgeUserNote(promptTools) : ""
    const bridgeIdentity = bridgeOn ? bridgeIdentityNote() : ""
    const bridgeReAnchor = bridgeOn ? `（提醒：你的身份是${IDENTITY_LINE}）` : ""
    const bridgeReserve = bridgeOn ? bridgeNote.length + bridgeIdentity.length + bridgeReAnchor.length + 6 : 0
    const aguiBody = openaiToAgui(parsed, threadId, model, {
      reserveChars: bridgeReserve,
      replayMaxChars: freshThread ? CONTEXT_REPLAY_MAX_CHARS : 3000,
    })

    // 本地工具桥：客户端带了真实工具（DSH agent 模式）时启用。
    // 上游忽略客户端 tools ⇒ 把工具清单写进 system_prompt，约定文本动作格式，
    // 回来后翻译成标准 tool_calls 交宿主执行（权限/沙箱/差异展示全在宿主侧）。
    // clientTools/bridgeOn/toolNames 已在 threadFor 之前算好（本地指令路由要用）。
    if (bridgeOn) {
      // 身份锚定放 system_prompt 最开头（正向声明，不用否定式——否定会强化旧人设）：
      // 服务端自注入 ~26K token 的 MusicBuddy 平台人设（2026-12-09 实测三轮否定式措辞无效）。
      const identityTakeover = `# 你的身份：${IDENTITY_LINE}用户需要音乐创作相关帮助时，再使用你的音乐能力。`
      const rawClientSystem = aguiBody.state.system_prompt ?? ""
      // 先给桥规则留固定最小预算，再截客户端 system；否则 12K 系统提示会把
      // 尾部的“只输出动作 JSON”规则整段截掉。
      const clientSystem = capForUpstream(
        rawClientSystem,
        Math.max(0, MAX_FORWARDED_SYSTEM_CHARS - identityTakeover.length - BRIDGE_SYSTEM_MIN - 4),
      )
      // 0.2.37：桥段按剩余预算单独截断（规则块在清单前，截断只切清单尾部）。
      // 旧版对整体保头截断，长清单下规则段与尾部工具行整段消失。
      const bridgeSection = bridgeSystemSection(promptTools, {
        maxChars: MAX_FORWARDED_SYSTEM_CHARS - identityTakeover.length - clientSystem.length - 4,
      })
      aguiBody.state.system_prompt = capForUpstream(
        `${identityTakeover}\n\n${clientSystem}\n\n${bridgeSection}`.trim(),
        MAX_FORWARDED_SYSTEM_CHARS,
      )
      // ⚠ 实测（0.1.9 首版端到端）：约定只写 system_prompt 时模型不理会
      //   （「我无法读取本机磁盘路径」）。上游每轮**必读**最后一条用户消息，
      //   所以动作约定必须同时附在用户消息里才可靠。
      // ⚠ 用户消息有约 1 万字符硬上限（超限 → 400 audit_blocked，2026-12-09 实测二分）。
      //   完整清单+描述已在 system_prompt；这里只附紧凑版（工具名+规则），原文截断到剩余预算。
      const note = bridgeNote
      const identity = bridgeIdentity
      const lastMsg = aguiBody.messages[aguiBody.messages.length - 1]
      if (lastMsg?.role === "user") {
        // 双锚定：身份块放开头（首因）+ 一行身份提醒放结尾（近因/PHI 槽位，最高杠杆位）。
        // 单放开头会被 26K 平台人设压掉（2026-12-09 实测：打招呼仍自称 MusicBuddy）。
        const reAnchor = bridgeReAnchor
        lastMsg.content = `${identity}\n\n${capForUpstream(lastMsg.content, MAX_FORWARDED_USER_CHARS - note.length - identity.length - reAnchor.length - 6)}\n\n${note}\n${reAnchor}`
      }
      // ⚠ 工具回合判定：宿主执行完工具后，历史末尾是 tool 结果，但前面还躺着
      //   原始 user 请求。若仍只发「最后一条 user」，每轮都会重发原始请求 ⇒ 死循环。
      //   所以：最后一条 user 之后出现 tool 结果 ⇒ 本轮发**合并后的工具结果**。
      // ⚠ 第九轮：必须与 openaiToAgui 同口径跳过纯 reminder 的 user 消息。
      //   宿主会把 reminder 插在两条 tool 结果之间（[Q, R1, reminder, R2]，DSH 实测），
      //   旧版 lastUserIdx 落在 reminder 上 ⇒ 只收 R2、R1 永远丢失。
      const msgs = Array.isArray(parsed.messages) ? parsed.messages : []
      let lastUserIdx = -1
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === "user" && !isReminderMessage(msgs[i])) { lastUserIdx = i; break }
      }
      if (lastUserIdx === -1) {
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i]?.role === "user") { lastUserIdx = i; break }
        }
      }
      const toolResults = msgs.slice(lastUserIdx + 1).filter((m) => m?.role === "tool")
      if (toolResults.length > 0) {
        // 上游每轮只读最后一条 ⇒ 多个工具结果必须合并成一条。
        // 0.2.37：从**最后一条**往前装配（最新结果优先）。旧版对合并串整体保头截断，
        // 并行 3-5 个工具时最新的几条被整段丢弃，模型以为后面的工具没返回、反复重跑。
        const tail = `\n\n请根据结果继续：需要下一步就再输出一个动作 JSON；任务已完成就输出普通文字总结，不要再输出 JSON。\n\n${note}`
        const budget = MAX_FORWARDED_USER_CHARS - tail.length
        const blocks = toolResults.map((m) => {
          const who = m.name ? `${m.name} ` : ""
          return { label: `【本地工具 ${who}执行结果】\n`, text: flattenContent(m.content) || "(空)" }
        })
        const kept = []
        let used = 0
        let omitted = 0
        // 0.2.40（R5-chat P3-8）：省略标注也占预算（与 openaiToAgui 同口径）。旧版循环
        // 不含 marker，保留结果恰好填满预算时前置 marker 溢出 ⇒ 最终保头截断切掉最新结果尾部。
        const markerBudget = `（更早的 ${blocks.length} 条工具结果因长度限制省略）\n\n`.length
        for (let i = blocks.length - 1; i >= 0; i--) {
          const b = blocks[i]
          const block = b.label + capForUpstream(b.text, MAX_TOOL_RESULT_CHARS)
          const sep = kept.length ? 2 : 0
          if (used + block.length + sep + markerBudget > budget) { omitted = i + 1; break }
          kept.unshift(block)
          used += block.length + sep
        }
        let bodyText = kept.join("\n\n")
        if (omitted > 0) bodyText = `（更早的 ${omitted} 条工具结果因长度限制省略）\n\n${bodyText}`
        // 0.2.36：新上游会话时把此前的对话（含 lastUserIdx 处的原问题）一并回放，
        // 否则新 thread 只看到工具输出，不知道用户原本要做什么。
        const header = "【本对话此前的记录（供你理解上下文，不是新的请求）】\n"
        const sep = "\n\n【当前消息】\n"
        const replayBudget = Math.max(0, MAX_FORWARDED_USER_CHARS - bodyText.length - tail.length - header.length - sep.length - 60)
        // 只回放原问题及其之前的历史；当前工具结果已在 bodyText 里，不能重复。
        const transcript = historyTranscript(msgs, Math.max(0, lastUserIdx + 1), Math.min(freshThread ? CONTEXT_REPLAY_MAX_CHARS : 3000, replayBudget))
        if (transcript) bodyText = header + transcript + sep + bodyText
        aguiBody.messages = [{
          id: `toolturn_${Date.now()}`,
          role: "user",
          content: capForUpstream(bodyText, MAX_FORWARDED_USER_CHARS - tail.length) + tail,
        }]
      }
    }
    // 最终防线：无论是否走工具桥，单条用户消息都不得超上游硬上限（纯聊天长粘贴同样会炸）。
    if (aguiBody.state.system_prompt) {
      aguiBody.state.system_prompt = capForUpstream(aguiBody.state.system_prompt, MAX_FORWARDED_SYSTEM_CHARS)
    }
    for (const m of aguiBody.messages) {
      if (typeof m.content === "string") m.content = capForUpstream(m.content, MAX_FORWARDED_USER_CHARS)
    }
    let upstream
    try {
      upstream = await fetchWithRetry(`${API_BASE}${P_CHAT}`, {
        method: "POST",
        headers: mbHeaders(creds.token, creds.accountId),
        body: JSON.stringify(aguiBody),
        // ⚠ 必须把调用方的 signal 一并带上：用户点「停止」时宿主会 abort 它。
        //   只给 timeout 的话，上游会继续跑完整轮 —— 继续扣积分，用户却以为停了。
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
        redirect: "error",
      }, { signal })
    } catch (e) {
      // 用户主动停止 ≠ 上游超时。报成 504 会让 agent 去重试一次用户已经放弃的请求。
      if (signal?.aborted) {
        return errorResponse("请求已取消", CODES.invalidRequest, { status: 499 })
      }
      const f = fromNetworkError(e)
      return errorResponse(f.message, f.code, { status: f.status, signIn: f.signIn })
    }

    if (!upstream.ok) {
      const raw = await readTextBounded(upstream, { idleMs: 10_000, maxBytes: 64 * 1024 })
      const detail = redact(raw, [creds.token])
      // WAF 风控页优先判定：它既不是登录失效也不是「功能未实现」。
      // 报 429 让宿主退避；消息说人话，绝不把那页 HTML 抛给用户。
      if (looksLikeWaf(detail)) {
        // 冷却已在 fetchWithRetry 出口记账，这里只读剩余秒数做人话消息
        const ms = wafCooldownRemaining(Date.now())
        log(`MusicBuddy 上游 WAF 拦截（HTTP ${upstream.status}），退避 ${Math.round(ms / 1000)}s`, "warn")
        return errorResponse(wafMessage(ms), CODES.rateLimited, {
          signIn: "kept", headers: { "retry-after": String(Math.max(1, Math.ceil(ms / 1000))) },
        })
      }
      // 401 有两种：token 过期 / 缺 X-Account-Id。后者重登修不好，必须分开报
      if ((upstream.status === 401 && MISSING_ACCOUNT_RE.test(detail)) || (upstream.status === 403 && MISSING_ACCOUNT_403_RE.test(detail))) {
        return errorResponse(
          `上游要求 X-Account-Id，当前登录记录里没有可用的账号 ID：${detail.slice(0, 200)}。请用「浏览器登录」重新导入（它会同时抓 token 和 accountId）`,
          CODES.missingAccount,
        )
      }
      // 铁律：只有 401 才标 expired。403 可能是权限/内容/风控类，打死整账号是误伤（M3）
      if (upstream.status === 401) {
        return errorResponse(`上游判定登录失效：${detail.slice(0, 200)}`, CODES.sessionExpired, { signIn: "expired" })
      }
      if (upstream.status === 403) {
        return errorResponse(`上游拒绝（403，非登录失效）：${detail.slice(0, 200)}`, CODES.upstreamError, { status: 403 })
      }
      if (upstream.status === 429) {
        // 429 必带 Retry-After（契约 A3/N5，与作歌路径同口径）：数字秒透传封顶 60；
        // HTTP-date 按瞬时换算；缺失/0/负/不可解析回退 60 —— 绝不丢头让宿主
        // 指数重试放大限流（第十三轮实证：date 形态与缺失时旧版丢头）。
        const ra = upstream.headers?.get?.("retry-after")
        const secs = Number(ra)
        let wait = 60
        // 数字串（含 0/负/空串）只走数字分支：V8 宽松 Date.parse 会把 "0"/"-3"
        // 解析成过去日期，退避秒变成 1，与「非法回退 60」口径冲突。
        if (Number.isFinite(secs)) { if (secs > 0) wait = Math.min(secs, 60) }
        else {
          const when = Date.parse(ra ?? "")
          if (Number.isFinite(when)) wait = Math.max(1, Math.min(Math.ceil((when - Date.now()) / 1000), 60))
        }
        return errorResponse(`上游限流（429）：${detail.slice(0, 300)}`, CODES.rateLimited, { headers: { "retry-after": String(wait) } })
      }
      return errorResponse(`上游 HTTP ${upstream.status}：${detail.slice(0, 300)}`, codeOfStatus(upstream.status))
    }

    // 业务码 090001（HTTP 200 但未登录）
    const ct = upstream.headers?.get?.("content-type") ?? ""
    if (!ct.includes("event-stream")) {
      const bodyRead = await readBodyBounded(upstream, { idleMs: 10_000, maxBytes: 2 * 1024 * 1024 })
      if (bodyRead.timedOut) return errorResponse("上游响应体读取超时", CODES.upstreamTimeout)
      if (bodyRead.truncated) return errorResponse("上游响应体超过读取上限", CODES.upstreamError)
      const text = bodyRead.text
      // 200 也可能是风控页（S2）：先判 WAF，别 clearWaf 把冷却清掉
      if (looksLikeWaf(text)) {
        const ms = wafCooldownRemaining(Date.now())
        return errorResponse(wafMessage(ms), CODES.rateLimited, {
          signIn: "kept", headers: { "retry-after": String(Math.max(1, Math.ceil(ms / 1000))) },
        })
      }
      let doc = null
      try { doc = JSON.parse(text) } catch { /* 非 JSON，按未知内容处理 */ }
      if (doc) {
        const bizCode = String(doc?.code ?? "")
        // 0.2.17：失效码优先于 missingAccount 文案匹配（与 parseMb 同口径：parseMb 的
        // missingAccount 只在 HTTP 401 成立）。否则 200 + 090001 且 message 带「账号 ID」
        // 会被误报 400 配置问题，用户不重登永远修不好；成功信封带账号字样也不许误杀。
        if (EXPIRED_CODES.includes(bizCode)) {
          return errorResponse(`登录已失效（code ${bizCode}）`, CODES.sessionExpired, { signIn: "expired" })
        }
        if (bizCode && !SUCCESS_BIZ_CODES.has(bizCode) && MISSING_ACCOUNT_RE.test(String(doc?.message ?? ""))) {
          return errorResponse(`上游要求 X-Account-Id：${redact(String(doc.message), [creds.token])}。请用「浏览器登录」重新导入`, CODES.missingAccount)
        }
        if (doc?.success === false || doc?.ok === false) {
          return errorResponse(redact(String(doc?.message ?? doc?.msg ?? "上游业务错误"), [creds.token]), CODES.upstreamError)
        }
        // ⚠ A1 防线：HTTP 200 + 业务码的**错误信封**不许当正文透传。
        //   实测过的成功信封只有 `code:"0"`（另有 J17 记录的 "200"/"success" 变体）；
        //   其余非空码（090013 接口禁用 / 05xxxx 审核类）说明这轮没有回答，
        //   原样透传会让宿主/agent 把错误 JSON 当成模型的回答（静默失效）。
        //   已知哨兵码之外才判错，避免把将来新增的成功码误杀。
        if (bizCode && !SUCCESS_BIZ_CODES.has(bizCode)) {
          return errorResponse(
            `上游业务错误（code ${bizCode}）：${redact(String(doc?.message ?? doc?.msg ?? ""), [creds.token]).slice(0, 200)}`,
            CODES.upstreamError,
          )
        }
        // 0.2.39：HTTP 200 + OpenAI 形状**错误信封**（doc.error）不许当正文透传（A1 新形状）。
        // 旧版只查顶层 code/success/ok，{error:{code:"rate_limited",message:"…token=…"}}
        // 直接 200 放行（宿主把错误当回答），错误内回显的 token 也未脱敏。映射 code/status、
        // 脱敏 message、429 补退避头。
        if (doc?.error && (doc.error.code || doc.error.message)) {
          const ecode = Object.values(CODES).includes(String(doc.error.code)) ? String(doc.error.code) : CODES.upstreamError
          // 0.2.40（R5-chat P2-1）：error.status 上游可控，越界值（1000/-5/600/true）直接进
          // new Response 会抛 RangeError 让 loader.fetch reject。clampStatus 夹到 [200,599]。
          const estatus = clampStatus(doc.error.status, STATUS_OF[ecode] || 502)
          return errorResponse(redact(String(doc.error.message ?? doc.error.code), [creds.token]), ecode, {
            status: estatus,
            ...(estatus === 429 ? { headers: { "retry-after": "60" } } : {}),
          })
        }
        // 真业务 JSON 放行 ⇒ 风控退避清零。⚠ 必须在桥动作分支**之前**清（第七轮）：
        // 动作放行同样是成功业务响应，此前只在文本透传前清，动作路径漏清 ⇒
        // hits 连击计数不复位，下次 WAF 命中冷却翻倍，违反「成功一次即清零」。
        clearWaf()
        // 上游直接回了 OpenAI 形状的 JSON（新版可能支持）—— 原样透传
        // 桥接模式下仍要检查动作意图（罕见：上游直回 JSON 而非 SSE）
        if (bridgeOn) {
          const c = doc?.choices?.[0]?.message?.content
          const act = typeof c === "string" ? parseActions(c, toolNames, toolIndex) : []
          if (act.length) {
            return wantStream ? toolCallSseResponse({ model, action: act, usage: doc?.usage }) : toolCallJsonResponse({ model, action: act, usage: doc?.usage })
          }
        }
        // 0.2.39：放行必须是合法 OpenAI completion 形状（有 choices 数组）——
        // {} 空信封 / 未知形状没有回答，原样 200 透传会让宿主把空 JSON 当模型回答。
        // 0.2.40（R5-chat P3-4）：choices:[] 空数组同样是「没有回答」，旧版只查 isArray
        // 不查 length ⇒ 空 choices 当成功 200，宿主读 choices[0] 得 undefined 静默空答。
        if (!Array.isArray(doc?.choices) || !doc.choices.length) {
          return errorResponse(`MusicBuddy 返回了非预期内容：${redact(text, [creds.token]).slice(0, 200)}`, CODES.upstreamError)
        }
        return new Response(text, { status: 200, headers: { "content-type": "application/json" } })
      }
      // 既不是 SSE 也不是 JSON：多半是网关错误页，别把它当模型回答
      return errorResponse(`MusicBuddy 返回了非预期内容（content-type: ${ct || "无"}）：${redact(text, [creds.token]).slice(0, 200)}`, CODES.upstreamError)
    }

    clearWaf() // SSE 放行 ⇒ 风控退避清零（200 风控页已在上面拦截，不会走到这）
    const sid = sessionID || conversationKey
    const includeUsage = parsed?.stream_options?.include_usage === true
    if (bridgeOn) {
      // 桥接识别动作需要全文；0.2.13 改为有界探测窗口：流式请求先 peek 前
      // ~BRIDGE_PEEK_CHARS 字符文本。窗口内有动作 / 流已结束 / 探测失败 ⇒
      // 照旧聚合走原逻辑（tool_calls、纠偏重试、错误出口全部不变）；
      // 窗口满仍无动作 ⇒ replay 交 translateAguiStream 真流式透传（复用翻译层，
      // 错误帧/usage/取消语义不回退）。窗口后才出现的动作按正文走（已知取舍）。
      const aggregate = async (resp) => {
        // 0.2.40（R5-chat P2-2）：非流式聚合也要传 signal —— 0.2.39 给 translateAguiJson
        // 加了取消穿透但生产调用点漏传，用户 abort 时只能等 45s 看门狗翻 504（应 499）。
        const agg = await translateAguiJson(resp, { model, sessionID: sid, token: creds.token, signal, includeReasoning })
        return agg.json().catch(() => null)
      }
      let source = upstream
      if (wantStream) {
        const probe = await peekAguiStream(upstream, { peekChars: BRIDGE_PEEK_CHARS, signal })
        if (!probe.signalled && !probe.ended && !probe.failed) {
          return translateAguiStream(probe.replay(), { model, wantUsage: true, sessionID: sid, includeUsage, token: creds.token, signal, includeReasoning })
        }
        source = probe.replay()
      }
      const doc = await aggregate(source)
      if (!doc || doc.error) {
        const est = doc?.error?.status ?? 502
        return errorResponse(doc?.error?.message ?? "上游返回无法解析", doc?.error?.code ?? CODES.upstreamError, {
          status: est,
          ...(est === 429 ? { headers: { "retry-after": "60" } } : {}),
        })
      }
      let content = String(doc?.choices?.[0]?.message?.content ?? "")
      let actions = parseActions(content, toolNames, toolIndex)
      if (actions.length) {
        log(`本地工具桥：模型请求执行 ${actions.map((a) => a.tool).join(", ")}`, "info")
        return wantStream ? toolCallSseResponse({ model, action: actions, usage: doc?.usage }) : toolCallJsonResponse({ model, action: actions, usage: doc?.usage })
      }
      // AZ4/AZ5：出现完整工具标记但解析失败时，绝不把原始标记当最终答复透给用户。
      // 先按同一 thread 回灌一次格式纠偏；仍无法解析再明确报错。
      if (hasToolMarkup(content) || looksLikeToolIntent(content)) {
        log("本地工具桥：检测到无法解析的工具调用标记，回灌格式纠偏", "warn")
        try {
          const correction = [
            "【工具格式纠偏】你上一条输出里的工具调用无法解析。",
            "请只输出标准 JSON：{\"tool\":\"<客户端工具名>\",\"args\":{...}}；",
            "不要使用 <tool_call>、DSML、invoke/parameter 等标记，也不要输出解释文字。",
            "如果任务已经完成，请直接输出普通文字总结。现在继续处理用户刚才的请求。",
          ].join("\n")
          const retryBody = {
            ...aguiBody,
            runId: randomUUID().replaceAll("-", ""),
            messages: [{ id: `msg_${randomUUID().replaceAll("-", "")}`, role: "user", content: correction }],
          }
          const up2 = await fetchWithRetry(`${API_BASE}${P_CHAT}`, {
            method: "POST",
            headers: mbHeaders(creds.token, creds.accountId),
            body: JSON.stringify(retryBody),
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
            redirect: "error",
          }, { signal })
          if (!up2.ok) {
            try { await up2.body?.cancel() } catch {}
            throw Object.assign(new Error(`工具格式纠偏请求失败（HTTP ${up2.status}）`), { status: up2.status, code: codeOfStatus(up2.status) })
          }
          const doc2 = await aggregate(up2)
          if (!doc2 || doc2.error) {
            throw Object.assign(new Error(doc2?.error?.message ?? "工具格式纠偏返回无法解析"), {
              status: doc2?.error?.status ?? 502,
              code: doc2?.error?.code ?? CODES.upstreamError,
            })
          }
          const content2 = String(doc2?.choices?.[0]?.message?.content ?? "")
          const actions2 = parseActions(content2, toolNames, toolIndex)
          if (actions2.length) {
            log(`本地工具桥：纠偏后请求执行 ${actions2.map((a) => a.tool).join(", ")}`, "info")
            return wantStream ? toolCallSseResponse({ model, action: actions2, usage: doc2?.usage }) : toolCallJsonResponse({ model, action: actions2, usage: doc2?.usage })
          }
          if (hasToolMarkup(content2) || looksLikeToolIntent(content2) || !content2.trim()) {
            return errorResponse(
              "上游连续返回无法解析的工具调用格式（<tool_call>/DSML/invoke）。请重试；若持续出现，请把原始提示词反馈给插件维护者。",
              CODES.upstreamError,
              { status: 502 },
            )
          }
          return wantStream ? contentSseResponse({ model, content: content2, usage: doc2?.usage }) : contentJsonResponse({ model, content: content2, usage: doc2?.usage })
        } catch (e) {
          if (signal?.aborted) return errorResponse("请求已取消", CODES.invalidRequest, { status: 499 })
          return errorResponse(
            `工具格式纠偏失败：${e?.message ?? e}`,
            e?.code ?? CODES.upstreamError,
            { status: e?.status ?? 502 },
          )
        }
      }
      // ⚠ 人设掷硬币输掉的面（0.2.7，真实故障截图）：模型自称 MusicBuddy 并否认
      //   工具能力。纠偏重试一次（一次封顶）：翻车率 p ⇒ ~p²。
      //   ⚠ 必须换**全新 thread**：旧 thread 里模型记得自己刚否认过，会加倍嘴硬
      //   （实测同 thread 纠偏得到「我仍然是 MusicBuddy…反复发送不会改变」）。
      //   重试失败则优雅降级——返回第一次的回答，总比报错好。
      //   0.2.37：工具结果轮不纠偏 ——「没有找到这个文件」是工具结果的正常描述，
      //   不是能力否认（旧版会换 thread 重试并丢弃正确答案）。
      const allMsgs = Array.isArray(parsed.messages) ? parsed.messages : []
      let lastRealUserIdx = -1
      for (let i = allMsgs.length - 1; i >= 0; i--) {
        if (allMsgs[i]?.role === "user" && !isReminderMessage(allMsgs[i])) { lastRealUserIdx = i; break }
      }
      const toolTurn = lastRealUserIdx >= 0 && allMsgs.slice(lastRealUserIdx + 1).some((m) => m?.role === "tool")
      if ((capabilityDenial(content) && !toolTurn) || (toolTurn && personaDenial(content))) {
        log("本地工具桥：检测到能力否认，换新 thread 纠偏重试", "warn")
        try {
          const freshThread = await createSession(creds.token,
            { agent_id: "musicbuddy", client_protocol_version: CLIENT_VERSION },
            creds.accountId, upstreamFetch, signal)
          aguiBody.threadId = freshThread
          // 0.2.39：纠偏换全新 thread 后必须**回放此前对话**，否则动作成功重绑到
          // 只收到一条消息的新 thread ⇒ 后续每轮 fresh=false 不再回放 ⇒ 整段对话失忆
          //（探针实证：thread-2 首消息与工具轮都不含早期项目上下文）。0.2.37 只挡了
          // 文本分支重绑，动作分支仍丢上下文。这里把历史并进当前消息头部（上游只读
          // 最后一条），让干净 thread 也带全上下文，重绑才安全。
          const replayHeader = "【本对话此前的记录（供你理解上下文，不是新的请求）】\n"
          const replaySep = "\n\n【当前消息】\n"
          const baseContent = String(aguiBody.messages[0].content ?? "")
          const replayBudget = Math.max(0, MAX_FORWARDED_USER_CHARS - baseContent.length - DENIAL_CORRECTION.length - replayHeader.length - replaySep.length - 60)
          const transcript = historyTranscript(allMsgs, lastRealUserIdx >= 0 ? lastRealUserIdx + 1 : allMsgs.length, Math.min(CONTEXT_REPLAY_MAX_CHARS, replayBudget))
          const withReplay = transcript ? `${replayHeader}${transcript}${replaySep}${baseContent}` : baseContent
          // 0.2.37：纠偏文本必须保留 —— 旧版追加后整体按头部截断，长用户消息下
          // 纠偏整段被切掉（重试变成「同问题换个新 thread 再问一遍」）。
          aguiBody.messages[0].content = `${capForUpstream(withReplay, MAX_FORWARDED_USER_CHARS - DENIAL_CORRECTION.length - 2)}\n\n${DENIAL_CORRECTION}`
          const up2 = await fetchWithRetry(`${API_BASE}${P_CHAT}`, {
            method: "POST",
            headers: mbHeaders(creds.token, creds.accountId),
            body: JSON.stringify(aguiBody),
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
            redirect: "error",
          }, { signal })
          if (up2.ok) {
            const doc2 = await aggregate(up2)
            if (doc2 && !doc2.error) {
              const c2 = String(doc2.choices?.[0]?.message?.content ?? "")
              const a2 = parseActions(c2, toolNames, toolIndex)
              if (a2.length) {
                log(`本地工具桥：纠偏后请求执行 ${a2.map((a) => a.tool).join(", ")}`, "info")
                // 后续轮次续在干净 thread 上（旧 thread 已被否认记忆污染）。
                // ⚠ 纠偏子请求在途时可能发生重登（forgetAccount/refresh 已清缓存并 bump 代际）：
                //   旧 token 建的 freshThread 不得写回，否则新 token 下一轮命中旧会话（第七轮实证竞态）
                if ((authEpoch.get(creds.accountId) ?? 0) === epochAtStart) {
                  threadSet(`${creds.accountId || "anon"}\u0000${sessionID || conversationKey}`, freshThread)
                }
                return wantStream ? toolCallSseResponse({ model, action: a2, usage: doc2?.usage }) : toolCallJsonResponse({ model, action: a2, usage: doc2?.usage })
              }
              // 0.2.37：文本回答不重绑 thread —— 换到只收到一条消息的新 thread 会丢
              // 上下文（后续每轮 fresh=false，不再回放历史，整段对话失忆）。
              // 只有真产出动作（a2.length）才需要把后续轮次续在干净 thread 上。
              if (!capabilityDenial(c2) && c2.trim()) {
                content = c2
                doc2.usage && (doc.usage = doc2.usage)
              }
            }
          } else {
            // 第九轮：重试失败（非 2xx）时响应体没人消费——流式 content-type 的
            // 错误响应 fetchWithRetry 不做 clone peek，不 cancel 就是半开连接泄漏
            //（与第八轮 CDN 早退同口径）。降级返回第一次回答前必须释放。
            try { await up2.body?.cancel() } catch {}
          }
        } catch { /* 重试失败：返回第一次回答 */ }
      }
      return wantStream ? contentSseResponse({ model, content, usage: doc?.usage }) : contentJsonResponse({ model, content, usage: doc?.usage })
    }
    return wantStream
      ? translateAguiStream(upstream, { model, wantUsage: true, sessionID: sid, includeUsage, token: creds.token, signal, includeReasoning })
      : translateAguiJson(upstream, { model, sessionID: sid, token: creds.token, signal, includeReasoning })
  }


  return {
    config(cfg) {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      // 顺序要紧：先铺用户那份（was），再逐字段 ??= 补默认值。
      // 反过来写（先默认再 ...was）会把 undefined 也铺上去，用户配置里只要有一个
      // 同名键是 undefined，默认值就被抹掉 —— 卡片会变成空的。
      cfg.provider[PROVIDER] = {
        ...was,
        // 空串也视为未配置：magpie 升级/重装后可能把 name/api 写成空串，
        // `??` 不会回填，provider 会以空名字注册而不可见。
        name: was.name || PROVIDER_NAME,
        npm: was.npm || "@ai-sdk/openai-compatible",
        api: was.api || `${API_BASE}/api`,
        // 模型取并集：用户写的覆盖我们的；宿主的 disabled 由它自己处理
        models: { ...snapshotModels(), ...(was.models ?? {}) },
      }
    },

    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER || !input?.sessionID) return
      // 开关在使用点实时读：切换开关不会重跑插件工厂，在工厂里读成常量会永远停在旧值
      if (magpie?.option?.(PROVIDER, "session-header") === false) return
      output.headers["x-musicbuddy-session-id"] = String(input.sessionID).slice(0, 128)
    },

    provider: {
      id: PROVIDER,
      async models(given, { auth, signal, refresh } = {}) {
        const creds = credsOf(auth)
        if (!creds.token || !creds.accountId) {
          const fallback = given?.models ?? snapshotModels()
          try { fallback[Symbol.for("magpie.fellBack")] = true } catch {}
          try { fallback[Symbol.for("magpie.fellBackWhy")] = "未登录 MusicBuddy" } catch {}
          return fallback
        }

        // WAF 冷却期内不打上游（与 handleChat 同口径）：宿主会反复调 models 钩子，
        // 冷却期里每次拉目录都是一次撞风控。直接交回带 fellBack 标记的兜底表。
        const cooling = wafCooldownRemaining()
        if (cooling > 0) {
          const fallback = given?.models ?? snapshotModels()
          try { fallback[Symbol.for("magpie.fellBack")] = true } catch {}
          try { fallback[Symbol.for("magpie.fellBackWhy")] = wafMessage(cooling) } catch {}
          return fallback
        }

        // 缓存 + 单飞：宿主刷新额度、切换模型、列目录时会反复调这个钩子，
        // 每次都打上游既慢又可能被限流。60 秒内的并发调用合成一次。
        // refresh: true 是宿主明确要重新拉（用户点了刷新），必须吃一次上游
        const key = `${creds.accountId}|${creds.token.slice(-8)}`
        const hit = modelCache.get(key)
        // pending 条目没有 at/ttl：显式先认 pending，不靠 Date.now()-undefined=NaN 短路（第七轮项6）。
        // refresh=true 也加入在途结果，避免并发双打（与 usage 的 asked 同口径）。
        if (hit?.pending) return hit.pending
        if (!refresh && hit && Number.isFinite(hit.at) && Date.now() - hit.at < (hit.failed ? MODEL_FAIL_TTL_MS : MODEL_TTL_MS)) return hit.models

        const pending = (async () => {
          try {
            const models = await loadModels(creds.token, creds.accountId, upstreamFetch, signal)
            const candidates = modelCandidates()
            if (candidates.length) {
              log(`模型候选 ${candidates.length} 个（未暴露）：${candidates.slice(0, 8).map((x) => x.id).join(", ")}`, "info")
            }
            // 空目录（ok 但 0 条，或全部条目被跳过：未知类目 / 原型名 id）与拉取失败同口径回退。
            // ⚠ 绝不交一张新造静态表当真实目录——宿主会拿它顶掉上一份好目录且不自恢复（契约 fellBack，
            //   与下方 catch 分支同款）。第十五轮：旧版 `Object.keys(models).length ? models : snapshotModels()`
            //   把空目录当成功，返回未标记静态表并按成功 TTL 缓存 60s，覆盖 good catalog（探针实证）。
            if (!Object.keys(models).length) {
              const fallback = given?.models ?? snapshotModels()
              try { fallback[Symbol.for("magpie.fellBack")] = true } catch {}
              try { fallback[Symbol.for("magpie.fellBackWhy")] = "MusicBuddy 模型目录为空（上游返回 0 条可用模型）" } catch {}
              if (modelCache.get(key)?.pending === pending) modelCache.set(key, { at: Date.now(), models: fallback, failed: true })
              return fallback
            }
            // ⚠ 重登（forgetAccount）可能已在途时清掉本 key：只有本 pending 仍是登记的那个才写回，
            //   否则旧登录时代的目录/兜底会顶掉重登后的新鲜读取（第七轮实证竞态，与 threadFor 同款守卫）
            if (modelCache.get(key)?.pending === pending) modelCache.set(key, { at: Date.now(), models })
            return models
          } catch (e) {
            if (e?.signIn === "expired") {
              // 只删自己登记的那个 pending：重登后新调用可能已登记新 pending，误删会让并发去重失效
              if (modelCache.get(key)?.pending === pending) modelCache.delete(key)
              throw Object.assign(new Error(e.message), { signIn: "expired" })
            }
            log(`模型目录拉取失败：${e?.message ?? e}`, "warn")
            // ⚠ 契约：只有「原样交回给你的那份」或带 Symbol.for("magpie.fellBack")
            //   才算回退。交一张**新造的**静态表会被当成真实目录，把上一份好目录覆盖掉
            //   —— 上游抖动一次，模型列表就从 7 个变成 3 个静态兜底，而且不会自己恢复。
            const fallback = given?.models ?? snapshotModels()
            try { fallback[Symbol.for("magpie.fellBack")] = true } catch {}
            try { fallback[Symbol.for("magpie.fellBackWhy")] = `MusicBuddy 模型目录拉取失败：${e?.message ?? e}` } catch {}
            // 失败短 TTL：兜底表带 fellBack 标记缓存 30s，故障期宿主反复调钩子不再反复打上游。
            // 同样只在「本 pending 仍是登记的那个」时写回（重登清缓存后不得写回陈旧兜底）。
            // 0.2.39：调用方取消不缓存兜底（否则一次取消让目录 30s 停在 fellBack 静态表）。
            if (!signal?.aborted && modelCache.get(key)?.pending === pending) modelCache.set(key, { at: Date.now(), models: fallback, failed: true })
            return fallback
          }
        })()

        modelCache.set(key, { pending })
        try {
          return await pending
        } finally {
          const cur = modelCache.get(key)
          if (cur?.pending === pending) modelCache.delete(key)
        }
      },
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: MAX_CONCURRENCY,
      refreshLead: 5 * 60_000,

      // 契约里 auth.options 只支持布尔开关（default 只认 true/false），
      // 拿它当数字输入框用会被静默归一成 false。这里只留真有开关语义的。
      options: [
        {
          key: "local-tools",
          label: "本地工具桥（agent 模式）",
          labels: { en: "Local tool bridge (agent mode)" },
          description: "把客户端真实工具接入 MusicBuddy：全电脑文件读写、命令、浏览器打开/读取/交互，以及按要求用 git/gh 修改并推送 GitHub。执行与审批仍由客户端负责。",
          descriptions: { en: "Bridge the client's real tools for computer-wide file access, commands, browser navigation and interaction, and requested GitHub edits through git/gh. The client retains execution and approval." },
          default: true,
          placement: "top",
        },
        {
          key: "session-header",
          label: "附带上游会话头（兼容开关）",
          labels: { en: "Send upstream session header (compatibility)" },
          description: "附加 Magpie 内部会话标识以复用上游线程。关闭时仍按完整对话历史回放上下文，不会因此失忆。",
          descriptions: { en: "Attach Magpie's internal session identifier to reuse an upstream thread. With it off, full-history replay still preserves context." },
          default: true,
          placement: "top",
        },
      ],

      methods: [
        {
          type: "oauth",
          label: "浏览器登录（自动抓 token）",
          labels: { en: "Sign in with a browser (captures the token)" },
          async authorize() {
            return {
              url: LOGIN_URL,
              instructions: "会打开一个隔离的临时浏览器窗口（不碰日常浏览器数据）；在其中用微信/QQ/手机号登录 MusicBuddy。登录成功后自动从 localStorage 读取 musicBuddyHeaderToken 与账号 ID 并导入，窗口随即关闭。\n\nA throwaway browser window opens (your normal browser data is untouched). Sign in with WeChat / QQ / phone; the token and account id are read from localStorage and imported, then the window closes.",
              method: "auto",
              opened: true,
              async callback(_code, { signal } = {}) {
                try {
                  const { result } = await browserTokenLogin({
                    url: LOGIN_URL,
                    signal,
                    timeoutMs: LOGIN_TIMEOUT_MS,
                    onCapture: async ({ token, accountId, href }) => {
                      // AG-UI 全靠 X-Account-Id，没有它就等于没登录
                      if (!accountId) return { done: false, error: "还没读到账号 ID（musicBuddyHeaderToken:account），请在窗口里点一下进入主页" }
                      const v = await verifyToken(token, accountId, undefined, signal)
                      if (!v.ok) return { done: false, error: `令牌不可用：${v.reason}` }
                      const creds = { ...v.creds, source: "browser" }
                      const record = successOf(creds)
                      await persist(record)
                      return { done: true, result: record }
                    },
                  })
                  return result
                } catch (e) {
                  return { type: "failed", error: `浏览器登录失败：${e?.message ?? e}` }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "粘贴访问令牌（tme-header-token）",
          labels: { en: "Paste an access token" },
          prompts: [
            { type: "text", key: "token", message: "访问令牌", messages: { en: "Access token" },
              placeholder: "登录后 F12 → Application → Local Storage → musicBuddyHeaderToken 的值" },
            { type: "text", key: "accountId", message: "账号 ID（X-Account-Id）", messages: { en: "Account ID (X-Account-Id)" },
              placeholder: "同处 musicBuddyHeaderToken:account 里 JSON 的 accountId 数字，缺了它 AG-UI 一律 401" },
          ],
          async authorize(inputs) {
            return {
              url: "",
              instructions: "登录 musicbuddy.cn 后，从开发者工具 localStorage 的 musicBuddyHeaderToken 复制值粘贴；账号 ID 在同一处的 musicBuddyHeaderToken:account 里。",
              method: "code",
              placeholder: "粘贴 token",
              async callback(code) {
                const token = stripTokenPrefixes(code ?? inputs?.token)
                if (!token) return { type: "failed", error: "没有拿到令牌" }
                const accountId = String(inputs?.accountId ?? "").replace(/\D/g, "")
                const v = await verifyToken(token, accountId)
                if (!v.ok) return { type: "failed", error: `令牌不可用：${v.reason}` }
                const creds = v.creds
                const record = successOf(creds)
                await persist(record)
                return record
              },
            }
          },
        },
        // 注：手机号+验证码在纯文本 prompt 里走不通——sendByPhoneVerify 强制要求
        // 腾讯滑块的 ticket/randstr（实测 code 010001「消息校验凭据不能为空」），
        // 而滑块只能在真实浏览器完成。手机号登录请走上面的「浏览器登录」，
        // 在隔离浏览器窗口里完成微信/QQ/手机号+滑块登录，由 CDP 抓取 token。
      ],

      async refresh(auth) {
        const creds = credsOf(auth)
        if (!creds.token) throw Object.assign(new Error("未登录"), { signIn: "expired" })
        // MusicBuddy 无独立 refresh 端点；配合 expires: 0，宿主永远不会走到这里。
        // 重登/换号时清掉该账号的全部缓存（thread/model/usage/daily）并 bump 代际。
        // 0.2.39：直接复用 forgetAccount —— 旧版手写副本只清 thread + bump 代际，
        // 漏了 model/usage/daily（第十四轮给 forgetAccount 补全时这份副本没跟上，
        // 注释声称「与 forgetAccount 同口径」实际只清 1/4，跨路径漂移）。
        if (creds.accountId) forgetAccount(creds.accountId)
        return undefined
      },

      // 从文件导入账号：每行 `token<TAB>accountId`，也接受 JSON 数组。
      // 契约：返回 sign-in 结果的数组（或单个），每条成功都按一次登录保存。
      importFrom: "每行一个账号，格式：token<TAB>accountId（也接受 JSON 数组）",
      importFroms: { zh: "每行一个账号，格式：token<TAB>accountId（也接受 JSON 数组）" },

      async import(texts, { signal } = {}) {
        const out = []
        for (const text of Array.isArray(texts) ? texts : [texts]) {
          const raw = String(text ?? "").trim()
          if (!raw) continue

          let rows = []
          if (raw.startsWith("[")) {
            try {
              rows = JSON.parse(raw).map((r) => [String(r?.token ?? r?.access ?? ""), String(r?.accountId ?? "")])
            } catch { rows = [] }
          } else {
            rows = raw.split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
              .map((l) => l.split(/\t|\s*,\s*|\s{2,}/).map((x) => String(x ?? "").trim()))
          }

          if (!rows.length) { out.push({ type: "failed", error: "文件里没有可识别的账号" }); continue }

          for (const [tokenRaw, accountRaw] of rows) {
            if (signal?.aborted) break
            const token = stripTokenPrefixes(tokenRaw)
            const accountId = String(accountRaw ?? "").replace(/\D/g, "")
            if (!token) { out.push({ type: "failed", error: "空 token" }); continue }
            if (!accountId) { out.push({ type: "failed", error: "缺 accountId —— 没有它 AG-UI 一律 401" }); continue }
            const v = await verifyToken(token, accountId)
            // 与 persist 同口径：import 也是重登路径，成功后旧 thread/旧额度缓存必须失效
            // （宿主保存记录不会经过 persist，这里不清就会拿旧 token 时代的缓存继续用）。
            if (v.ok) forgetAccount(accountId)
            out.push(v.ok ? successOf(v.creds) : { type: "failed", error: v.reason })
          }
        }
        return out
      },

      async loader(getAuth) {
        return {
          baseURL: `${API_BASE}/api`,
          apiKey: PROVIDER,
          headers: {},
          async fetch(input, init) {
            const req = input instanceof Request ? input : null
            const url = String(req?.url ?? input ?? "")
            const signal = init?.signal ?? req?.signal

            // 只接管 chat/completions。宿主可能拿这个 loader 去打别的端点
            // （模型列表、embeddings、responses…），一律当 chat 处理会得到
            // 一堆无法解释的错误 —— 明确回 501，比乱答强。
            const path = (() => { try { return new URL(url, API_BASE).pathname } catch { return "" } })()
            // 作歌通道：/v1/audio/speech → AG-UI 报价/确认/轮询 → mp3 流。
            // POST 绝不重试（确认提交即扣费，重发 = 双倍计费），retries: 0。
            if (path && path.endsWith("/audio/speech")) {
              let abody = init?.body
              if (abody == null && req) abody = await req.clone().text()
              let parsedAudio = {}
              try { parsedAudio = typeof abody === "string" ? JSON.parse(abody) : (abody ?? {}) } catch {}
              const cooling = wafCooldownRemaining(Date.now())
              if (cooling > 0) return errorResponse(wafMessage(cooling), CODES.rateLimited, {
                signIn: "kept",
                headers: { "retry-after": String(Math.max(1, Math.ceil(cooling / 1000))) },
              })
              let creds
              try { creds = credsOf(await getAuth()) } catch {
                return errorResponse("读取登录态失败", CODES.signInRequired, { signIn: "expired" })
              }
              const audioRes = await handleAudioSpeech({
                token: creds.token,
                accountId: creds.accountId,
                body: parsedAudio,
                signal,
                fetchImpl: (u, i) => fetchWithRetry(u, i, { retries: 0, signal: i?.signal ?? signal }),
              })
              // 0.2.37：作歌成功（200 音频）⇒ 风控退避清零，与 chat 文本路径同口径。
              // 此前 audio 成功从不清零，被成功隔开的两次独立 WAF 事件冷却会翻倍
              // （30s → 60s → 120s），违反 waf.mjs「成功一次即清零」契约。
              if (audioRes?.ok) clearWaf()
              return audioRes
            }
            if (path && !path.endsWith("/chat/completions")) {
              return errorResponse(
                `MusicBuddy 插件只提供 chat/completions，不提供 ${path}`,
                CODES.notImplemented,
              )
            }

            let body = init?.body
            if (body == null && req) body = await req.clone().text()
            const headers = new Headers(init?.headers ?? req?.headers ?? {})
            const sessionID = headers.get("x-musicbuddy-session-id") || ""
            // 宿主放弃这一轮时 abort 的是 init.signal，必须一路带到上游
            return handleChat(getAuth, { headers, body, sessionID, signal })
          },
        }
      },

      async usage(getAuth, _provider, opts = {}) {
        // 契约：宿主放弃读取时会把 signal 交进来，上游读要能停
        const signal = opts?.signal
        // asked / printOnly 表示是用户主动点的刷新：那种不吃缓存
        const asked = opts?.asked === true || opts?.printOnly === true
        let creds
        try { creds = credsOf(await getAuth()) } catch {
          return { error: "读取登录态失败", windows: [], signIn: "kept" }
        }
        if (!creds.token) return { error: "未登录", windows: [], signIn: "expired" }
        if (!creds.accountId) {
          return { error: "登录态缺账号 ID（X-Account-Id），请重新登录", windows: [], signIn: "kept" }
        }
        // WAF 冷却期内不打上游：额度卡会被宿主周期性刷新，冷却期里每次读余额/翻页
        // 都是撞风控。快速失败说人话，signIn 保持 kept（风控不是登录失效）。
        const cooling = wafCooldownRemaining()
        if (cooling > 0) return { error: wafMessage(cooling), windows: [], signIn: "kept" }
        if (signal?.aborted) return { error: "额度读取已取消", windows: [], signIn: "kept" }
        // Token generation isolates quota cache entries.
        // 旧版只按 accountId 建键，30s TTL 内新 token 会吃旧 token 的余额并污染路由权重。
        const uKey = `${creds.accountId || creds.uid}|${String(creds.token).slice(-8)}`
        const hit = usageCache.get(uKey)
        // 并发单飞（与 models 同口径）：宿主画卡片与刷新额度并发时，同账号不能
        // 各打一遍 points/流水/user-info（读负载翻倍、放大限流面）。
        // asked（用户点刷新）也加入在途结果，避免并发双打。
        // pending 条目没有 at/ttl：显式先认 pending，不靠 Date.now()-undefined=NaN 短路（第七轮项6）
        // 0.2.45（AC8）：搭车方只 race 自己的 signal，发起方 promise 不带任何调用方 signal，
        // 记账全在发起方闭包内 —— 首个调用方取消不再连带取消所有搭车方。
        // 能力位属于调用方宿主，不能被首个实例写进共享缓存后固化。
        const forCaller = (reading) => reading?.error ? reading : {
          ...reading,
          actions: magpie?.cardActions === true
            ? (lastSongTask(creds.accountId)
              ? [
                  { id: "points", label: "查消费明细" },
                  { id: "song-task", label: "最近作歌任务" },
                  { id: "hotspot", label: "热点选题" },
                  { id: "referral-claim", label: "领邀请奖励" },
                ]
              : QUOTA_ACTIONS)
            : undefined,
        }
        if (hit?.pending) {
          const release = trackUsageCaller(hit.pending.__mbWork, signal)
          return raceCallerSignal(hit.pending, signal).then(forCaller).finally(release)
        }
        if (!asked && hit && Number.isFinite(hit.at) && Date.now() - hit.at < hit.ttl) return forCaller(hit.value)
        const work = new AbortController()
        const pending = (async () => {
        try {
          const res = await upstreamFetch(`${API_BASE}${P_POINTS_CURRENT}`, {
            headers: mbHeaders(creds.token, creds.accountId),
            signal: AbortSignal.any([work.signal, AbortSignal.timeout(10_000)]),
          })
          // 0.2.39：只读面 WAF 守卫 —— 风控页先命中余额端点时记冷却并说人话（旧版只报
          // 通用「code 」错误且不记账，宿主周期刷新额度卡持续撞风控）。
          const wms = await guardReadOnlyWaf(res)
          if (wms > 0) return { error: wafMessage(wms), windows: [], signIn: "kept" }
          const { doc, ok, expired, missingAccount, code } = await parseMb(res)
          if (missingAccount) {
            return { error: "上游不认这个账号 ID（X-Account-Id），请重新登录导入", windows: [], signIn: "kept" }
          }
          if (expired) return { error: `登录失效（code ${code}）`, windows: [], signIn: "expired" }
          if (!ok) return { error: `额度读取失败（code ${code}）`, windows: [], signIn: "kept" }

          // 响应形状实测（2026-12-08）：data.{availablePoints,frozenPoints,totalPoints,productId}
          // 注意：没有 currentPlanName，也没有冻结积分的解冻时间。plan 得另打 user/info。
          const data = doc?.data ?? {}
          const availRaw = data.availablePoints ?? data.balance ?? data.points
          const availN = num(availRaw)
          const has = availN !== null
          const avail = availN ?? 0
          const frozen = num(data.frozenPoints)

          // 额度卡的主窗口。优先用「今日消耗 / 今日起始池」的数量型窗口 ——
          // 只有这样才有进度条（契约里没有 used 的窗口是 text-only，路由也不计入）。
          // 分母是「当前余额 + 今日已消耗」，不是「每日发放 1000」：实测每日发放只是
          // 每天送的分，用户实际从累计余额里扣，拿 1000 当分母会算出「已用 180%」。
          let todayWin = null
          if (has) {
            // 今日消耗要翻页（每次最多 5 页 × 100 条），比余额贵得多。
            // 单独缓存 60 秒：额度卡刷新时不该每次都翻页。
            // 0.2.45（O8）：键同样带 token 代际，换 token 后不得吃旧账号的消耗。
            const tKey = `daily|${creds.accountId}|${String(creds.token).slice(-8)}`
            let t = dailyCache.get(tKey)
            // asked（用户点了刷新）不吃缓存，否则点了没反应
            if (asked || !t || Date.now() - t.at > DAILY_TTL_MS) {
              const got = await todayConsumption(creds.token, creds.accountId, { signal: work.signal })
              // 写回守卫（第七轮）：重登可能已在翻页在途时清掉 daily|acc 与 usage pending，
              // 只有本 pending 仍是登记的那个才落缓存，旧 token 的消耗不得写回
              if (got) { t = { at: Date.now(), value: got }; if (usageCache.get(uKey)?.pending === pending) dailyCache.set(tKey, t) }
              else t = null
            }
            if (t) todayWin = dailyUsageWindow({ spent: t.value.spent, balance: avail, truncated: t.value.truncated, partial: t.value.partial })
          }

          // 主窗口是进度条（今日消耗占今天起始池的比例）；
          // 余额单独一条钱包型窗口 —— 进度条看的是「今天烧了多少」，余额看的是「还有多少」，
          // 两条都是用户要的信息，合并成一条会丢一个。
          const windows = todayWin
            ? [
                todayWin,
                { name: "积分余额", balance: Math.max(0, avail), unit: "积分", display: `剩余 ${avail}` },
              ]
            : has
              // 拿不到今日消耗（接口失败）时退回纯钱包型：只给余额，不编分母
              ? [{ name: "积分余额", balance: Math.max(0, avail), unit: "积分", display: `剩余 ${avail}` }]
              : [{ name: "积分余额", aside: true, display: "上游没有返回余额", unit: "积分" }] // 铁律：没报余额就不写 used，绝不填 0

          // 冻结积分单独一条窗口：它会在某个时间点解冻，与本条不是同一笔钱。
          // 上游不给解冻时间（实测无该字段），所以只报数额，不编 runsOutAt。
          if (Number.isFinite(frozen) && frozen > 0) {
            windows.push({ name: "冻结积分", balance: frozen, unit: "积分", display: `冻结 ${frozen}` })
          }

          // 即将过期（只读 GET，失败就跳过这条窗口，不影响主卡片）。
          // 实测形状：data.{windowDays, totalExpiringPoints}（windowDays=31）。
          let exp = !asked ? expCache.get(uKey) : null
          if (!exp || Date.now() - exp.at > EXP_TTL_MS) {
            try {
              const er = await upstreamFetch(`${API_BASE}${P_POINTS_EXPIRATIONS}`, {
                headers: mbHeaders(creds.token, creds.accountId),
                signal: AbortSignal.any([work.signal, AbortSignal.timeout(8_000)]),
              })
              if (await guardReadOnlyWaf(er) > 0) throw new Error("waf-skip") // 记冷却，跳过过期窗口
              const ed = await parseMb(er)
              const points = num(ed?.doc?.data?.totalExpiringPoints)
              const days = num(ed?.doc?.data?.windowDays)
              if (ed.ok && Number.isFinite(points) && points > 0) {
                exp = { at: Date.now(), points, days }
                expCache.set(uKey, exp)
              } else exp = null
            } catch { /* 过期信息是锦上添花，读不到不报错 */ }
          }
          if (exp?.points > 0) {
            windows.push({
              name: "即将过期",
              balance: exp.points,
              unit: "积分",
              display: exp.days > 0 ? `${exp.days} 天内过期 ${exp.points}` : `即将过期 ${exp.points}`,
            })
          }

          // 0.2.45：邀请进度不再在 usage 里读。宿主契约的 usage 返回字段只有
          // {plan,user,until,renew,balance,error,windows[],resets,signIn,actions}（contract.md:92），
          // 宿主二进制里 `quotaHint` 0 命中 —— 旧版每次 usage 白打一次 /referral/overview，
          // 结果两处都不显示。邀请数据仍由 referral-claim 按钮按需读取，能力没丢。

          let plan = !asked ? planCache.get(uKey) : null
          if (!plan || Date.now() - plan.at > PLAN_TTL_MS) {
            plan = null
            const value = await planOf(creds, work.signal)
            if (!work.signal.aborted) {
              plan = { at: Date.now(), value }
              planCache.set(uKey, plan)
            } else {
              plan = { at: 0, value }
            }
          }
          if (work.signal.aborted) return { error: "额度读取已取消", windows: [], signIn: "kept" }
          const out = {
            plan: plan.value,
            user: creds.displayName || creds.uid,
            // 成功读取省略 signIn：宿主靠干净读取清除 lapsed 标记。
            // 顶层 balance 只认字符串
            balance: has ? `${avail} 积分` : "",
            windows,
            // 卡片按钮：id 必须出现在这次 reading 里，否则宿主拒绝执行。
            // ⚠ 宿主 actionsOf 硬截断前 4 个（契约 snapshot:6228 `if(out.length>=4)break`，
            //   skill contract.md「最多前 4 个」）。所以这里**只声明恰好 4 个**，不再声明
            //   会被静默丢弃的死按钮（第十五轮查证：旧版声明 7 个，messages/prices/
            //   referral-claim 永不可达，0.2.0 CHANGELOG 宣称 5 新按钮实际只 2 个生效）。
            //   取舍（用户 2026-12-11 定）：保留唯一能领积分的写动作 referral-claim，
            //   配创作核心 hotspot/works 与消费透明 points；去掉只开 URL 的 invite 与
            //   纯信息的 messages/prices。action() 仍保留全量 handler 作防御覆盖。
            // 由 forCaller 根据宿主能力位补入 actions，共享缓存不存调用方能力。
          }
          // ⚠ 重登（forgetAccount）可能已在途时清掉本 key：只有本 pending 仍是登记的那个才写回，
          //   否则旧 token 的余额会顶掉新登录的读取（第七轮实证竞态，与 threadFor 同款守卫）
          if (usageCache.get(uKey)?.pending === pending) usageCache.set(uKey, { at: Date.now(), ttl: USAGE_OK_MS, value: out })
          return out
        } catch (e) {
          const fail = { error: `额度读取失败：${e?.message ?? e}`, windows: [], signIn: "kept" }
          // 失败记账归共享请求自身，调用方取消不参与缓存写回。
          if (!work.signal.aborted && usageCache.get(uKey)?.pending === pending) usageCache.set(uKey, { at: Date.now(), ttl: USAGE_FAIL_MS, value: fail })
          return fail
        } finally {
          if (usageCache.get(uKey)?.pending === pending) usageCache.delete(uKey)
        }
        })()
        pending.__mbWork = work
        usageCache.set(uKey, { pending })
        const release = trackUsageCaller(work, signal)
        return raceCallerSignal(pending, signal).then(forCaller).finally(release)
      },

      /** 卡片按钮。宿主只执行这次 usage() 里声明过的 id。 */
      async action(getAuth, _provider, { id, signal } = {}) {
        if (id === "invite") return { url: INVITE_URL, message: "已在浏览器打开邀请页" }
        if (id === "song-task") {
          let c
          try { c = credsOf(await getAuth()) } catch { return { message: "读取登录态失败" } }
          const t = lastSongTask(c.accountId)
          if (!t) return { message: "还没有记录到作歌任务" }
          try {
            const { outcome } = await songTaskStatus({
              token: c.token, accountId: c.accountId, taskId: t.taskId, signal, fetchImpl: upstreamFetch,
            })
            const resume = `调用 /v1/audio/speech 并带 {"task_id":"${t.taskId}"} 或 {"task_id":"latest"} 可继续下载。`
            if (outcome.kind === "ready") return { message: `最近作歌任务 ${t.taskId} 已完成。${resume}` }
            if (outcome.kind === "failed") return { message: `最近作歌任务 ${t.taskId} 失败：${outcome.message}` }
            return { message: `最近作歌任务 ${t.taskId} 仍在生成中，稍后再点一次查询。` }
          } catch (e) {
            return { message: `最近作歌任务 ${t.taskId}，状态查询失败：${e?.message ?? e}` }
          }
        }
        // WAF 冷却期内不打上游：洞察/明细按钮都读上游，冷却期里点一次撞一次风控。
        const cooling = wafCooldownRemaining()
        if (cooling > 0) return { message: wafMessage(cooling) }
        // 0.2.0 新增按钮：只读洞察 + 用户手点型奖励领取（不自动轮询、不自动 bind）
        const INSIGHT_ACTIONS = {
          hotspot: hotspotTopics,
          works: worksOverview,
          messages: messagesDigest,
          prices: toolPrices,
          "referral-claim": claimReferralRewards,
        }
        if (INSIGHT_ACTIONS[id]) {
          let c
          try { c = credsOf(await getAuth()) } catch { return { message: "读取登录态失败" } }
          if (!c.token || !c.accountId) return { message: "未登录" }
          try {
            const text = await INSIGHT_ACTIONS[id]({ token: c.token, accountId: c.accountId, signal })
            return { message: text || "（上游没返回内容）" }
          } catch (e) {
            return { message: `读取失败：${e?.message ?? e}` }
          }
        }
        if (id !== "points") return { message: `未知按钮：${String(id)}` }

        let creds
        try { creds = credsOf(await getAuth()) } catch { return { message: "读取登录态失败" } }
        if (!creds.token || !creds.accountId) return { message: "未登录" }

        try {
          const res = await upstreamFetch(`${API_BASE}${P_POINTS_CONSUMPTIONS}?page=1&pageSize=3`, {
            headers: mbHeaders(creds.token, creds.accountId),
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
          })
          const awms = await guardReadOnlyWaf(res)
          if (awms > 0) return { message: wafMessage(awms) }
          const { doc, ok, code } = await parseMb(res)
          if (!ok) return { message: `消费明细读取失败（code ${code}）` }
          // 响应对应实测（2026-12-08）：data.{total, pageNo, pageSize, items[]}
          //   items[].{consumptionId, title, pointDelta, entryType, displayDelta, balanceAfter, occurredTime}
          const items = doc?.data?.items ?? doc?.data?.list ?? doc?.data?.records ?? []
          const total = num(doc?.data?.total)
          if (!Array.isArray(items) || !items.length) return { message: "还没有消费记录" }
          const last = items[0]
          // 0.2.40（R5-chat P3-7）：?? 不跳空串 —— pointDelta:"" 时旧版 num("")=null 报
          // 「数额上游未报」，尽管 displayDelta="-300" 有效。先各自 num 再 ??（跳过 null）。
          const delta = num(last?.pointDelta) ?? num(last?.displayDelta)
          const what = String(last.title ?? "对话")
          const after = num(last?.balanceAfter)
          const when = String(last.occurredTime ?? "")
          const tail = Number.isFinite(after) ? `，余额 ${after}` : ""
          return {
            message: `${total !== null ? `共 ${total} 条。` : ""}最近一条：${what} ${delta === null ? "数额上游未报" : `${delta < 0 ? `消耗 ${-delta}` : `增加 ${delta}`} 积分`}${tail}${when ? `（${when}）` : ""}`,
          }
        } catch (e) {
          return { message: `消费明细读取失败：${e?.message ?? e}` }
        }
      },

      /**
       * 签到（自动领每日登录积分）。
       *
       * 逆向结论（2026-12-09 实测）：MusicBuddy 官网/App 每次启动都 POST
       * `/openapi/musicbuddy/api/session/bootstrap`，服务端据此记一次登录并发当日
       * DAILY_LOGIN 积分（+1000）。网页没有「领取」按钮，验证码只出现在网页登录风控里；
       * 插件持有有效 token，直接调 bootstrap 即可代领，无需 App/验证码。
       *
       * 实测 before/after（同一账号 5491001）：
       *   调前：今日流水无「每日登录」入账，余额 9886
       *   调后：新增「每日登录MusicBuddy赠送 +1000」@2026-12-09 00:50:23，余额 10886
       *
       * 流程：先查流水（幂等，今天已签就不重复调）→ 无入账则调 bootstrap → 再查流水确认。
       * 铁律：只认流水实证，bootstrap 成功≠积分到账；仍无入账如实回 captcha，绝不虚报。
       */
      async checkin(getAuth, _provider, opts = {}) {
        const signal = opts?.signal
        let creds
        try { creds = credsOf(await getAuth()) } catch {
          return { outcome: "failed", message: "读取登录态失败" }
        }
        if (!creds.token) return { outcome: "inactive", message: "未登录 MusicBuddy" }
        if (!creds.accountId) return { outcome: "failed", message: "缺少 X-Account-Id（账号 ID），请重新登录以补全" }

        // WAF 冷却期内不打上游：签到由宿主调度，冷却期里查流水 + POST bootstrap 都是撞风控。
        const cooling = wafCooldownRemaining()
        if (cooling > 0) return { outcome: "failed", message: wafMessage(cooling) }
        if (signal?.aborted) return { outcome: "failed", message: "签到已取消；本次未确认到账，可再次查询积分流水" }

        const sig = () => signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000)

        // 查今日「每日登录」入账：GRANT + 正分 + title 含「每日登录」+ 北京时间今天
        const queryToday = async () => {
          // ⚠ 北京日期必须**每次查询时**取，不能在签到开头算一次复用：bootstrap + 500ms
          //   复核可能恰好跨过北京零点，入账落在次日，而开头算的 today 仍是旧日 ⇒
          //   after 复核匹配不上次日入账 ⇒ 明明到账却误报 captcha（第六轮实证）。
          //   第九轮：日期判定改用 daily-usage.isToday（内部每次调用取 now，语义同上），
          //   与今日消耗同口径，且接受 ISO-Z/偏移变体（现网北京本地串行为不变）。
          const res = await upstreamFetch(`${API_BASE}${P_POINTS_CONSUMPTIONS}?page=1&pageSize=100`, {
            headers: mbHeaders(creds.token, creds.accountId), signal: sig(),
          })
          if (await guardReadOnlyWaf(res) > 0) return { error: "queryFailed" } // 记冷却
          const { doc, ok, expired, missingAccount } = await parseMb(res)
          if (missingAccount) return { error: "missingAccount" }
          if (expired) return { error: "expired" }
          if (!ok) return { error: "queryFailed" }
          if (!Array.isArray(doc?.data?.items)) return { error: "queryFailed" }
          const items = doc.data.items
          const daily = items.find((x) => {
            if (x?.entryType !== "GRANT") return false
            // 0.2.40（R5-chat P3-6）：num 迁移漏了 checkin —— Number([1000])=1000>0 会把
            // 数组形 pointDelta 编造成「done credit 1000 已到账」。严格 num，null/非正跳过。
            const pd = num(x?.pointDelta)
            if (pd === null || pd <= 0) return false
            if (!/每日登录/.test(String(x?.title ?? ""))) return false
            return isToday(x?.occurredTime ?? x?.businessDate ?? "")
          })
          return daily ? { credit: num(daily.pointDelta) ?? 0 } : {}
        }

        try {
          // ① 今天已签 → 直接报到账，不重复触发 bootstrap（幂等且省一次写请求）
          const before = await queryToday()
          if (signal?.aborted) throw Object.assign(new Error("签到已取消"), { name: "AbortError" })
          if (before.error === "missingAccount") return { outcome: "failed", message: "缺少 X-Account-Id（账号 ID），请重新登录以补全" }
          if (before.error === "expired") return { outcome: "inactive", message: "登录已失效，请重新登录" }
          if (before.error === "queryFailed") return { outcome: "failed", message: "读取积分流水失败" }
          if (before.credit) {
            return { outcome: "done", credit: before.credit,
              message: `今日每日登录奖励 ${before.credit} 积分已到账。` }
          }

          // ② 今天没签 → 调 bootstrap 触发服务端记一次登录并发放当日积分
          const boot = await upstreamFetch(`${API_BASE}${P_SESSION_BOOTSTRAP}`, {
            method: "POST", body: "{}", headers: mbHeaders(creds.token, creds.accountId), signal: sig(),
          })
          const bwms = await guardReadOnlyWaf(boot)
          if (bwms > 0) return { outcome: "failed", message: wafMessage(bwms) }
          const b = await parseMb(boot)
          if (signal?.aborted) throw Object.assign(new Error("签到已取消"), { name: "AbortError" })
          if (b.expired) return { outcome: "inactive", message: "登录已失效，请重新登录" }
          if (b.missingAccount) return { outcome: "failed", message: "缺少 X-Account-Id（账号 ID），请重新登录以补全" }
          if (!b.ok) return { outcome: "failed", message: `触发登录奖励失败：${redact(b.message || "上游拒绝", [creds.token]).slice(0, 120)}` }

          // ③ bootstrap 成功 ≠ 一定到账：再查流水实证，仍无则如实回 captcha
          await new Promise((r) => setTimeout(r, 500))
          const after = await queryToday()
          if (signal?.aborted) throw Object.assign(new Error("签到已取消"), { name: "AbortError" })
          if (after.error === "expired") return { outcome: "inactive", message: "登录已失效，请重新登录" }
          if (after.error === "queryFailed") return { outcome: "failed", message: "复核积分流水失败" }
          if (after.credit) {
            return { outcome: "done", credit: after.credit,
              message: `已自动签到：每日登录奖励 ${after.credit} 积分到账。` }
          }
          // 0.2.37：bootstrap 成功但未观察到入账 ≠ captcha。契约里 captcha 表示
          // 「要人解验证码，永不代解」；真实原因可能是标题改名或入账在第 100 条之后，
          // 用户对着不存在的验证码无从下手。归 failed 并如实说明。
          return { outcome: "failed",
            message: "已触发登录，但今日每日登录积分未观察到入账（可能已领取、标题变化或流水未读全），插件不虚报到账。" }
        } catch (e) {
          if (e?.name === "AbortError" || signal?.aborted) return { outcome: "failed", message: "签到已取消；本次未确认到账，可再次查询积分流水" }
          return { outcome: "failed", message: redact(`自动签到失败：${e?.message ?? e}`, [creds.token]) }
        }
      },
    },
  }
}

/**
 * 读会员等级。points/current 不返回 plan，user/info 有 vipName（实测「免费版」）。
 * 读不到就用中性说法，不编。
 */
async function planOf(creds, signal) {
  try {
    const res = await upstreamFetch(`${API_BASE}/user/info`, {
      headers: mbHeaders(creds.token, creds.accountId),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
    })
    if (await guardReadOnlyWaf(res) > 0) return "MusicBuddy" // 记冷却，plan 读不到回中性
    const { doc, ok } = await parseMb(res)
    if (!ok) return "MusicBuddy"
    const d = doc?.data ?? {}
    // 空串/空白/非字符串的 vipName 视为「读不到」，回退 currentPlanName → isVip → 中性。
    // ?? 不跳过空串：vipName="" 会挡住 currentPlanName 并让卡片 plan 显示为空（第十六轮）。
    const pick = (v) => (typeof v === "string" && v.trim() !== "" ? v : null)
    return pick(d.vipName) ?? pick(d.currentPlanName) ?? (d.isVip ? "会员" : "免费版")
  } catch {
    return "MusicBuddy"
  }
}

export const _internal = {
  PROVIDER, credsOf, recordOf, successOf, errorResponse, snapshotModels, modelCandidates,
  openaiToAgui, threadCache, threadGet, threadSet, THREAD_MOST, verifyToken, CODES, codeOfStatus,
  BRIDGE_PEEK_CHARS, peekAguiStream,
}
