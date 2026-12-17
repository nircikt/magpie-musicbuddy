// AG-UI 协议 ↔ OpenAI chat/completions 翻译层
// 依据 evidence/agui-protocol.md（前端源码字面量逆向）
import { randomUUID } from "node:crypto"
import {
  API_BASE,
  P_MODELS, P_SESSION_CREATE, P_CHAT,
  CONTEXT_WINDOW, DEFAULT_MODEL, CHAT_CATEGORIES, modelEntry, audioModelEntry, SSE_BODY_IDLE_MS, SSE_TERMINAL_DRAIN_MS,
  SUCCESS_BIZ_CODES,
  MAX_SYSTEM_PROMPT_CHARS,
  MAX_FORWARDED_USER_CHARS, CONTEXT_REPLAY_MAX_CHARS, MAX_TOOL_RESULT_CHARS, capForUpstream,
  familyOf, categoryTag, num,
} from "./constants.mjs"
import { mbHeaders, parseMb, MISSING_ACCOUNT_RE } from "./credential.mjs"
import { CODES, errorFrame, codeOfRunError, STATUS_OF, codeOfStatus, redact, fromNetworkError, EXPIRED_CODES } from "./errors.mjs"
import { wafMessage, looksLikeWaf, noteWafHit, wafCooldownRemaining } from "./waf.mjs"
import { readBodyBounded } from "./body.mjs"


// ─── 计费账本 ────────────────────────────────────────────────────────────────
// 只累计 run_billing_summary 事件里的真实 chargedPoints，不写盘、不含 token。
// 挂在 globalThis：宿主可能在同一进程里加载两份插件模块（网关与 GUI 测试），
// 各持一份模块级变量会导致账本分裂。
const BILLING_KEY = "__musicbuddyBilling"
const billingLedger = (globalThis[BILLING_KEY] ??= { sessions: new Map(), total: 0, runs: 0 })
const CANDIDATE_KEY = "__musicbuddyModelCandidates"
const modelCandidateList = (globalThis[CANDIDATE_KEY] ??= [])

export function modelCandidates() {
  return modelCandidateList.slice()
}

export function recordBilling(sessionID, chargedPoints, model) {
  if (!Number.isFinite(chargedPoints) || chargedPoints <= 0) return
  billingLedger.total += chargedPoints
  billingLedger.runs += 1
  const key = String(sessionID || "default")
  const prev = billingLedger.sessions.get(key) ?? { points: 0, runs: 0 }
  prev.points += chargedPoints
  prev.runs += 1
  prev.model = model
  prev.at = Date.now()
  billingLedger.sessions.delete(key)
  billingLedger.sessions.set(key, prev)
  while (billingLedger.sessions.size > 500) {
    billingLedger.sessions.delete(billingLedger.sessions.keys().next().value)
  }
}

export function billingSnapshot() {
  return { total: billingLedger.total, runs: billingLedger.runs, sessions: billingLedger.sessions.size }
}

/** 从 SSE 事件里取真实扣分：settled 优先于 pending，同状态取 updatedAt 更新的 */
export function chargedPointsOf(ev) {
  if (ev?.type !== "CUSTOM" || ev?.name !== "musicbuddy.run_billing_summary") return null
  const v = ev.value ?? {}
  // 0.2.39：严格数值判定（单一真源 constants.num）。旧版 Number(v.chargedPoints) 会把
  // null/false/""/[] 编成 0、[5] 编成 5 —— pending(300)→settled(缺失) 被 preferBilling
  // 升级成 settled 0，真实扣分一分不记（账本与 usage 显示双双失真）。
  const cp = num(v.chargedPoints)
  if (cp === null || cp < 0) return null
  // ⚠ updatedAt 必须归一成有限数（第十二轮）：非数值（如 ISO 日期串）经 Number() 变 NaN，
  //   而 NaN >= x 恒 false ⇒ preferBilling 的同态比较被首帧永久冻结，之后更新的
  //   settled 真值一律被丢弃（账本记旧值、usage 显示旧值）。非有限一律当 0（最旧），
  //   让后续任何正常帧都能覆盖它；跨态 pending→settled 升级本就不受 updatedAt 影响。
  const ua = Number(v.updatedAt ?? 0)
  return { points: cp, status: String(v.status ?? ""), updatedAt: Number.isFinite(ua) ? ua : 0 }
}

/** 计费快照取舍（第九轮）：settled 是终态真值，**任何**晚到 pending 都不许回退它
 *  （旧版 `cp.updatedAt >= billing.updatedAt` 会让 updatedAt 更新的 pending 覆盖 settled：
 *   显示回退 pending；pending 估价更高时账本多记差额，pending 为 0 时真实扣分一分不记）。
 *  跨状态只允许 pending→settled 升级；同状态取 updatedAt 更新的。 */
const preferBilling = (prev, cp) => {
  if (!prev) return cp
  if (cp.status === "settled" && prev.status !== "settled") return cp
  if (prev.status === "settled" && cp.status !== "settled") return prev
  return cp.updatedAt >= (prev.updatedAt ?? 0) ? cp : prev
}

const uuid = () => randomUUID().replaceAll("-", "")
const msgId = () => `message_${uuid()}`

// ─── 模型目录 ────────────────────────────────────────────────────────────────
/** GET /api/agui/models → magpie models 对象 */
export async function loadModels(token, accountId = "", fetchImpl = fetch, signal) {
  // 兼容旧调用 loadModels(token, fetchImpl)
  if (typeof accountId === "function") { fetchImpl = accountId; accountId = "" }
  const res = await fetchImpl(`${API_BASE}${P_MODELS}`, {
    headers: mbHeaders(token, accountId),
    // 宿主放弃列目录时（signal）要能立刻停，别为一个没人要的列表继续等
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  })
  // 0.2.45：先有界读完整响应体，再在同一份文本上判 WAF 与 JSON —— 旧版
  // guardReadOnlyWaf(clone) + parseMb(original) 双读，错误体挂死/超大时无上限（X1/X2）。
  const body = await readBodyBounded(res, { idleMs: 10_000, maxBytes: 2 * 1024 * 1024 })
  if (looksLikeWaf(body.text)) throw new Error(wafMessage(wafCooldownRemaining() || noteWafHit()))
  if (body.timedOut || body.truncated) {
    throw Object.assign(new Error(body.timedOut ? "模型目录响应体读取超时" : "模型目录响应体超限，未读完整"), {
      status: body.timedOut ? 504 : 502, code: body.timedOut ? CODES.upstreamTimeout : CODES.upstreamError,
    })
  }
  // 复用短业务码净化与 401 missingAccount 分流；网络 body 只读一次，重建的是有界文本。
  const { doc, expired, missingAccount, ok, code } = await parseMb(new Response(body.text, { status: res.status }))
  if (missingAccount) {
    throw Object.assign(new Error(`模型目录账号 ID 不被上游接受（code ${code}）`), { status: 400, code: CODES.missingAccount })
  }
  if (expired) {
    const e = new Error(`登录失效（code ${code}）`)
    e.signIn = "expired"
    throw e
  }
  if (!ok || !Array.isArray(doc?.models)) {
    // 0.2.38：code 缺席时的响应体兜底要脱敏 —— 上游实测会回显请求头 token（BUG #166），
    // 这段进 models 钩子的 fellBackWhy / 日志。
    const why = code ? `code ${code}` : redact(JSON.stringify(doc ?? {}), [token]).slice(0, 200)
    throw new Error(`模型目录异常：${why}`)
  }

  const models = {}
  // 同一个 id 会在 text / lyrics 两个类目下各出现一次（实测 15 条 / 10 个唯一 id），
  // 单价相同但用途不同：**类目进 tag、厂商进 family**，name 保持纯 label。
  //   旧版把类目拼进 name（"DeepSeek V4.1 Flash · text/lyrics"），GUI 里又长又难认，
  //   还挡住了按厂商分组 —— GUI 认的是契约 Model.family，name 里塞什么都没用。
  //
  // ⚠ category = "music" 的是**作歌模型**（tme-standard / mureka_9.5 / mureka_8）：
  //   0.2.0 起以 audio-only 条目进目录（capabilities.output.text=false ⇒ 宿主自动
  //   踢出 chat 列表、进 /v1/audio/speech 路由）。chat 路径上游对它们 400。
  //   站点自己的模型选择器也只列 7 个（10 减去 3 个 music）。
  const seenCategory = {}
  for (const m of doc.models) {
    if (!m?.id) continue
    // 畸形 id 与 Object.prototype 同名（__proto__/constructor/toString…）：普通对象
    // 装不下这类键（seenCategory 会命中继承属性致 .includes 崩溃、__proto__ 赋值
    // 改原型），整条跳过，不崩整份目录（第十三轮；现网目录 id 为固定 slug，触不到）。
    if (Object.prototype.hasOwnProperty.call(Object.prototype, String(m.id))) continue
    const cat = String(m.category ?? "")
    // 作歌模型（music）走 audio-only 条目：进 /v1/audio/speech 路由，不进 chat 列表
    if (cat === "music") {
      if (!models[m.id]) {
        models[m.id] = audioModelEntry({
          id: m.id,
          name: m.label || m.id,
          costMultiplier: m.costMultiplier,
        })
      }
      continue
    }
    if (!CHAT_CATEGORIES.includes(cat)) {
      // AY：未知/实验 category 不静默丢掉，进入候选集并保留来源证据。
      if (!modelCandidateList.some((x) => x.id === String(m.id) && x.category === cat)) {
        modelCandidateList.push({
          id: String(m.id),
          category: cat,
          label: String(m.label ?? m.id),
          description: String(m.description ?? m.description_detail ?? ""),
          at: Date.now(),
        })
        if (modelCandidateList.length > 200) modelCandidateList.shift()
      }
      continue
    }
    seenCategory[m.id] = seenCategory[m.id] || []
    if (cat && !seenCategory[m.id].includes(cat)) seenCategory[m.id].push(cat)
    const cats = seenCategory[m.id]
    const category = cats.join("/")
    // ⚠ metrics 实测是数组 [{label, value}]（如 "推理能力/中等"），不是带 contextWindow 的对象。
    //   读 metrics.contextWindow 永远是 undefined，上下文只能落到常量 CONTEXT_WINDOW。
    //   平台目录本身不下发窗口大小，1,048,576 来自 context_usage_updated 事件自报。
    // ⚠ costMultiplier 实测是数字，但仍防御性 Number()：字符串会让 rate 被宿主当非法值丢掉。
    models[m.id] = modelEntry({
      id: m.id,
      name: m.label || m.id,   // 纯 label，不带任何后缀
      category,
      tag: categoryTag(category),   // "文本" / "歌词" / "文本/歌词"
      // 上游不下发厂商，按 id 推；推不出就不传，modelEntry 也不会编
      family: familyOf(m.id) || undefined,
      context: CONTEXT_WINDOW,
      output: undefined, // 上游目录未报告输出 token 限额，保留未知，不拿客户端默认值冒充。
      description: m.description || m.description_detail || "",
      availability: m.availability,
      costMultiplier: m.costMultiplier,
    })
  }
  return models
}

