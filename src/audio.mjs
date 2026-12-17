// 作歌通道：/v1/audio/speech → AG-UI 报价/确认/任务轮询 → mp3 流
//
// 协议依据：baijiu666/magpie-musicbuddy 0.3.8 的 docs/reverse 抓包（2026-12-09 移植）。
// 上游**没有**独立的语音 endpoint：作歌复用 AG-UI chat + generation-status 轮询。
// 链路：建会话 → 报价轮（可能追问）→ 确认卡 tool 回执 → 取 task_id → 轮询 → 下载 mp3。
// ⚠ 确认提交即冻结扣费（~300 积分/首），不可撤销；values 必须裁到 fields[].key，多键整单被拒。
import { randomUUID } from "node:crypto"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  API_BASE, P_CHAT, P_GENERATION_STATUS, P_AUDIO_CONTENT, isAudioModel,
} from "./constants.mjs"
import { mbHeaders, parseMb } from "./credential.mjs"
import { createSession, parseAguiSSE } from "./agui.mjs"
import { CODES, errorResponse, codeOfRunError, STATUS_OF, redact } from "./errors.mjs"
import { looksLikeWaf, noteWafHit, wafCooldownRemaining, wafMessage } from "./waf.mjs"
import { readTextBounded } from "./body.mjs"

const GENERATE_TOOL = "generate_song"
const GENERATE_RENDER = "render.generate_song"
// 错误词表内的合法 code 集合（第八轮）：catch 里只放行词表字符串，防 DOMException 数字 code /
// 网络层 UND_ERR_* 混进错误信封。
const KNOWN_CODES = new Set(Object.values(CODES))
// 有界预览只负责错误/WAF 分类，不能替正常音频/JSON正文定义最大体积；
// 完整解析仍由有界 reader 处理，预览截断不等于响应截断。
const PREVIEW_BYTES = 256 * 1024
const COMPLETE_SONG_STATES = new Set(["COMPLETED", "DONE", "PARTIAL_SUCCESS", "SUCCEEDED", "SUCCESS"])
const FAILED_SONG_STATES = new Set(["AUDITING_FAIL", "CANCELED", "CANCELLED", "ERROR", "FAIL", "FAILED"])
// 第九轮：任务级完成集与歌曲级同源。前端逆向（evidence/main.pretty.txt L5376-5378 的
// Cfe 枚举 + L8025 dD(n.taskStatus)）对**任务态**用的就是这同一个五态集合：
// PARTIAL_SUCCESS / SUCCEEDED 也是任务完成。旧版任务集只收 SUCCESS/COMPLETED/DONE，
// 任务态 PARTIAL_SUCCESS 且全部歌曲已成功时会一直 pending 到 10min deadline 误报 504。
// 部分失败语义不受影响：generationOutcome 先判失败歌曲（FAILED_SONG_STATES 优先）。
const COMPLETE_TASK_STATES = COMPLETE_SONG_STATES
const PLACEHOLDER_MARK = "_PLACEHOLDER_"
export const DEFAULT_POLL_INTERVAL_MS = 5000
// 对方实现无限轮询；我们加总时长上限，防挂死任务把连接占到天荒地老
export const DEFAULT_MAX_WAIT_MS = 10 * 60_000
const DEFAULT_AUDIO_MIME = "audio/mpeg"
const AUDIO_HEAD_PROBE_BYTES = 12
const SONG_TASK_KEY = "__mbSongTasks"
const SONG_TASK_FILE = process.env.MB_TASK_STATE || join(tmpdir(), "magpie-musicbuddy-tasks.json")

function loadSongTasks() {
  try {
    const raw = JSON.parse(readFileSync(SONG_TASK_FILE, "utf8"))
    return new Map(Object.entries(raw && typeof raw === "object" ? raw : {}))
  } catch {
    return new Map()
  }
}

const songTasks = (globalThis[SONG_TASK_KEY] ??= loadSongTasks())