// ─── 会话管理 ────────────────────────────────────────────────────────────────
/** POST /api/agui/sessions/create → session.id（threadId） */
export async function createSession(token, stateObj, accountId = "", fetchImpl = fetch, signal) {
  // 兼容旧调用 createSession(token, stateObj, fetchImpl)
  if (typeof accountId === "function") { fetchImpl = accountId; accountId = "" }
  // 实测 2026-12-08：body 要裸 state 对象，不是 {state: "..."}（后者 400「state 必须是对象」）
  let res
  try {
    res = await fetchImpl(`${API_BASE}${P_SESSION_CREATE}`, {
      method: "POST",
      headers: mbHeaders(token, accountId),
      body: JSON.stringify(stateObj ?? {}),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    })
  } catch (e) {
    // 0.2.39：网络层异常必须带真实 status —— 旧版裸 Error 落上层 catch 吞成 502，
    // 超时被降级成「上游故障」诱导宿主重试（与 chat POST 的 fromNetworkError 口径漂移）。
    if (e?.name === "TimeoutError") {
      throw Object.assign(new Error(`会话创建超时：${e?.message ?? e}`), { status: 504, code: CODES.upstreamTimeout })
    }
    // 0.2.40（R5-chat P2-3）：其余网络错误（TypeError/AbortError 等）统一走 fromNetworkError
    // 归 503 upstream_unavailable（与 chat POST 同口径），不再裸抛被上层吞成 502。
    const f = fromNetworkError(e)
    throw Object.assign(new Error(f.message), { status: f.status, code: f.code, signIn: f.signIn })
  }
  // 有界读一次，WAF 与 JSON 都在同一份正文上判断；旧版 clone + parseMb
  // 会把同一个响应读两遍。
  const bodyRead = await readBodyBounded(res, { idleMs: 10_000, maxBytes: 2 * 1024 * 1024 })
  if (looksLikeWaf(bodyRead.text)) {
    const ms = wafCooldownRemaining() || noteWafHit()
    throw Object.assign(new Error(wafMessage(ms)), {
      status: 429, code: CODES.rateLimited, retryAfterMs: ms,
    })
  }
  if (bodyRead.timedOut || bodyRead.truncated) {
    throw Object.assign(new Error(bodyRead.timedOut ? "会话创建响应体读取超时" : "会话创建响应体超限"), {
      status: bodyRead.timedOut ? 504 : 502,
      code: bodyRead.timedOut ? CODES.upstreamTimeout : CODES.upstreamError,
    })
  }
  const { doc, ok, expired, missingAccount, code } = await parseMb(
    new Response(bodyRead.text, { status: res.status, headers: res.headers }),
  )
  if (expired) {
    const e = new Error(`登录失效（code ${code}）`)
    e.signIn = "expired"
    throw e
  }
  // 第二十轮：与 chat /api/agui/chat、audio 报价轮/轮询同口径——401+X-Account-Id 文案
  //   是账号 ID 配置问题（400 invalid_request），不是上游故障。createSession 是 chat
  //   （threadFor）与 audio 共用的第一处 AG-UI 调用：accountId 存在但错/陈旧时上层预检
  //   放行、在此撞 401。旧版只解构 4 字段漏 missingAccount，落 !ok ⇒ 裸 Error 无
  //   status/code ⇒ 上层 catch 吞成 502 upstream_error，诱导 agent 当上游故障重试
  //   （作歌路径更是扣费动作）。signIn 保持 kept（重登修不好账号 ID 配置，别标 expired）。
  if (missingAccount) {
    throw Object.assign(new Error(`会话创建被拒：账号 ID 不被上游接受（code ${code}）。请用「浏览器登录」重新导入（同时抓 token 和 accountId）`), { status: 400, code: CODES.missingAccount })
  }
  const id = doc?.session?.id ?? doc?.data?.session?.id
  if (!ok || !id) {
    // code 缺席时把响应体带上，否则日志里只有一个空的「code 」没法查。
    // 0.2.38：兜底体脱敏（上游会回显 token，这段进 handleChat catch 的 log）。
    const why = code
      ? `code ${code}`
      : redact(JSON.stringify(doc ?? {}), [token]).slice(0, 200)
    // 0.2.39：保留真实 HTTP 状态与退避头 —— 429 落上层必须还是 429+Retry-After
    //（旧版裸 Error 被吞成 502 upstream_error 且丢 Retry-After，宿主指数重试放大限流）。
    const st = Number(res.status) || 0
    const e = new Error(`创建会话失败：${why}`)
    if (st >= 400) {
      e.status = st
      e.code = codeOfStatus(st)
      if (st === 429) {
        // 0.2.40（R5-chat P3-9）：HTTP-date 形态的 Retry-After 也要解析（与 chat POST 429
        // 分支同口径）。旧版只 Number() ⇒ date 串变 NaN 恒回退 60s，忽略上游真实退避。
        const ra = res.headers?.get?.("retry-after")
        const secs = Number(ra)
        let ms = 60_000
        if (Number.isFinite(secs)) { if (secs > 0) ms = Math.min(secs * 1000, 60_000) }
        else {
          const when = Date.parse(ra ?? "")
          if (Number.isFinite(when)) ms = Math.max(1000, Math.min(when - Date.now(), 60_000))
        }
        e.retryAfterMs = ms
      }
    }
    throw e
  }
  return String(id)
}

// ─── OpenAI → AG-UI 请求体 ───────────────────────────────────────────────────
/**
 * body: OpenAI chat/completions 请求
 * threadId: AG-UI 会话 id
 * 返回 AG-UI /api/agui/chat 的 body
 */
/**
 * 把 OpenAI 的 content（字符串或多段数组）压成 AG-UI 要的**非空字符串**。
 *
 * ⚠ 实测（2026-12-08）：AG-UI 的 message.content 必须是字符串，
 *   传多段数组会 400「当前用户消息 content 必须是非空字符串」。
 *   所以图片/文件块不能原样转发 —— 必须降级成文字说明，
 *   否则用户一贴图，整轮请求直接失败，且报错指向 content 而不指向图片，
 *   极难定位。JSON.stringify 更糟：会把 base64 当正文塞给模型。
 */
function flattenContent(content) {
  if (typeof content === "string") return content
  if (content == null) return ""
  if (Array.isArray(content)) {
    const parts = []
    for (const p of content) {
      const t = String(p?.type ?? "")
      if (t === "text" && typeof p?.text === "string") parts.push(p.text)
      else if (t === "image_url" || t === "image" || t === "input_image") {
        parts.push("[图片：本供应商只接受纯文本，图片未发送]")
      } else if (t === "file" || t === "input_file" || t === "document") {
        parts.push("[文件：本供应商只接受纯文本，文件未发送]")
      } else if (typeof p?.text === "string") parts.push(p.text)
    }
    return parts.join(String.fromCharCode(10))
  }
  if (typeof content === "object" && typeof content.text === "string") return content.text
  return String(content)
}

/** 宿主追加的纯 reminder user 消息（激活指令/会话信息/时间戳），不是用户原话。
 *  导出供 index.mjs 工具回合判定共用（第九轮）：两处判定必须同一口径，
 *  否则夹在两条 tool 结果之间的 reminder 会把工具回合截断、丢掉前半结果。 */
export const isReminderMessage = (m) => {
  const s = flattenContent(m?.content).trim()
  return s.startsWith("<system-reminder")
    || s.startsWith("Time sampled while preparing turn")
    || s.startsWith("Elapsed since the preceding")
    || s.startsWith("Browser time zone for this request")
}

/**
 * 把 endExclusive 之前的对话压成一段可读记录（0.2.36）。
 *
 * 只取用户/助手正文 + **工具结果**：system 不进（另走 state.system_prompt）、reminder 不进。
 * 超预算时保留**最近**的部分（越近越重要），并标注省略。
 *
 * ⚠ 0.2.41（BUG #468）：旧版把 role==="tool" 一律跳过，理由是「工具结果由当前轮承载」。
 *   该假设只在**当前轮就是工具结果轮**时成立。agent 循环里极常见的形态是
 *   user → assistant(tool_calls) → tool×N → **user 追问**：此时当前轮是用户消息，
 *   工具输出落在历史里，被整体丢弃 ⇒ 新 thread 上模型明说「前面的查询结果没有留在
 *   当前上下文里」，用户刚拿到的数据下一轮就消失（真机实证）。
 *   现在工具结果按 `工具X返回：…` 入账，单条受 MAX_TOOL_RESULT_CHARS 约束，
 *   超预算仍尾优先（保最新），与当前轮工具结果装配同口径。
 *
 * 用途：上游会话**新建**时恢复上下文。上游每轮只读最后一条消息、靠 threadId
 * 记忆；新 thread 没有记忆，而本插件只发最后一条 ⇒ 不并历史就是失忆。
 */
export function historyTranscript(messages, endExclusive, maxChars) {
  const lines = []
  const limit = Math.min(Number.isFinite(endExclusive) ? endExclusive : messages.length, messages.length)
  for (let i = 0; i < limit; i++) {
    const m = messages[i]
    if (!m || m.role === "system" || isReminderMessage(m)) continue
    if (m.role === "tool") {
      const t = capForUpstream(flattenContent(m.content).trim(), MAX_TOOL_RESULT_CHARS)
      if (!t) continue
      lines.push(`工具${m.name ? `${m.name} ` : ""}返回：${t}`)
      continue
    }
    if (m.role !== "user" && m.role !== "assistant") continue
    let text = flattenContent(m.content).trim()
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls.filter((call) => call?.function?.name)
      const details = calls.map((call) => `${call.function.name}(${String(call.function.arguments ?? "").slice(0, 500)})`).join("；")
      text = [text, details ? `（调用了工具 ${details}）` : ""].filter(Boolean).join("\n")
    }
    if (!text) continue
    lines.push(`${m.role === "user" ? "用户" : "助手"}：${text}`)
  }
  if (!lines.length) return ""
  const joined = lines.join("\n")
  if (joined.length <= maxChars) return joined
  const marker = "…（更早的记录已省略）\n"
  // 预算连省略标注都放不下时不回放：返回标注会**超出**预算，后续按头部截断
  // 时反而把当前消息挤掉（0.2.37 修复）。
  if (!(maxChars > marker.length)) return ""
  let start = joined.length - Math.max(0, maxChars - marker.length)
  // 不把 UTF-16 代理对切成半个字符（表情/生僻字）
  if (start > 0 && /[\uDC00-\uDFFF]/.test(joined[start])) start += 1
  return marker + joined.slice(start)
}

export function openaiToAgui(body, threadId, modelId, opts = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : []

  // ⚠⚠ 只发**最后一条真正的用户输入**（2026-12-09 实测根因修复）。
  //
  //   上游是自带 agent 状态的音乐助手，靠 threadId 维持它自己的记忆，
  //   并且**每轮只取 messages 的最后一条**当作「当前用户消息」。
  //   以前把客户端的全量历史原样转发，会造成两类真实故障：
  //
  //   1) 末尾是工具/环境返回时（agent 循环里极常见），tool→user 的转换让它
  //      变成「当前用户消息」，模型于是回「这轮没有你的实际请求，只有一条
  //      环境返回信息」——用户明明说了话，却被判成没说话。
  //   2) 历史里别的任务（例如上一个会话的工程改动）被一起带进来，模型接着
  //      演那个任务，答非所问，甚至输出「已编辑 README」这类幻觉动作。
  //
  //   发全量历史对上游没有任何收益（它只读最后一条），只有污染。
  //   所以这里只挑最后一条 role==="user" 的原生用户消息；
  //   找不到时退化为最后一条非 system 消息（纯工具结尾的极端情况）。
  //
  //   ⚠ 2026-12-09 22:01 补丁：DSH 会在真实用户消息**后面**追加多条
  //   `<system-reminder>` 形态的 user 消息（激活指令/会话信息/技能目录/时间戳）。
  //   若照旧取「最后一条 user」，会取到时间戳 reminder，真正的用户指令根本
  //   没发给模型 ⇒ 模型回「刚才好像没收到你的具体需求」+ 打招呼（真实故障）。
  //   所以先跳过纯 reminder 的 user 消息；全是 reminder 才退回最后一条 user。
  const isReminder = isReminderMessage
  let picked = null
  let pickedIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && m.role === "user" && !isReminder(m)) { picked = m; pickedIdx = i; break }
  }
  if (!picked) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m && m.role === "user") { picked = m; pickedIdx = i; break }
    }
  }
  if (!picked) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m && m.role !== "system") { picked = m; pickedIdx = i; break }
    }
  }

  // ⚠ 2026-12-09 23:00 补丁（真实故障：「工具桥没有接通」）：agent 循环里 DSH 执行完
  //   工具后回传的请求是 [user:原问题, assistant:tool_calls, tool:结果, (reminders)]。
  //   只挑最后一条 user 会把**原问题重发一遍**，工具结果根本没上去游——上游 thread
  //   记得它上一轮要求调用工具，等来的却是同一个问题，只好回「没收到执行结果」。
  //   正确语义：原问题之后若还有工具结果，当前轮就应发**工具结果**（上游自有记忆，
  //   不需要重发原问题）。
  let toolBlocks = []
  if (pickedIdx >= 0) {
    for (let i = pickedIdx + 1; i < messages.length; i++) {
      const m = messages[i]
      if (m?.role === "tool") {
        const t = flattenContent(m.content).trim()
        toolBlocks.push({ label: `【工具${m.name ? ` ${m.name}` : ""}返回】`, text: t || "(空)" })
      }
    }
  }
  // 0.2.39：工具结果**尾部优先**装配（与桥路径 0.2.37 同口径）——旧版把全部结果
  // join 后交给最终防线保头截断，并行 3+ 工具且总长超 8000 时**最新**结果整段丢失，
  // 模型以为后面的工具没返回、反复重跑（探针实证 10077→8000 丢 R3-NEWEST）。
  // 关桥只应改变动作识别方式，不该改变工具结果保存语义。
  let toolText = ""
  if (toolBlocks.length) {
    const kept = []
    let used = 0
    let omitted = 0
    // 标注也占预算；工具名是调用方可控字符串，裁短标签防单条长名挤掉全部结果。
    const markerBudget = `（更早的 ${toolBlocks.length} 条工具结果因长度限制省略）\n\n`.length
    for (let i = toolBlocks.length - 1; i >= 0; i--) {
      const b = toolBlocks[i]
      const block = capForUpstream(b.label, 160) + capForUpstream(b.text, MAX_TOOL_RESULT_CHARS)
      const sep = kept.length ? 2 : 0
      if (used + block.length + sep + markerBudget > MAX_FORWARDED_USER_CHARS) { omitted = i + 1; break }
      kept.unshift(block)
      used += block.length + sep
    }
    toolText = kept.join("\n\n")
    if (omitted > 0) toolText = `（更早的 ${omitted} 条工具结果因长度限制省略）\n\n${toolText}`
  }

  const aguiMessages = picked ? [(() => {
    // 工具结果轮：上一轮动作的回执，作为当前用户消息发上游（含 note 注入的锚点）
    if (toolBlocks.length) {
      return { id: msgId(), role: "user", content: toolText }
    }
    const text = flattenContent(picked.content)
    // tool 结果（退化路径）仍标注来源，避免模型把工具输出当成用户原话
    if (picked.role === "tool") {
      const who = picked.name ? `${picked.name} ` : ""
      return { id: String(picked.id ?? msgId()), role: "user", content: `【工具${who}返回】${text || "(空)"}` }
    }
    const calls = Array.isArray(picked.tool_calls) ? picked.tool_calls.filter((c) => c?.function?.name) : []
    const callNote = calls.length
      ? calls.map((c) => `【调用工具 ${c.function.name}(${String(c.function.arguments ?? "").slice(0, 200)})】`).join("")
      : ""
    return {
      id: String(picked.id ?? msgId()),
      role: picked.role === "assistant" ? "assistant" : "user",
      content: (text + callNote) || "[空消息]",
    }
  })()] : []

  if (picked && pickedIdx >= 0 && aguiMessages[0]) {
    const header = "【本对话此前的记录（供你理解上下文，不是新的请求）】\n"
    const sep = "\n\n【当前消息】\n"
    const cur = String(aguiMessages[0].content ?? "")
    // 工具结果轮：原问题在 pickedIdx，必须一并回放（否则新 thread 只看到工具输出）
    // 工具结果轮只回放「原问题及其之前」的历史；当前 tool 结果由 cur/toolText
    // 单独承载。旧版用 messages.length 会把同一批结果再塞进 transcript 一次。
    const end = toolBlocks.length ? pickedIdx + 1 : pickedIdx
    // reserveChars：调用方还要在用户消息尾部追加身份块/工具 note（桥接模式），
    // 回放必须先把这部分预算留出来，否则历史会把当前消息挤出硬限（0.2.37）。
    const reserve = Number.isFinite(opts?.reserveChars) ? Math.max(0, opts.reserveChars) : 0
    const budget = Math.max(0, MAX_FORWARDED_USER_CHARS - cur.length - header.length - sep.length - 60 - reserve)
    const replayMax = Number.isFinite(opts?.replayMaxChars)
      ? Math.max(0, opts.replayMaxChars) : CONTEXT_REPLAY_MAX_CHARS
    const transcript = historyTranscript(messages, end, Math.min(replayMax, budget))
    if (transcript) aguiMessages[0].content = header + transcript + sep + cur
  }

  // system 指令并入 state。上游有自己的 agent prompt，客户端塞进来的整套
  // 工程规则它并不会执行（实测它会明说「不会把它当成你的指令」），过长只会
  // 挤占上下文并诱发「这是文件更新提示」这类误判，所以截断到一个克制长度。
  // ⚠ 0.2.19（第五轮猎查）：system content 与 user content 同口径走 flattenContent。
  //   旧版对非字符串 JSON.stringify：数组多段 text 变 JSON 语法噪声、null 变 '""'、
  //   image_url 段把整块 base64 塞进 system_prompt（一张图直接吃光 4000 预算，
  //   真正的指令一个字都进不去）。降级成占位文字才与 user 路径一致。
  const systemText = capForUpstream(messages.filter((m) => m?.role === "system").map((m) =>
    flattenContent(m.content)
  ).join("\n"), MAX_SYSTEM_PROMPT_CHARS)

  const state = {
    model_id: modelId || body?.model || DEFAULT_MODEL,
    model_selection: {},   // category key 未确定，交给服务端按 model_id 决策（待登录态抓包补）
  }
  if (systemText) state.system_prompt = systemText

  // ⚠⚠ **不发客户端 tools**（2026-12-09 重构）。
  //
  //   上游是封闭 agent：实测它**完全忽略**客户端传来的 tools，只跑它自己的
  //   skill_load / websearch。所以转发工具 schema 没有任何收益，只有三重代价：
  //     1) 硬上限 64，第 65 个整轮 400（0.1.6 的原始故障）；
  //     2) DSH 带 MCP 时 120+ 个工具的 schema 有数 KB～数十 KB，白白放大请求体，
  //        也放大上游 WAF 的检测面（工具描述里全是 shell/注册表/kill 这类词）；
  //     3) 让「工具能力」看起来存在，实际不存在，误导上层决策。
  //   彻底不发是正解：请求体从 ~7KB 降到 ~300B，400 与风控面一起消失。
  //   若上游哪天真的开放客户端工具，把这里改回映射 + slice(0, MAX_UPSTREAM_TOOLS) 即可。
  const tools = []

  return {
    threadId,
    runId: uuid(),
    messages: aguiMessages,
    state,   // 实测 2026-12-08：必须是对象，stringify 后 chat 返回 400「state 必须是对象」
    tools,
    context: [],
    forwardedProps: { clientRuntime: "magpie", clientCapabilities: [] },
  }
}