function saveSongTasks() {
  try {
    const tmp = `${SONG_TASK_FILE}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(songTasks), null, 2))
    renameSync(tmp, SONG_TASK_FILE)
  } catch { /* 任务缓存落盘失败不影响生成/下载 */ }
}

export function rememberSongTask(accountId, taskId, meta = {}) {
  const acc = String(accountId || "")
  const id = String(taskId || "").trim()
  if (!acc || !id) return
  songTasks.set(acc, { taskId: id, at: Date.now(), ...meta })
  if (songTasks.size > 100) {
    const oldest = [...songTasks.entries()].sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0))[0]?.[0]
    if (oldest) songTasks.delete(oldest)
  }
  saveSongTasks()
}

export function lastSongTask(accountId) {
  return songTasks.get(String(accountId || "")) ?? null
}

/** 查询已记录 task 的当前状态（不报价、不提交、不扣费）。 */
export async function songTaskStatus({ token, accountId = "", taskId, fetchImpl = fetch, signal } = {}) {
  if (!token || !accountId || !taskId) throw Object.assign(new Error("缺少账号或 task_id"), { status: 400, code: CODES.invalidRequest })
  const threadId = await createSession(token, {}, accountId, fetchImpl, signal)
  const res = await fetchImpl(`${API_BASE}${P_GENERATION_STATUS}`, {
    method: "POST",
    headers: mbHeaders(token, accountId),
    body: JSON.stringify({ task_id: taskId, threadId, state: { model_id: "tme-standard" } }),
    signal: withTimeout(signal, 15_000),
  })
  const peek = await readTextBounded(res.clone(), { idleMs: 10_000, maxBytes: PREVIEW_BYTES })
  if (looksLikeWaf(peek)) {
    const ms = wafCooldownRemaining() || noteWafHit()
    throw Object.assign(new Error(wafMessage(ms)), { status: 429, retryAfter: Math.max(1, Math.ceil(ms / 1000)) })
  }
  const { doc, ok, expired, missingAccount, code } = await parseMb(res)
  if (expired) throw Object.assign(new Error(`登录失效（code ${code}）`), { signIn: "expired" })
  if (missingAccount) throw Object.assign(new Error("账号 ID 不被上游接受"), { status: 400, code: CODES.missingAccount })
  if (!ok) throw Object.assign(new Error(`查询任务失败（code ${code}）`), { status: 502 })
  const task = doc?.generation_task ?? doc?.data?.generation_task
  if (!task || typeof task !== "object" || Array.isArray(task)) {
    throw Object.assign(new Error("generation-status 没返回任务对象"), { status: 502 })
  }
  return { task, outcome: generationOutcome(task) }
}
// 追问必须中性：用户要带人声的歌，注入「纯音乐/${style}」会带偏付费需求（M7）
const CONFIRM_FOLLOW_UPS = [
  "按我上面的描述继续，先把方案和费用确认卡给我看",
  "请直接调用 generate_song，把方案和费用确认卡给我",
]

const textOf = (v) => (typeof v === "string" ? v.trim() : "")
const statusOf = (v) => textOf(v).toUpperCase()
const uuid8 = () => randomUUID().slice(0, 8)

// 确认提交后的失败一律不可重试：确认动作已经可能冻结扣费，宿主把 5xx 当成
// 上游故障重试整条 /v1/audio/speech 会重新报价、重新提交，造成同一首歌双扣。
// 409 让宿主/agent 停下来，改为到官网任务列表核对；轮询仍可人工重开。
const afterSubmitError = (message) =>
  Object.assign(new Error(message), { status: 409, code: CODES.upstreamError })

/** 前 12 字节判 MIME（ID3/MPEG/RIFF/OggS/fLaC），不整块读入 */
export function audioMime(bytes) {
  if (!bytes || bytes.length < 4) return ""
  const [a, b, c, d] = bytes
  if (a === 0x49 && b === 0x44 && c === 0x33) return "audio/mpeg"
  if (a === 0xff && (b & 0xe0) === 0xe0) return "audio/mpeg"
  if (a === 0x52 && b === 0x49 && c === 0x46 && d === 0x46) return "audio/wav"
  if (a === 0x4f && b === 0x67 && c === 0x67 && d === 0x53) return "audio/ogg"
  if (a === 0x66 && b === 0x4c && c === 0x61 && d === 0x43) return "audio/flac"
  return ""
}

/** 深度≤4 递归找 task_id/taskId（CUSTOM 事件嵌套深） */
export function findTaskId(value) {
  const queue = [{ node: value, depth: 0 }]
  while (queue.length) {
    const { node, depth } = queue.shift()
    if (!node || typeof node !== "object") continue
    const direct = textOf(node.task_id) || textOf(node.taskId)
    if (direct) return direct
    if (depth >= 4) continue
    for (const child of Object.values(node)) {
      if (child && typeof child === "object") queue.push({ node: child, depth: depth + 1 })
    }
  }
  return ""
}

/** 确认卡 values 裁到 fields[].key —— 多带键整单被拒（confirmation_submission_rejected） */
export function submittableValues(pending) {
  const values = pending?.values && typeof pending.values === "object" ? pending.values : {}
  const keys = (Array.isArray(pending?.fields) ? pending.fields : []).map((f) => textOf(f?.key)).filter(Boolean)
  if (!keys.length) return values
  const subset = {}
  for (const key of keys) if (key in values) subset[key] = values[key]
  return subset
}

export function confirmationFromRender(value, fallbackToolCallId) {
  const props = value && typeof value === "object" ? value.props : undefined
  const pending = props && typeof props === "object" ? props.pending_confirmation : undefined
  // 数组也是 typeof "object"，但不是合法确认卡（第十八轮）：与 generationOutcome 剔除
  // 数组歌曲同口径。放行数组会合成一张空 values 的确认卡并提交扣费，必须拒。
  if (!pending || typeof pending !== "object" || Array.isArray(pending)) return null
  const action = textOf(pending.action)
  if (action && action !== GENERATE_TOOL) return null
  const renderId = textOf(value?.render_id) || textOf(props?.render_id) || textOf(fallbackToolCallId)
  if (!renderId) return null
  return { renderId, values: submittableValues(pending) }
}

const isPlaceholderSong = (song) =>
  song.is_deleted === true && statusOf(song.song_status) === "GENERATING" && textOf(song.song_id).includes(PLACEHOLDER_MARK)

/** 任务终态判定：失败态 / 全部完成且有可下载曲 / 仍在生成 */
export function generationOutcome(task) {
  const taskStatus = statusOf(task?.task_status)
  const songs = (Array.isArray(task?.songs) ? task.songs : [])
    .filter((s) => s && typeof s === "object" && !Array.isArray(s))
    .filter((s) => !isPlaceholderSong(s))
  const failed = FAILED_SONG_STATES.has(taskStatus)
    || songs.some((s) => s.is_deleted !== true && FAILED_SONG_STATES.has(statusOf(s.song_status)))
  if (failed) {
    const reason = textOf(task?.fail_reason)
    return { kind: "failed", message: reason || `作歌任务状态：${taskStatus || "未知"}` }
  }
  const completed = songs.length > 0
    && songs.every((s) => s.is_deleted === true || (COMPLETE_SONG_STATES.has(statusOf(s.song_status)) && textOf(s.song_url)))
  if (COMPLETE_TASK_STATES.has(taskStatus) && completed) {
    const downloadable = songs.filter((s) => s.is_deleted !== true && textOf(s.song_url))
    const song = downloadable[downloadable.length - 1] ?? null
    if (song) return { kind: "ready", song }
  }
  return { kind: "pending" }
}

/** 给单次上游调用加超时：宿主没给 signal 时也不会挂死（M6） */
const withTimeout = (signal, ms) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)

/** 一轮 AG-UI chat：收集确认卡 / task_id / 正文 / 失败 / 结束标志 */
async function runChatTurn({ token, accountId, threadId, modelId, message, signal, fetchImpl }) {
  const res = await fetchImpl(`${API_BASE}${P_CHAT}`, {
    method: "POST",
    headers: mbHeaders(token, accountId),
    body: JSON.stringify({
      threadId,
      runId: randomUUID().replaceAll("-", ""),
      messages: [message],
      state: { model_id: modelId, model_selection: {} },
      tools: [],
      context: [],
      forwardedProps: { clientRuntime: "magpie", clientCapabilities: [] },
    }),
    signal: withTimeout(signal, 180_000),
  })
  const ct = String(res.headers.get("content-type") ?? "")
  if (!ct.includes("text/event-stream")) {
    // HTTP 200 也可能是腾讯 WAF 风控页（整页 HTML）：按页面特征判，不认状态码（S2）。
    // 记冷却 + 429 + Retry-After 让宿主退避；绝不把 HTML 当业务错误抛给用户。
    // clone() 只 peek 副本，原响应留给 parseMb，成功/错误语义一律不变。
    // 0.2.45：peek 走有界读（X1/X2）—— 扣费链路的错误体挂死/超大页面不再拖死整轮。
    const peek = await readTextBounded(res.clone(), { idleMs: 10_000, maxBytes: PREVIEW_BYTES })
    if (looksLikeWaf(peek)) {
      // 宿主路径的 fetchWithRetry 出口已记过一次冷却；这里只读余量，避免双记账。
      // 直连 fetch（无出口记账）时才补记一次。
      const ms = wafCooldownRemaining() || noteWafHit()
      throw Object.assign(new Error(wafMessage(ms)), { status: 429, retryAfter: Math.max(1, Math.ceil(ms / 1000)) })
    }
    // 200 也可能是业务错误信封（{code:"050001",success:false}）——绝不允许 2xx 进错误出口
    // 变成 status:200 让宿主把错误 JSON 当音频字节（S1）。
    const { doc, ok, expired, missingAccount, code } = await parseMb(res)
    if (expired) throw Object.assign(new Error(`登录失效（code ${code}）`), { signIn: "expired" })
    // 第十九轮：与 chat 路径同口径——401+X-Account-Id 文案是账号 ID 配置问题（400），
    // 不是上游故障。旧版落 !res.ok ⇒ 401 upstream_error，诱导 agent 当上游故障重试扣费。
    if (missingAccount) throw Object.assign(new Error(`作歌账号 ID 不被上游接受（code ${code}）：请用「浏览器登录」重新导入（同时抓 token 和 accountId）`), { status: 400, code: CODES.missingAccount })
    // 429 的 Retry-After 要一路带到 errorResponse，否则宿主只能自己指数退避
    const ra = Number(res.headers.get("retry-after"))
    const retryAfter = Number.isFinite(ra) && ra > 0 ? ra : undefined
    if (!res.ok) throw Object.assign(new Error(`作歌上游错误 ${res.status}（code ${code ?? ""}）`), { status: res.status, retryAfter })
    throw Object.assign(new Error(`作歌上游业务错误（code ${code ?? "未知"}）`), { status: 502 })
  }
  const collected = { confirmation: null, generateToolCallId: "", taskId: "", text: "", failure: null, finished: false }
  const textChannels = new Map()
  // 0.2.39：pre-FIN 断流产品守卫 —— 已收 taskId（=确认已提交、已扣费）或确认卡时，
  // 读流中断/超时**不能**翻成 502：宿主按 502 重试 ⇒ 同一首歌双扣。保留已收集产品
  // 交上层继续（报价→提交 / 提交→轮询）；无产品仍按失败上抛。用户主动取消例外：
  // 按取消上抛（handleAudioSpeech 归 499，不诱导重试），别替用户继续提交扣费请求。
  let streamError = null
  try {
  for await (const ev of parseAguiSSE(res.body, { signal })) {
    const type = String(ev?.type ?? "")
    // CUSTOM 先处理且终态后仍吸收（第十八轮）：task_id/确认卡常在 RUN_FINISHED 之后
    // 才下发（与 translateAguiStream 计费帧同口径，F31）。continue 保证晚到 CUSTOM
    // 不被下面的 finished 守卫丢弃。
    if (type === "CUSTOM") {
      const name = String(ev?.name ?? "")
      if (name === GENERATE_RENDER) {
        const confirmation = confirmationFromRender(ev?.value, collected.generateToolCallId)
        if (confirmation) collected.confirmation = confirmation
      }
      const taskId = findTaskId(ev?.value)
      if (taskId) collected.taskId = taskId
      continue
    }
    // RUN_FINISHED 之后只吸收 CUSTOM；正文/工具/错误/重复终态一律忽略（run 已成功收口）。
    // ⚠ 第十八轮：与 translateAguiStream 同口径。旧版无此守卫，晚到 RUN_ERROR 会把
    //   已成功的 submit 轮（task_id 已收＝已扣费）翻转成失败 ⇒ 宿主按失败重试作歌
    //   ⇒ 同一首双扣。报价轮同理：已收确认卡却被晚到错误翻转成 502。
    if (collected.finished) continue
    if (type === "TEXT_MESSAGE_CONTENT" || type === "TEXT_MESSAGE_CHUNK") {
      const messageId = String(ev?.messageId ?? "")
      const channel = type === "TEXT_MESSAGE_CHUNK" ? "chunk" : "content"
      const used = textChannels.get(messageId)
      if (used !== undefined && used !== channel) continue
      textChannels.set(messageId, channel)
      collected.text += String(ev?.delta ?? "")
    } else if (type === "TOOL_CALL_START") {
      if (String(ev?.toolCallName ?? "") === GENERATE_TOOL && !collected.generateToolCallId) {
        collected.generateToolCallId = textOf(ev?.toolCallId)
      }
    } else if (type === "RUN_ERROR") {
      // 第八轮：与 chat 路径同口径归类（codeOfRunError）。safety_revoke 是内容被风控拦
      // （400 audit_blocked），不是上游故障——裸 Error 落 502 会让宿主对同一内容反复
      // 重试作歌（报价/确认轮都是扣费动作），换哪个号都一样被拦。
      const msg = String(ev?.message ?? ev?.error ?? "上游 RUN_ERROR")
      const code = codeOfRunError(ev?.code, msg)
      collected.failure ??= Object.assign(new Error(msg), {
        status: STATUS_OF[code] ?? 502, code,
        ...(code === CODES.sessionExpired || code === CODES.signInRequired ? { signIn: "expired" } : {}),
      })
    } else if (type === "RUN_FINISHED") {
      collected.finished = true
    }
    if (collected.failure) break
  }
  } catch (e) { streamError = e }
  // 0.2.40（R5-1）：taskId 已收＝任务已建已扣费，RUN_ERROR 是 AG-UI 正常终态之一
  // （run 以 RUN_FINISHED 或 RUN_ERROR 收口）。旧版 failure 无条件先抛 ⇒ 「task_id →
  // RUN_ERROR（无 FIN）」这条常见正序终态被翻成 502，宿主重试整条作歌链 ⇒ 同一首双扣。
  // 0.2.39 的产品守卫只盖了 !finished 的断流分支，没盖 failure 优先级。有 taskId 一律
  // 交 generation-status 轮询定真伪（任务真失败会在轮询里以 failed 态如实报错），不先抛。
  if (collected.failure && !collected.taskId) {
    // 提交轮已经发出确认，即使没拿到 task_id 也可能已扣费；不能再把 RUN_ERROR
    // 当成可重试的上游故障抛出去。
    if (message?.role === "tool" && !signal?.aborted) {
      throw Object.assign(
        new Error(`确认已提交，但上游返回错误（${collected.failure.message}）：请勿自动重试，可到 MusicBuddy 官网任务列表核对`),
        {
          status: 409,
          code: collected.failure.code ?? CODES.upstreamError,
          ...(collected.failure.signIn ? { signIn: collected.failure.signIn } : {}),
        },
      )
    }
    throw collected.failure
  }
  if (!collected.finished) {
    const hasProduct = Boolean(collected.taskId || collected.confirmation)
    // 只有调用方 signal 才证明用户取消；上游 reader 自发抛 AbortError 也可能是
    // 传输层断流，已收产品同样保留（别把已扣费任务翻成失败诱导重试）。
    const userAbort = Boolean(signal?.aborted)
    // 有产品且不是用户取消：断流不翻转（taskId 已扣费 / 确认卡已下发），继续后续链路
    if (hasProduct && !userAbort) return collected
    // 0.2.40（R5-2）：提交轮（确认已提交＝上游已受理冻结扣费）在 task_id 前断流，
    // 没有任何产品标记可轮询，但确认已发出 ⇒ 落 502 会诱导宿主重试整条链造成双扣窗口。
    // 归不可重试的 409，明确告知勿自动重试、可到官网任务列表核对。报价轮（未提交）不在此列。
    if (message?.role === "tool" && !userAbort) {
      throw Object.assign(new Error("确认已提交，任务可能已创建但未拿到 task_id：请勿自动重试，可到 MusicBuddy 官网任务列表核对"), { status: 409, code: CODES.upstreamError })
    }
    if (streamError) throw streamError
    throw Object.assign(new Error("作歌 SSE 流中断（未见 RUN_FINISHED）"), { status: 502 })
  }
  return collected
}

const userMessage = (content) => ({ id: `msg-${uuid8()}`, role: "user", content })
const toolResultMessage = (toolCallId, result) =>
  ({ id: `tool-result-${uuid8()}`, role: "tool", toolCallId, content: JSON.stringify(result) })

/** 报价轮：首轮 + 最多两条中性追问，直到拿到确认卡（不注入风格假设） */
async function requestSongConfirmation(ctx, input) {
  let collected = await runChatTurn({ ...ctx, message: userMessage(input) })
  for (const prompt of CONFIRM_FOLLOW_UPS) {
    if (collected.confirmation) break
    collected = await runChatTurn({ ...ctx, message: userMessage(prompt) })
  }
  if (!collected.confirmation) {
    const summary = collected.text.slice(0, 120)
    throw Object.assign(new Error(summary ? `上游没给作歌确认卡：${summary}` : "上游没给作歌确认卡"), { status: 502 })
  }
  return collected.confirmation
}

async function submitSongGeneration(ctx, confirmation) {
  const message = toolResultMessage(confirmation.renderId, { confirmed: true, values: confirmation.values })
  const collected = await runChatTurn({ ...ctx, message })
  if (!collected.taskId) throw afterSubmitError("确认已提交，任务可能已创建但没拿到 task_id：请勿自动重试，可到 MusicBuddy 官网任务列表核对")
  return collected.taskId
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("aborted")); return }
    const timer = setTimeout(() => { signal?.removeEventListener?.("abort", onAbort); resolve() }, ms)
    function onAbort() { clearTimeout(timer); reject(new Error("aborted")) }
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

async function awaitGeneratedSong(ctx, taskId, { pollIntervalMs, maxWaitMs }) {
  const deadline = Date.now() + maxWaitMs
  for (;;) {
    const res = await ctx.fetchImpl(`${API_BASE}${P_GENERATION_STATUS}`, {
      method: "POST",
      headers: mbHeaders(ctx.token, ctx.accountId),
      body: JSON.stringify({ task_id: taskId, threadId: ctx.threadId, state: { model_id: ctx.modelId } }),
      signal: withTimeout(ctx.signal, 15_000),
    })
    // 轮询同样可能撞 WAF 风控页（200/501 + HTML）：与 chat 非 SSE 分支同口径分类
    const peek = await readTextBounded(res.clone(), { idleMs: 10_000, maxBytes: PREVIEW_BYTES })
    if (looksLikeWaf(peek)) {
      const ms = wafCooldownRemaining() || noteWafHit()
      throw Object.assign(new Error(wafMessage(ms)), { status: 429, retryAfter: Math.max(1, Math.ceil(ms / 1000)) })
    }
    const { doc, ok, expired, missingAccount, code, message } = await parseMb(res)
    if (expired) throw Object.assign(new Error(`登录失效（code ${code}）`), { signIn: "expired" })
    // 第十九轮：与报价轮同口径——401+X-Account-Id 文案是账号 ID 配置问题（400），
    // 不是「没返回任务对象」的 502。旧版会落 task=null ⇒ 502，诱导宿主重试扣费请求。
    if (missingAccount) throw Object.assign(new Error(`作歌账号 ID 不被上游接受（code ${code}）：请用「浏览器登录」重新导入（同时抓 token 和 accountId）`), { status: 400, code: CODES.missingAccount })
    // 0.3.2：确认提交后的轮询失败一律 409 不可重试。429 的 Retry-After 写进
    // 人话消息，5xx/业务错误保留上游 code；都不再把整条生成链交给宿主重试。
    if (res.status === 429) {
      const ra = Number(res.headers?.get?.("retry-after")) || 60
      throw afterSubmitError(`任务已创建，轮询遇到限流（HTTP 429，code ${code}，Retry-After ${Math.min(60, Math.max(1, ra))}s）：请勿重新生成，稍后到官网任务列表核对`)
    }
    if (res.status >= 500) throw afterSubmitError(`任务已创建，轮询遇到上游 HTTP ${res.status}（code ${code}）：请勿重新生成，稍后到官网任务列表核对`)
    // 第二十轮：200 + 业务错误信封（ok=false，如 {code:050001,success:false}）必须带上游
    //   code/message 归类，与 chat 非 SSE 分支（S1）/报价轮同口径。旧版落 task=null ⇒
    //   502「没返回任务对象」——文案失实（上游明明给了业务错误信封，不是缺任务对象），
    //   且丢掉 code/message 无法诊断。
    if (!ok) {
      const why = code ? `code ${code}` : "未知"
      throw afterSubmitError(`任务已创建，轮询遇到业务错误（${why}）${message ? `：${message.slice(0, 120)}` : ""}：请勿重新生成，可到官网任务列表核对`)
    }
    const task = doc?.generation_task ?? doc?.data?.generation_task
    // 数组也是 typeof "object"，但不是合法任务对象（与第十八轮数组确认卡/歌曲同口径）：
    //   放行会当 pending 轮询到 deadline（默认 10min）误报 504，白白占住作歌请求槽。
    if (!task || typeof task !== "object" || Array.isArray(task)) throw afterSubmitError("任务已创建，但 generation-status 没返回任务对象：请勿重新生成，可到官网任务列表核对")
    const outcome = generationOutcome(task)
    if (outcome.kind === "ready") return outcome.song
    if (outcome.kind === "failed") throw afterSubmitError(`任务已创建但生成失败：${outcome.message}。请勿自动重试生成，可到官网任务列表核对`)
    if (Date.now() >= deadline) throw afterSubmitError(`任务已创建，作歌超过 ${Math.round(maxWaitMs / 60000)} 分钟仍未完成：请勿重新生成，可稍后到官网任务列表核对`)
    await delay(pollIntervalMs, ctx.signal)
  }
}

async function openAudioBody(url, { headers, signal, fetchImpl }) {
  try {
    const res = await fetchImpl(url, { headers, signal: withTimeout(signal, 30_000) })
    if (!res.ok || !res.body) {
      // 第八轮：早退必须释放未消费的响应体，否则这条连接半开挂到 GC
      //（CDN 403/404 走兜底通道时，直连那条连接就泄漏了；与头探测/错误页路径同口径）。
      try { await res.body?.cancel() } catch {}
      return null
    }
    return res
  } catch (e) {
    if (signal?.aborted) throw e
    return null // 超时/网络错 ⇒ 走兜底通道
  }
}

async function openSongAudio(ctx, song) {
  const directUrl = textOf(song?.song_url).replace(/^http(?=:)/, "https")
  if (directUrl) {
    const res = await openAudioBody(directUrl, { headers: { accept: "*/*" }, signal: ctx.signal, fetchImpl: ctx.fetchImpl })
    if (res) return res
  }
  const songId = textOf(song?.song_id)
  if (songId) {
    const res = await openAudioBody(`${API_BASE}${P_AUDIO_CONTENT}?songId=${encodeURIComponent(songId)}`, {
      headers: mbHeaders(ctx.token, ctx.accountId, { Accept: "*/*" }),
      signal: ctx.signal,
      fetchImpl: ctx.fetchImpl,
    })
    if (res) return res
  }
  throw afterSubmitError("任务已完成但拿不到音频：请勿重新生成，可稍后重试下载或到官网作品列表查看")
}

function concatBytes(chunks, totalLength) {
  if (chunks.length === 1) return chunks[0]
  const merged = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
  return merged
}

async function pumpBody(reader, controller) {
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) { controller.close(); return }
      if (value?.byteLength) controller.enqueue(value)
    }
  } catch (e) {
    try { controller.error(e) } catch {}
  }
}

/** 只读前 12 字节判 MIME，其余顺序流转发；宿主取消 → 取消上游 reader。
 *  头探测自带超时：超时/空响应/读失败都必须取消上游 reader，否则连接半开泄漏
 *  （旧版把超时放在外层 Promise.race，赢了竞速却没人取消 reader，上游继续占着连接）。 */
export async function peekAudioStream(response, probeMs = 10_000) {
  const reader = response.body.getReader()
  const head = []
  let headLength = 0
  let finished = false
  let timer
  // 0.2.45（X4）：probeMs<=0 = **禁用**头探测超时，不是 setTimeout(0) 立即超时。
  // 旧版传 0 会让每一首正常的歌都在第一帧前被判 504。
  const timeout = probeMs > 0
    ? new Promise((_, rej) => {
        timer = setTimeout(() => rej(Object.assign(new Error("音频头探测超时"), { status: 504 })), probeMs)
      })
    : null
  const probe = (async () => {
    while (headLength < AUDIO_HEAD_PROBE_BYTES) {
      const { value, done } = await reader.read()
      if (done) { finished = true; break }
      head.push(value)
      headLength += value.byteLength
    }
  })()
  try {
    await (timeout ? Promise.race([probe, timeout]) : probe)
  } catch (e) {
    try { await reader.cancel() } catch {}
    throw e
  } finally {
    clearTimeout(timer)
  }
  if (headLength === 0) {
    try { await reader.cancel() } catch {}
    throw Object.assign(new Error("音频响应为空"), { status: 502 })
  }
  const headBytes = concatBytes(head, headLength)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(headBytes)
      if (finished) controller.close()
      else void pumpBody(reader, controller)
    },
    cancel(reason) { void reader.cancel(reason) },
  })
  return { mime: audioMime(headBytes), stream }
}

/**
 * /v1/audio/speech 入口。body: {model, input, ...}（OpenAI speech 形状）。
 * 返回 mp3/wav 二进制流 Response；错误走 errorResponse（真实状态码）。
 */
export async function handleAudioSpeech({
  token, accountId = "", body, signal, fetchImpl = fetch,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, maxWaitMs = DEFAULT_MAX_WAIT_MS,
} = {}) {
  if (!token) return errorResponse("未登录：先在 magpie 里登录 MusicBuddy", CODES.signInRequired, { signIn: "expired" })
  if (!accountId) return errorResponse("缺 X-Account-Id：请用「浏览器登录」重新导入（同时抓 token 和 accountId）", CODES.missingAccount)
  let modelId = textOf(body?.model)
  let resumeTaskId = textOf(body?.task_id ?? body?.taskId ?? body?.resume_task_id)
  if (resumeTaskId === "latest") {
    const last = lastSongTask(accountId)
    if (!last) return errorResponse("没有可恢复的作歌任务：请先生成一首歌，或直接传 task_id", CODES.invalidRequest)
    resumeTaskId = last.taskId
  }
  if (!modelId && resumeTaskId) modelId = "tme-standard"
  if (!isAudioModel(modelId)) {
    return errorResponse(`model 必须是作歌模型（tme-standard / mureka_9.5 / mureka_8），收到 ${modelId || "(空)"}`, CODES.invalidRequest)
  }
  const input = textOf(body?.input)
  if (!resumeTaskId && !input) return errorResponse("input 不能为空：写一段歌曲描述", CODES.invalidRequest)
  const cooling = wafCooldownRemaining()
  if (cooling > 0) {
    return errorResponse(wafMessage(cooling), CODES.rateLimited, {
      headers: { "retry-after": String(Math.max(1, Math.ceil(cooling / 1000))) },
    })
  }
  // 拿到确认卡后就会进入“可能已冻结扣费”的阶段。从这里开始，除用户取消外，
  // 任何失败都必须返回不可重试的 409，绝不能把 429/5xx 交回宿主重跑整条生成链。
  let submitted = false
  let lastTaskId = resumeTaskId
  try {
    const threadId = await createSession(token, {}, accountId, fetchImpl, signal)
    const ctx = { token, accountId, threadId, modelId, signal, fetchImpl }
    let song
    if (resumeTaskId) {
      // 恢复模式：不再报价/确认/提交，只轮询既有任务并下载，避免失败后双扣。
      submitted = true
      rememberSongTask(accountId, resumeTaskId, { model: modelId })
      song = await awaitGeneratedSong(ctx, resumeTaskId, { pollIntervalMs, maxWaitMs })
    } else {
      const confirmation = await requestSongConfirmation(ctx, input)
      submitted = true
      const taskId = await submitSongGeneration(ctx, confirmation)
      lastTaskId = taskId
      rememberSongTask(accountId, taskId, { model: modelId })
      song = await awaitGeneratedSong(ctx, taskId, { pollIntervalMs, maxWaitMs })
    }
    const upstreamAudio = await openSongAudio(ctx, song)
    // 头探测挂死保护在 peekAudioStream 内部（10s 读不到前 12 字节即超时并取消上游）
    const { mime, stream } = await peekAudioStream(upstreamAudio)
    // CDN 回 200 错误页（HTML/JSON）时 MIME 判空 ⇒ 不能把网页当 mp3 转发（L8）
    const ct = String(upstreamAudio.headers?.get?.("content-type") ?? "")
    if (!mime && !ct.includes("audio")) {
      // 错误页同样要释放上游连接：取消流 ⇒ 取消底层 reader，否则半开连接泄漏
      try { await stream.cancel() } catch {}
      throw Object.assign(new Error("作歌完成但上游返回的不是音频（疑似错误页）"), { status: 502 })
    }
    return new Response(stream, { status: 200, headers: { "content-type": mime || DEFAULT_AUDIO_MIME } })
  } catch (e) {
    // 用户主动停止 ≠ 上游故障：报 499，别让 agent 去重试已放弃的扣费请求
    if (signal?.aborted || e?.aborted) {
      return errorResponse("请求已取消", CODES.invalidRequest, { status: 499 })
    }
    // 确认卡已拿到、提交已发出（或即将发出）后，不再保留任何可重试出口。
    // 审核拒绝/登录失效保留原 code/signIn，但状态仍是 409，避免宿主自动重提。
    if (submitted) {
      const msg = String(e?.message ?? e)
      const suffix = /任务已创建|确认已提交|请勿/.test(msg)
        ? ""
        : "（确认已提交，任务可能已创建；请勿自动重试，可到 MusicBuddy 官网任务列表核对）"
      const taskHint = lastTaskId ? `（task_id=${lastTaskId}；可重新调用 /v1/audio/speech 并带 task_id 继续下载）` : ""
      const known = typeof e?.code === "string" && KNOWN_CODES.has(e.code) ? e.code : null
      const code = e?.signIn === "expired" ? CODES.sessionExpired
        : known === CODES.auditBlocked || known === CODES.missingAccount ? known
        : CODES.upstreamError
      return errorResponse(redact(msg + suffix + taskHint, [token]), code, {
        status: 409,
        signIn: e?.signIn ?? "kept",
      })
    }
    // 自有超时（withTimeout/头探测）⇒ 504，不是用户取消。
    // ⚠ AbortSignal.timeout 触发时 fetch 以 **TimeoutError**（DOMException）拒绝，
    //   不是 AbortError（第八轮本地挂死服务器实证）；只认 AbortError 会把自有超时
    //   漏成 502 upstream_error + 英文原文，宿主按 502 重试可能已提交扣费的作歌请求。
    if ((e?.name === "AbortError" || e?.name === "TimeoutError") && !signal?.aborted) {
      return errorResponse("作歌上游响应超时", CODES.upstreamTimeout, { status: 504 })
    }
    if (e?.signIn === "expired") return errorResponse(e.message, CODES.sessionExpired, { signIn: "expired" })
    const status = Number(e?.status) || 502
    // 第八轮：错误对象带已知 code（如 RUN_ERROR 归一出的 audit_blocked）后原样保留，
    // 不再被状态码兜底覆盖成 upstream_error。只认词表内的字符串 code（DOMException.code
    // 是数字、网络错误 code 是 UND_ERR_*，都不许进错误信封）。
    const knownCode = typeof e?.code === "string" && KNOWN_CODES.has(e.code) ? e.code : null
    const code = knownCode
      ?? (status === 504 ? CODES.upstreamTimeout : status === 429 ? CODES.rateLimited : CODES.upstreamError)
    // 429 必带 Retry-After（契约 A3/N5）：宿主据此退避，而不是指数重试把风控放大
    const raSecs = Number(e?.retryAfter) > 0
      ? Number(e.retryAfter)
      : Number(e?.retryAfterMs) > 0 ? Math.ceil(Number(e.retryAfterMs) / 1000) : 5
    const headers = status === 429 ? { "retry-after": String(Math.max(1, Math.min(60, raSecs))) } : undefined
    // 0.2.37：上游可控文本（业务信封 message / fail_reason / 回显）可能带请求头
    // token（KNOWN_ISSUES BUG #166 已记录该行为），与 chat 路径同口径脱敏后再出口。
    return errorResponse(redact(e?.message ?? String(e), [token]), code, { status, headers })
  }
}