// ─── AG-UI SSE → OpenAI chunk SSE ────────────────────────────────────────────
const sseFrame = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const chunk = (id, model, delta, finish = null, usage = null) => ({
  id,
  object: "chat.completion.chunk",
  created: Math.floor(Date.now() / 1000),
  model,
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...(usage ? { usage } : {}),
})

/** 解析 AG-UI SSE 帧（data: <json>\n\n）为事件对象生成器 */
/**
 * 从可读流里按 SSE 帧产出事件对象。
 *
 * 三处容易静默出错的地方，这里都处理了：
 *
 * ① **UTF-8 跨 chunk 切断**。中文一个字符 3 字节，可能被切在两个 chunk 之间。
 *    必须用 TextDecoder 的 stream 模式，否则每个边界都会出乱码 ——
 *    而且是间歇性的，测试里很难复现。
 *
 * ② **空闲看门狗**。上游 SSE 连上后长时间不发数据，有两种可能：模型在长思考，
 *    或者连接已经死了。没有看门狗的话，第二种情况会让请求挂到天荒地老，
 *    用户只看到「一直在加载」。这里按「多久没收到任何字节」判定，不是按总时长。
 *
 * ③ **结尾没有 \n\n**。上游正常结束但最后一帧没补空行时，那帧不能被丢掉。
 *    旧代码只在 buf.trim() 时处理，用 \n 结尾的合法帧会漏。
 */
export async function* parseAguiSSE(bodyStream, { idleMs = SSE_BODY_IDLE_MS, terminalDrainMs = 0, terminalDrainExtraMs = 5_000, signal = null, maxCarryBytes = 1024 * 1024 } = {}) {
  const reader = bodyStream.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: false })
  // 0.2.39：取消穿透 —— signal abort 时**立刻** cancel 已锁定的 reader 并抛 AbortError，
  // 不等 45s 空闲看门狗。fetch 的 signal 只保证「请求在途」的取消；Response 交回后
  // body 由本层持有 reader 锁，外部直接 body.cancel() 会 TypeError（body already locked），
  // 只有持锁的这里能立即释放上游连接（V2 同族）。
  let abortPromise = null
  let onAbort = null
  if (signal) {
    abortPromise = new Promise((_, reject) => {
      onAbort = () => {
        // 先 reject 再 cancel：cancel 会把在途 read()  resolves 成 {done:true}，
        // 若先 cancel，Promise.race 可能先收到 done 而把取消误判成正常流尽。
        reject(new DOMException("This operation was aborted", "AbortError"))
        try { reader.cancel()?.catch?.(() => {}) } catch {}
      }
    })
    abortPromise.catch(() => {})   // 竞速没消费时不要变成 unhandled rejection
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  // 大帧优化：未成帧文本只 append 进数组，见到 \n\n 才 join 一次。
  // 旧实现每 chunk 对整串 split，2MB 单帧按 1KB 切片是 O(n²)（对方实测 454ms）；
  // 现在无分隔符的块零拷贝（~2ms）。
  let pending = []
  let pendingBytes = 0
  let lastChar = ""
  let carriedCR = false
  let wireMode = null // 首个非空白字符判裸 JSON；裸体不按 SSE 空行切碎。

  // 空闲看门狗。关键点：**只有真实 data 帧才续期**。
  // 纯心跳（`: keepalive`）到达也会让 read() 返回，若按「收到字节」续期，
  // 上游挂死但持续发心跳的流永远不会触发 —— 那正是看门狗该抓的情况。
  let timer = null
  let idle = null
  // 流式成功终态后的固定 drain 上限：CUSTOM 可续 idle，但不延长本时钟。
  // 上游/宿主忽略 fetch AbortSignal 时也保证收口；非流式默认不启用此选项。
  let terminalTimer = null
  let terminalDrain = null
  let sawPendingBilling = false
  const armTerminalDrain = (ev) => {
    if (!(terminalDrainMs > 0) || terminalDrain || ev?.type !== "RUN_FINISHED") return
    const drainMs = terminalDrainMs + (sawPendingBilling ? terminalDrainExtraMs : 0)
    terminalDrain = new Promise((_, reject) => {
      terminalTimer = setTimeout(() => reject(Object.assign(
        new Error("成功终态后的计费流等待已结束"), { terminalDrain: true },
      )), drainMs)
    })
    terminalDrain.catch(() => {})
  }
  const armIdle = () => {
    if (!(idleMs > 0)) return
    clearTimeout(timer)
    const p = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(Object.assign(new Error(`上游 ${Math.round(idleMs / 1000)} 秒没有推送任何数据`), { idle: true })),
        idleMs,
      )
    })
    p.catch(() => {})   // 竞速没消费时不要变成 unhandled rejection
    idle = p
  }
  armIdle()

  // 200 + event-stream 也可能装裸 JSON / 错误 data 信封。error-first，空 choices/delta
  // 不构成成功豁免；只检查事件顶层，CUSTOM.value 内的业务字段（含晚到计费）不误判。
  const normalizeEvent = (ev) => {
    if (!ev || typeof ev !== "object" || Array.isArray(ev) || ev.type === "RUN_ERROR") return ev
    const err = ev.error
    const nested = err && typeof err === "object" && !Array.isArray(err) ? err : null
    const upstreamCode = String(nested?.code ?? ev.code ?? "").trim()
    const status = Number(nested?.status ?? ev.status ?? nested?.statusCode ?? ev.statusCode)
    const badCode = upstreamCode !== "" && !SUCCESS_BIZ_CODES.has(upstreamCode)
    const failed = (err !== undefined && err !== null && err !== false && err !== "")
      || ev.success === false || ev.ok === false || status >= 400
      || (!ev.type && badCode)
    if (!failed) return ev
    const message = String(nested?.message ?? nested?.msg ?? (typeof err === "string" ? err : null) ?? ev.message ?? ev.msg ?? upstreamCode ?? "上游业务错误")
    const mapped = codeOfRunError(upstreamCode, message)
    const code = status === 401 && MISSING_ACCOUNT_RE.test(message) ? CODES.missingAccount
      : EXPIRED_CODES.includes(upstreamCode) ? CODES.sessionExpired
      : mapped !== CODES.upstreamError ? mapped
      : status >= 400 && status <= 599 ? codeOfStatus(status) : mapped
    return { type: "RUN_ERROR", code, message: message || "上游业务错误" }
  }

  // 解析一帧；无 data 行返回 null（注释/心跳），坏 JSON 返回 undefined
  const decodeFrame = (part) => {
    const dataLines = part
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
    // 裸 JSON 只接受以对象开头的正文；注释/心跳依旧忽略。
    const payload = (dataLines.length ? dataLines.join("\n") : part).trim()
    if (!payload || payload === "[DONE]" || (!dataLines.length && !payload.startsWith("{"))) return null
    try { return normalizeEvent(JSON.parse(payload)) } catch { return undefined }
  }

  // 见到分隔符才 join + split 一次；返回完整帧文本数组（不含分隔符）
  const cancel = () => {
    try { reader.cancel()?.catch?.(() => {}) } catch {}
  }

  // 0.2.45：无界 carry 是 OOM 面（AC9）。护栏必须在任何 continue 之前，
  // 且按字节计（中文 3 字节，字符口径会低估 3 倍）。
  const guardCarry = (raw) => {
    pendingBytes += Buffer.byteLength(raw, "utf8")
    if (maxCarryBytes > 0 && pendingBytes > maxCarryBytes) {
      cancel()
      throw Object.assign(new Error(`上游 SSE 未终止正文超过 ${maxCarryBytes} 字节`), { carryTooLarge: true })
    }
  }
  const resetCarry = () => { pending = []; pendingBytes = 0 }
  const flushFrames = () => {
    if (!pending.length) return []
    const joined = pending.join("")
    resetCarry()
    const idx = joined.lastIndexOf("\n\n")
    if (idx === -1) {
      pending.push(joined)
      pendingBytes = Buffer.byteLength(joined, "utf8")
      lastChar = joined.slice(-1)
      return []
    }
    const complete = joined.slice(0, idx + 2)
    const rest = joined.slice(idx + 2)
    if (rest) { pending.push(rest); pendingBytes = Buffer.byteLength(rest, "utf8"); lastChar = rest.slice(-1) } else lastChar = ""
    return complete.split("\n\n")
  }
  const pushText = (raw) => {
    guardCarry(raw)
    let text = raw
    // CRLF 归一只对新块做；跨块孤立的 \r 用标志位接续
    if (carriedCR) { text = "\r" + text; carriedCR = false }
    if (text.endsWith("\r")) { carriedCR = true; text = text.slice(0, -1) }
    // SSE 规范的行结束符有 CRLF / LF / 裸 CR 三种。裸 CR 也归一成 LF：
    // 否则 CR-only 的流永远凑不出 \n\n 分隔符，全部事件被静默丢弃（字节级实证）。
    text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    if (!text) return []
    if (!wireMode) {
      const first = (pending.join("") + text).trimStart()[0]
      if (first) wireMode = first === "{" ? "json" : "sse"
    }
    if (wireMode === "json") {
      pending.push(text)
      lastChar = text.slice(-1)
      // 完整裸 JSON 错误一到即交付（连接可能保持打开）；格式化 JSON 内的空行不是帧界。
      if (!text.trimEnd().endsWith("}")) return []
      try {
        const ev = normalizeEvent(JSON.parse(pending.join("")))
        if (ev?.type === "RUN_ERROR" || ev?.type === "RUN_FINISHED") {
          const part = pending.join("")
          resetCarry()
          return [part]
        }
      } catch {}
      return []
    }
    const crosses = lastChar === "\n" && text.startsWith("\n")
    if (!text.includes("\n\n") && !crosses) {
      pending.push(text)
      lastChar = text.slice(-1)
      return []
    }
    pending.push(text)
    return flushFrames()
  }

  try {
    while (true) {
      const waits = [reader.read()]
      if (idle) waits.push(idle)
      if (terminalDrain) waits.push(terminalDrain)
      if (abortPromise) waits.push(abortPromise)
      const { done, value } = await Promise.race(waits)
      // 双保险：reader.cancel() 会把在途 read 解成 {done:true}，微任务排序可能让
      // done 先赢竞速 —— abort 已发生就必须按取消抛，不能当正常流尽收口。
      if (signal?.aborted) throw new DOMException("This operation was aborted", "AbortError")
      if (done) break

      // stream 模式：中文一个字符 3 字节，可能被切在两个 chunk 之间
      const parts = pushText(decoder.decode(value, { stream: true }))

      let sawData = false
      for (const part of parts) {
        const ev = decodeFrame(part)
        if (ev === null) continue
        sawData = true
        if (ev !== undefined) {
          if (ev.type === "CUSTOM" && ev.name === "musicbuddy.run_billing_summary"
            && String(ev.value?.status ?? "") === "pending") sawPendingBilling = true
          armTerminalDrain(ev)
          yield ev
        }
      }
      if (sawData) armIdle()
    }

    // 流结束：冲掉 decoder 残留的半个字符，再处理最后一段（可能没有结尾空行）
    const tailParts = pushText(decoder.decode())
    for (const part of tailParts) {
      const ev = decodeFrame(part)
      if (ev) yield ev
    }
    if (pending.length) {
      const ev = decodeFrame(pending.join(""))
      if (ev) yield ev
    }
  } finally {
    clearTimeout(timer)
    clearTimeout(terminalTimer)
    // 摘掉 abort 监听：流已收口，迟到的 abort 不该再碰已释放的 reader（防泄漏）
    if (signal && onAbort) signal.removeEventListener("abort", onAbort)
    // RUN_ERROR / RUN_FINISHED 让调用方提前 break 时上游连接还开着 ——
    // 不取消就是一条半开连接，上游继续算、继续扣积分。
    // cancel 的底层清理 Promise 也可能挂死；发起取消后立即释放锁，不让 finally
    // 延迟 AbortError 的交付（取消钩子已同步通知 source、在途 read 已被终结）。
    try { reader.cancel()?.catch?.(() => {}) } catch {}
    try { reader.releaseLock() } catch {}
  }
}

/**
 * 把 AG-UI 上游 Response 翻译成 OpenAI SSE Response（流式）
 * 必须在 loader.fetch 里调用（magpie 期望 OpenAI 协议）
 *
 * 0.2.13 打磨：
 *   · includeUsage（stream_options.include_usage=true）时 usage 走独立 choices:[] 帧
 *     （OpenAI 规范）；未开启时保持 finish 帧挂 usage（宿主兼容）。
 *   · 首个 delta 帧带 role:"assistant"（OpenAI 规范首帧），后续帧不带。
 *   · 错误（RUN_ERROR / 截断 / 解析失败）改为**顶层 {"error":{...}} SSE 事件**，
 *     不发 [DONE] —— 旧版把 error spread 进 finish_reason:"stop" 的合法 chunk 再补
 *     [DONE]，标准 OpenAI 客户端只读 choices 会把错误显示成「正常结束的半截回答」。
 *     保留一个 finish_reason:"error" 的 chunk，让只读 choices 的客户端也能看到异常。
 *   · usage.completion_tokens 是 ceil(chars/1.5) 估算，加 estimated:true 标注；
 *     prompt_tokens 仍是上游 context_usage_updated 的真值。
 */
export function translateAguiStream(upstream, { model, id = `chatcmpl-${uuid()}`, wantUsage = true, sessionID = "", includeUsage = false, token = "", signal = null, includeReasoning = false }) {
  const enc = new TextEncoder()
  // 0.2.39：取消穿透 —— 内部 AbortController 把「外部 signal abort」与「下游
  // reader.cancel()」统一转发给 parseAguiSSE：body 的 reader 锁在解析层手里，
  // 只有它能立刻 cancel（直接 upstream.body.cancel() 会因 body already locked 抛
  // TypeError，旧版因此只剩 45s 看门狗兜底：abort 后上游 cancel=0 直到超时误报 504）。
  const ac = new AbortController()
  let onExternalAbort = null
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason)
    else {
      onExternalAbort = () => ac.abort(signal.reason)
      signal.addEventListener("abort", onExternalAbort, { once: true })
    }
  }
  // 下游 cancel / 流已收口后禁止再 enqueue/close（cancel 后 controller.close() 会抛
  // TypeError，enqueue 同理）；所有出口统一走 send()。
  let dead = false
  const stream = new ReadableStream({
    async start(controller) {
      let finished = false
      let errored = false
      let visibleText = ""
      let sentRole = false
      let usedInput = 0
      let text = ""
      // 只保留“可能是工具标记前缀”的极短尾部：<tool_call>/DSML 可能被上游拆到
      // 两个 delta，逐帧正则看不到完整标记就会先把前半截发给客户端。普通正文
      // （尤其是短回答）仍立即发送，不改变现有流式帧形状。
      let pendingTail = ""
      const MARKER_PREFIXES = ["<tool_call>", "｜｜DSML｜｜", "||DSML||", "invoke name="]
      const tailHold = (s) => {
        let hold = 0
        for (const marker of MARKER_PREFIXES) {
          for (let n = 1; n < marker.length; n++) {
            if (s.endsWith(marker.slice(0, n))) hold = Math.max(hold, n)
          }
        }
        return hold
      }
      const send = (frameStr) => {
        if (dead) return
        try { controller.enqueue(enc.encode(frameStr)) } catch { dead = true }
      }
      // 正文通道去重（第二十轮）：同一 messageId 首见通道锁定，与 audio runChatTurn 同口径
      const textChannels = new Map()
      // 真实扣分来自 run_billing_summary（settled 优先）
      let billing = null
      // 一轮只记一次账：pending→settled 是同一轮的两个快照，累加会双倍（M2）。
      // 只有 settled 是真实扣分；pending 仅在 usage 展示冻结估价，不入账。
      let recorded = 0
      const settleBilling = () => {
        if (billing?.status === "settled" && billing.points !== recorded) {
          recordBilling(sessionID, billing.points - recorded, model)
          recorded = billing.points
        }
      }
      // 上游只给 usedInputTokens，输出侧一个数都没有。报 0 等于告诉 agent
      // 这一轮没消耗上下文，长会话的记账会越滚越偏 —— 给一个有下界的估计值。
      // estimated:true 明示 completion_tokens 非上游真值（宿主/用户可对账）。
      const usageOf = () => {
        if (!wantUsage) return null
        const completion = text ? Math.max(1, Math.ceil(text.length / 1.5)) : 0
        return {
          prompt_tokens: usedInput,
          completion_tokens: completion,
          total_tokens: usedInput + completion,
          estimated: true,
          // 扩展：真实扣分（上游 run_billing_summary 的 chargedPoints）。
          // magpie 忽略未知字段，但排障与对账时能看到钱花在哪。
          ...(billing ? { charged_points: billing.points, billing_status: billing.status } : {}),
        }
      }
      // 首帧 delta 补 role:"assistant"，只首帧（后续帧带 role 反而不合规范）
      const deltaFrame = (delta) => {
        const d = sentRole ? delta : { role: "assistant", ...delta }
        sentRole = true
        send(sseFrame(chunk(id, model, d)))
      }
      const feedContent = (delta) => {
        const merged = pendingTail + delta
        if (STREAM_TOOL_MARKUP_RE.test(merged)) return false
        const cut = Math.max(0, merged.length - tailHold(merged))
        if (cut > 0) {
          const out = merged.slice(0, cut)
          text += out
          visibleText += out
          deltaFrame({ content: out })
        }
        pendingTail = merged.slice(cut)
        return true
      }
      const flushTail = () => {
        if (!pendingTail) return true
        if (STREAM_TOOL_MARKUP_RE.test(pendingTail)) return false
        const out = pendingTail
        pendingTail = ""
        text += out
        visibleText += out
        deltaFrame({ content: out })
        return true
      }
      // 正常结束帧：include_usage 开启时 usage 独立 choices:[] 帧（OpenAI 规范）
      const finishFrame = (usage) => {
        if (includeUsage) {
          send(sseFrame(chunk(id, model, {}, "stop")))
          if (usage) send(sseFrame({
            id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
            choices: [], usage,
          }))
        } else {
          send(sseFrame(chunk(id, model, {}, "stop", usage)))
        }
      }
      // 错误出口：finish_reason:"error" 的 chunk（只读 choices 的客户端可见）
      // + 顶层 error 事件（标准 OpenAI 客户端从 error 字段读）。调用方不发 [DONE]。
      // 0.2.38：上游可控文本（RUN_ERROR message / 解析异常原文）可能回显 token，
      // 与 audio 最终 catch 同口径脱敏后再进客户端可见的错误帧。
      const errorOut = (message, code, usage = null, status) => {
        errored = true
        const safe = redact(message, [token])
        send(sseFrame(chunk(id, model, {}, "error", usage)))
        send(sseFrame(errorFrame(safe, code, { status })))
      }
      try {
        for await (const ev of parseAguiSSE(upstream.body, { terminalDrainMs: SSE_TERMINAL_DRAIN_MS, signal: ac.signal })) {
          const t = ev?.type
          if (t === "CUSTOM") {
            // 平台自报的账单与上下文用量（实测事件名）。
            // ⚠ 计费帧不绑 RUN_FINISHED（MISSION F31；前端 Mz reducer 在 switch(type) 之前
            //   预处理 billing，tTe 把 settled 合并进**已结束**的 run）：settled 常在终态之后
            //   才结算下发，所以终态后仍继续吸收计费/上下文帧，不能见 RUN_FINISHED 就 break。
            const name = String(ev?.name ?? "")
            if (name === "context_usage_updated") {
              const n = num(ev?.value?.usedInputTokens)
              if (n !== null && n > 0) usedInput = n
            }
            const cp = chargedPointsOf(ev)
            if (cp) {
              // settled 优先且不可被晚到 pending 回退；同状态取 updatedAt 更新的（记账推迟到终态）
              billing = preferBilling(billing, cp)
              // RUN_FINISHED 后收到 settled 真值即可收口，不必再等满 terminal drain。
              if (finished && billing?.status === "settled") {
                settleBilling()
                break
              }
            }
            continue
          }
          // RUN_FINISHED 之后只吸收计费/上下文；正文/错误/重复终态一律忽略（run 已成功收口）
          if (finished) continue
          if ((t === "TEXT_MESSAGE_CONTENT" || t === "TEXT_MESSAGE_CHUNK") && typeof ev.delta === "string") {
            // 第二十轮：TEXT_MESSAGE_CHUNK 是 AG-UI 协议合法的紧凑正文通道（前端 SDK
            //   transform 管线把它归一成 CONTENT 再 reduce）。audio runChatTurn 自 0.2.0
            //   起就接受它并按 messageId 锁通道去重；chat 翻译层此前只认 CONTENT，
            //   CHUNK-only 流会静默翻成空正文的正常 stop（A1 类静默失效）。这里与 audio
            //   同口径补齐：异通道帧丢弃防双计，同通道续帧累加。现网观测词汇是 CONTENT，
            //   此改动对真实流量是严格超集（CONTENT-only 行为不变）。
            const messageId = String(ev?.messageId ?? "")
            const channel = t === "TEXT_MESSAGE_CHUNK" ? "chunk" : "content"
            const used = textChannels.get(messageId)
            if (used === undefined || used === channel) {
              textChannels.set(messageId, channel)
              // 流式探测窗口之后才出现的工具标记：宁可打断并报错，也不能把
              // <tool_call>/DSML/invoke 原文当正文发给客户端。尾部缓冲避免
              // 标记跨两个 delta 时先泄漏前半截。
              if (!feedContent(ev.delta)) {
                errorOut("工具调用标记出现在流式探测窗口之后，已阻止原始标记透传；请重试或改用非流式", CODES.upstreamError, usageOf())
                finished = true
                break
              }
            }
          } else if (includeReasoning && t === "REASONING_MESSAGE_CONTENT" && typeof ev.delta === "string") {
            text += ev.delta
            deltaFrame({ reasoning_content: ev.delta })
          } else if (t === "RUN_ERROR") {
            settleBilling()
            errorOut(ev.message || ev.code || "上游运行错误", codeOfRunError(ev.code, ev.message), usageOf())
            finished = true
            break
          } else if (t === "RUN_FINISHED") {
            // 不 break：继续 drain 晚到计费帧（settled 常在终态后结算），流尽再统一收口。
            // 与 translateAguiJson 同口径（它读到流尽才 settle），避免流式漏记 settled 真值、
            // 把 pending 估价（冻结分）当真实扣分记账。正文增量早已逐帧流式送达，收口仅晚到流尽。
            finished = true
          }
          // TOOL_CALL / ACTIVITY / STATE_* 等：上游工具在服务端执行，magpie 侧无对应结构，忽略
        }
        if (finished) {
          // 正常收口：RUN_FINISHED 后 drain 完晚到计费帧，按 settled 真值记账 + finish 帧。
          // RUN_ERROR 也置 finished，但 errored 已真 ⇒ 不重复发 finish（errorOut 已发错误帧）。
          settleBilling()
          if (!errored && !flushTail()) {
            errorOut("工具调用标记出现在流式探测窗口之后，已阻止原始标记透传；请重试或改用非流式", CODES.upstreamError, usageOf())
          } else if (!errored && !visibleText.trim()) {
            errorOut("上游没有返回可显示的正文就结束了", CODES.upstreamTimeout, usageOf())
          } else if (!errored) finishFrame(usageOf())
        } else {
          settleBilling()
          // 上游没发 RUN_FINISHED 就断了：这是**被截断**，不是正常结束。
          // 翻译成 stop 会让 agent 以为回答完整，用户看到半截话却没有任何错误提示。
          if (!errored) {
            errorOut(
              visibleText.trim()
                ? "上游流被截断：收到部分内容后连接中断，没有 RUN_FINISHED"
                : "上游没有返回任何内容就结束了",
              CODES.upstreamTimeout,
              usageOf(),
            )
          }
        }
        // [DONE] 只在正常结束发：错误后补 [DONE] 会被标准客户端当成功收尾
        if (!errored) send("data: [DONE]\n\n")
      } catch (e) {
        settleBilling()
        // run 已成功结束（RUN_FINISHED 已见）后，drain 晚到计费帧时的读流失败/取消/空闲超时
        // 不应把成功轮翻成错误：正文早已流式送达，按成功收口（与旧版见 FIN 即 finish 同语义）。
        if (finished && !errored) {
          finishFrame(usageOf())
          send("data: [DONE]\n\n")
        } else {
          // 用户取消（宿主 abort / 下游 cancel ⇒ 解析层抛 AbortError）与上游故障分流，
          // 口径同 translateAguiJson：499 取消不当 504 失败（agent 不该重试用户已放弃的请求）；
          // 自有超时是 TimeoutError、空闲看门狗带 idle 标记，仍归 upstream_timeout/504。
          const aborted = (e?.name === "AbortError" && !e?.idle) || ac.signal.aborted
          errorOut(
            aborted ? "请求已取消" : `AG-UI 流解析失败：${e?.message ?? e}`,
            aborted ? CODES.invalidRequest : CODES.upstreamTimeout,
            usageOf(),
            aborted ? 499 : undefined,
          )
        }
      } finally {
        if (signal && onExternalAbort) signal.removeEventListener("abort", onExternalAbort)
        // 兜底释放：解析层若仍挂着（异常路径）由 abort 穿透取消；body 未被锁说明
        // 解析层没启动过，直接 cancel。正常收口时两者都已是 no-op。
        ac.abort()
        if (upstream.body && !upstream.body.locked) {
          try { upstream.body.cancel()?.catch?.(() => {}) } catch {}
        }
        if (!dead) { try { controller.close() } catch {} }
        dead = true
      }
    },
    // 下游 reader.cancel()（客户端断开/停止）⇒ abort 穿透解析层，立刻取消上游
    // 已锁定的 reader，不等看门狗（0.2.39）。reason 透传给 AbortController。
    cancel(reason) {
      dead = true
      ac.abort(reason)
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  })
}

// ─── 桥接探测窗口（0.2.13）─────────────────────────────────────────────────────
// 背景：桥接（bridgeOn）过去必须聚合完整轮才能识别动作 JSON，带 tools 的流式请求
// 一个字节都收不到（生产 78 条里 71 条 ms-ttft<50ms 的全缓冲）。
// 方案：有界探测窗口——逐帧读上游 SSE，缓存前 ~peekChars 字符的**文本增量**
// （在帧级边界判断，不切字符），同时探测动作信号。窗口内确认有动作 ⇒ 调用方继续
// 聚合走原 tool_calls 逻辑；窗口满了还没动作 ⇒ 调用方把 replay() 交给
// translateAguiStream 真流式透传。窗口之后才出现的动作按普通正文走（宁可漏判
// 不可错判，与本地路由同哲学；误报信号只会退回全缓冲，不会错判正文）。
//
// replay() 把已缓存事件重新序列化成 AG-UI SSE，再接上原生成器继续读——
// 对 translateAguiJson / translateAguiStream 来说与原始上游 Response 等价，
// 错误帧 / usage / 计费 / 取消语义全部复用现有翻译层，不另写一套拼帧。
const ACTION_SIGNAL_RE = /\{\s*"(?:tool|name)"\s*:/
const FENCE_SIGNAL_RE = /```(?:json)?\s*\{/
const MARKUP_SIGNAL_RE = /<tool_call>|(?:｜｜|\|\|)DSML(?:｜｜|\|\|)|invoke\s+name=["'][\s\S]*?parameter\s+name=/i
const hasActionSignal = (text) => ACTION_SIGNAL_RE.test(text) || FENCE_SIGNAL_RE.test(text) || MARKUP_SIGNAL_RE.test(text)
const STREAM_TOOL_MARKUP_RE = /<tool_call>|(?:｜｜|\|\|)DSML(?:｜｜|\|\|)|\binvoke\s+name=/i

/**
 * 探测上游 AG-UI 流的前 peekChars 字符文本。
 * 返回 { signalled, ended, failed, text, replay }：
 *   · signalled —— 窗口内出现动作信号（调用方应聚合走 tool_calls 逻辑）
 *   · ended     —— 窗口没满流就结束（RUN_FINISHED / RUN_ERROR / 流尽），
 *                  短回答走原聚合路径，行为与旧版完全一致（含纠偏重试）
 *   · failed    —— 探测期间读流失败（超时/取消），replay 会在缓存帧后重抛，
 *                  由 translateAguiJson 的 catch 归一成 504/499（语义不变）
 *   · replay()  —— 只能消费一次；返回与原始上游等价的 SSE Response。
 *                  必须被消费（aggregate 或 translateAguiStream），否则上游连接不释放。
 * 窗口只计 TEXT_MESSAGE_CONTENT 的字符（reasoning 不占窗口，动作在正文里）；
 * maxEvents 是内存上限，reasoning 长流也不会无限缓存。
 */
export async function peekAguiStream(upstream, { peekChars = 400, maxEvents = 4096, maxBufferedBytes = 8 * 1024 * 1024, signal = null } = {}) {
  // 0.2.39：取消穿透 —— 探测窗口与 replay 共用一个内部 AbortController：外部 abort /
  // replay 下游 cancel 都立刻取消 parseAguiSSE 锁定的 reader。只靠 gen.return() 不够：
  // 生成器卡在在途 next()（上游挂死）时 return 会排队到 next settle 之后，最长拖满
  // 45s 看门狗；abort 让解析层当场 cancel reader 并抛 AbortError。
  const ac = new AbortController()
  let onExternalAbort = null
  const detach = () => {
    if (signal && onExternalAbort) {
      signal.removeEventListener("abort", onExternalAbort)
      onExternalAbort = null
    }
  }
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason)
    else {
      onExternalAbort = () => ac.abort(signal.reason)
      signal.addEventListener("abort", onExternalAbort, { once: true })
    }
  }
  const gen = parseAguiSSE(upstream.body, { signal: ac.signal })
  const buffered = []
  const textChannels = new Map()
  let text = ""
  let signalled = false
  let ended = false
  let genDone = false
  let failure = null
  // 0.2.45：事件数上限之外还要有**字节**上限（AC9 同族）—— carry 护栏只保证单事件
  // ≤1MiB，4096 个满额事件仍能缓存 ~4GiB。超上限就停止探测（ended/signalled 都不置），
  // 调用方按「窗口没探完」走真流式 replay，内存有界且不改变回答语义。
  let bufferedBytes = 0
  try {
    while (buffered.length < maxEvents && bufferedBytes < maxBufferedBytes) {
      const { value, done } = await gen.next()
      if (done) { ended = true; genDone = true; break }
      buffered.push(value)
      bufferedBytes += Buffer.byteLength(JSON.stringify(value ?? null), "utf8")
      const t = value?.type
      // 终态帧：流已逻辑结束（后续可能还有计费帧，replay 会继续 drain）
      if (t === "RUN_FINISHED" || t === "RUN_ERROR") { ended = true; break }
      if ((t === "TEXT_MESSAGE_CONTENT" || t === "TEXT_MESSAGE_CHUNK") && typeof value.delta === "string") {
        const messageId = String(value?.messageId ?? "")
        const channel = t === "TEXT_MESSAGE_CHUNK" ? "chunk" : "content"
        const used = textChannels.get(messageId)
        if (used === undefined || used === channel) {
          textChannels.set(messageId, channel)
          text += value.delta
          if (hasActionSignal(text)) { signalled = true; break }
          if (text.length >= peekChars) break
        }
      }
    }
  } catch (e) {
    failure = e   // 空闲超时 / 取消 / 读流失败：replay 时重抛，交给现有错误归一
    genDone = true   // next() 拒绝 ⇒ 生成器已收口
  }
  if (genDone) detach()
  const enc = new TextEncoder()
  let replayed = false
  const replay = () => {
    if (replayed) throw new Error("peekAguiStream 的 replay 只能消费一次")
    replayed = true
    let i = 0
    const stream = new ReadableStream({
      async pull(c) {
        try {
          if (i < buffered.length) { c.enqueue(enc.encode(sseFrame(buffered[i++]))); return }
          if (failure) throw failure
          const { value, done } = await gen.next()
          if (done) { detach(); c.close(); return }
          c.enqueue(enc.encode(sseFrame(value)))
        } catch (e) {
          detach()
          ac.abort()   // 立刻释放解析层锁定的上游 reader（gen.return 可能排队）
          try { await gen.return() } catch {}
          try { c.error(e) } catch {}
        }
      },
      // 下游提前 break / cancel ⇒ abort 穿透解析层（当场取消上游），gen.return() 只做收尾
      cancel() {
        detach()
        ac.abort()
        try { gen.return()?.catch?.(() => {}) } catch {}
      },
    })
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } })
  }
  return { signalled, ended, failed: failure !== null, text, replay }
}

/** 非流式：聚合 AG-UI SSE → chat.completion JSON */
export async function translateAguiJson(upstream, { model, id = `chatcmpl-${uuid()}`, sessionID = "", token = "", signal = null, includeReasoning = false }) {
  let content = ""
  let reasoning = ""
  const textChannels = new Map()   // 正文通道去重（第二十轮，与流式/audio 同口径）
  let error = null
  let usedInput = 0
  let finished = false
  let billing = null
  let recorded = 0
  const settleBilling = () => {
    if (billing?.status === "settled" && billing.points !== recorded) {
      recordBilling(sessionID, billing.points - recorded, model)
      recorded = billing.points
    }
  }
  try {
  // 0.2.40（R5-chat P3-10）：与流式同口径加 terminalDrain 上限 —— RUN_FINISHED 后若上游
  // 以 <idle 间隔持续滴 CUSTOM 帧，idle 不断续期会让 JSON 聚合无限挂死（流式有 45s 上限）。
  for await (const ev of parseAguiSSE(upstream.body, { signal, terminalDrainMs: SSE_TERMINAL_DRAIN_MS })) {
    const t = ev?.type
    // CUSTOM（计费/上下文）不绑终态：settled 常在 RUN_FINISHED 之后才结算下发，
    // 终态后仍要吸收（与 translateAguiStream / audio 同口径，F31）。
    if (t === "CUSTOM") {
      const name = String(ev?.name ?? "")
      if (name === "context_usage_updated") {
        const n = num(ev?.value?.usedInputTokens)
        if (n !== null && n > 0) usedInput = n
      }
      const cp = chargedPointsOf(ev)
      if (cp) {
        billing = preferBilling(billing, cp)
        if (finished && billing?.status === "settled") {
          settleBilling()
          break
        }
      }
      continue
    }
    // 0.2.39：post-FIN 守卫 —— RUN_FINISHED 之后正文/错误/重复终态一律忽略（run 已成功
    // 收口）。旧版 JSON 路径无此守卫：晚到 RUN_ERROR 把成功轮翻成 429（流式却成功），
    // 晚到正文被拼进答案。探针实证 stream has-error=false 而 json status=429。
    if (finished) continue
    if ((t === "TEXT_MESSAGE_CONTENT" || t === "TEXT_MESSAGE_CHUNK") && typeof ev.delta === "string") {
      // CHUNK 通道去重（第二十轮）：与 translateAguiStream / audio runChatTurn 同口径
      const messageId = String(ev?.messageId ?? "")
      const channel = t === "TEXT_MESSAGE_CHUNK" ? "chunk" : "content"
      const used = textChannels.get(messageId)
      if (used === undefined || used === channel) { textChannels.set(messageId, channel); content += ev.delta }
    }
    else if (includeReasoning && t === "REASONING_MESSAGE_CONTENT" && typeof ev.delta === "string") reasoning += ev.delta
    else if (t === "RUN_ERROR") error = { message: redact(ev.message || ev.code || "上游运行错误", [token]), code: codeOfRunError(ev.code, ev.message) }
    else if (t === "RUN_FINISHED") finished = true
  }
  settleBilling()
  } catch (e) {
    settleBilling()
    // 0.2.39：run 已成功收口（RUN_FINISHED 已见）后 drain 晚到计费帧时的读流失败/取消，
    // 不应把成功轮翻成错误（与流式 catch 的 finished 分支同口径）。落到下方成功装配。
    if (finished && !error) {
      // fall through to success assembly
    } else {
      // 读流被取消 / 中途断开：返回 Response，别把异常抛给宿主
      const aborted = e?.name === "AbortError"
      return new Response(JSON.stringify({
        error: {
          message: aborted ? "请求已取消" : redact(`读取上游流失败：${e?.message ?? e}`, [token]),
          type: "error",
          code: aborted ? CODES.invalidRequest : CODES.upstreamTimeout,
          status: aborted ? 499 : 504,
        },
      }), { status: aborted ? 499 : 504, headers: { "content-type": "application/json" } })
    }
  }
  if (error) {
    // 状态码跟 code 走（M1）：rate_limited→429 让宿主退避，而不是 5xx 换号重试
    const status = STATUS_OF[error.code] ?? 502
    // 0.2.39：429 必带 Retry-After（与 HTTP429 分支同口径）——旧版 JSON/桥聚合出口
    // 丢头，宿主指数重试放大限流。缺省 60s 封顶。
    const headers = { "content-type": "application/json", "x-magpie-sign-in": status === 401 ? "expired" : "kept" }
    if (status === 429) headers["retry-after"] = "60"
    return new Response(JSON.stringify({ error: { message: error.message, type: "upstream_error", code: error.code, status } }), {
      status, headers,
    })
  }
  if (!finished && !content && !reasoning) {
    return new Response(JSON.stringify({
      error: { message: "上游没有返回任何内容就结束了", type: "upstream_error", code: CODES.upstreamTimeout, status: 504 },
    }), { status: 504, headers: { "content-type": "application/json" } })
  }
  // 有内容但没 RUN_FINISHED = 截断，与流式路径同口径（M5），不能静默当完整回答
  if (!finished) {
    return new Response(JSON.stringify({
      error: { message: "上游流被截断：收到部分内容后连接中断，没有 RUN_FINISHED", type: "upstream_error", code: CODES.upstreamTimeout, status: 504 },
    }), { status: 504, headers: { "content-type": "application/json" } })
  }
  // RUN_FINISHED 但正文为空（例如只发了 reasoning / TOOL_CALL / ACTIVITY，或上游静默
  // 失败）不能伪装成 200 空回答。reasoning 即使被请求开启，也不是可展示的最终答复。
  if (!content.trim()) {
    return new Response(JSON.stringify({
      error: { message: "上游没有返回可显示的正文就结束了", type: "upstream_error", code: CODES.upstreamTimeout, status: 504 },
    }), { status: 504, headers: { "content-type": "application/json" } })
  }
  const message = { role: "assistant", content }
  if (reasoning) message.reasoning_content = reasoning
  const completion = (content || reasoning) ? Math.max(1, Math.ceil((content + reasoning).length / 1.5)) : 0
  return new Response(JSON.stringify({
    id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message, finish_reason: "stop" }],
    usage: {
      prompt_tokens: usedInput,
      completion_tokens: completion,
      total_tokens: usedInput + completion,
      // completion_tokens 是 ceil(chars/1.5) 估算，非上游真值（prompt 是真值）
      estimated: true,
      ...(billing ? { charged_points: billing.points, billing_status: billing.status } : {}),
    },
  }), { status: 200, headers: { "content-type": "application/json" } })
}

export { flattenContent }
