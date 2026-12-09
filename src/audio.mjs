// 作歌通道：/v1/audio/speech → AG-UI 报价/确认/任务轮询 → mp3 流
//
// 协议依据：baijiu666/magpie-musicbuddy 0.3.8 的 docs/reverse 抓包（2026-12-09 移植）。
// 上游**没有**独立的语音 endpoint：作歌复用 AG-UI chat + generation-status 轮询。
// 链路：建会话 → 报价轮（可能追问）→ 确认卡 tool 回执 → 取 task_id → 轮询 → 下载 mp3。
// ⚠ 确认提交即冻结扣费（~300 积分/首），不可撤销；values 必须裁到 fields[].key，多键整单被拒。
import { randomUUID } from "node:crypto"
import {
  API_BASE, P_CHAT, P_GENERATION_STATUS, P_AUDIO_CONTENT, isAudioModel,
} from "./constants.mjs"
import { mbHeaders, parseMb } from "./credential.mjs"
import { createSession, parseAguiSSE } from "./agui.mjs"
import { CODES, errorResponse } from "./errors.mjs"

const GENERATE_TOOL = "generate_song"
const GENERATE_RENDER = "render.generate_song"
const COMPLETE_SONG_STATES = new Set(["COMPLETED", "DONE", "PARTIAL_SUCCESS", "SUCCEEDED", "SUCCESS"])
const FAILED_SONG_STATES = new Set(["AUDITING_FAIL", "CANCELED", "CANCELLED", "ERROR", "FAIL", "FAILED"])
const COMPLETE_TASK_STATES = new Set(["SUCCESS", "COMPLETED", "DONE"])
const PLACEHOLDER_MARK = "_PLACEHOLDER_"
export const DEFAULT_POLL_INTERVAL_MS = 5000
// 对方实现无限轮询；我们加总时长上限，防挂死任务把连接占到天荒地老
export const DEFAULT_MAX_WAIT_MS = 10 * 60_000
const DEFAULT_AUDIO_MIME = "audio/mpeg"
const AUDIO_HEAD_PROBE_BYTES = 12
const SECOND_FOLLOW_UP_TEXT = "请直接调用 generate_song，把方案和费用确认卡给我"
const STYLE_KEYWORDS = ["钢琴", "吉他", "小提琴", "电子", "古风", "民谣", "摇滚", "爵士", "说唱", "舒缓", "治愈", "空灵", "轻快"]

const textOf = (v) => (typeof v === "string" ? v.trim() : "")
const statusOf = (v) => textOf(v).toUpperCase()
const uuid8 = () => randomUUID().slice(0, 8)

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
  if (!pending || typeof pending !== "object") return null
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

function inferStyle(input) {
  return STYLE_KEYWORDS.find((k) => input.includes(k)) ?? "轻快"
}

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
    signal,
  })
  const ct = String(res.headers.get("content-type") ?? "")
  if (!res.ok || !ct.includes("text/event-stream")) {
    const { doc, ok, expired, code } = await parseMb(res)
    if (expired) throw Object.assign(new Error(`登录失效（code ${code}）`), { signIn: "expired" })
    const detail = ok ? "" : `（code ${code ?? res.status}）`
    throw Object.assign(new Error(`作歌上游错误 ${res.status}${detail}`), { status: res.status })
  }
  const collected = { confirmation: null, generateToolCallId: "", taskId: "", text: "", failure: null, finished: false }
  const textChannels = new Map()
  for await (const ev of parseAguiSSE(res.body)) {
    const type = String(ev?.type ?? "")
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
    } else if (type === "CUSTOM") {
      const name = String(ev?.name ?? "")
      if (name === GENERATE_RENDER) {
        const confirmation = confirmationFromRender(ev?.value, collected.generateToolCallId)
        if (confirmation) collected.confirmation = confirmation
      }
      const taskId = findTaskId(ev?.value)
      if (taskId) collected.taskId = taskId
    } else if (type === "RUN_ERROR") {
      collected.failure ??= new Error(String(ev?.message ?? ev?.error ?? "上游 RUN_ERROR"))
    } else if (type === "RUN_FINISHED") {
      collected.finished = true
    }
    if (collected.failure) break
  }
  if (collected.failure) throw collected.failure
  if (!collected.finished) throw Object.assign(new Error("作歌 SSE 流中断（未见 RUN_FINISHED）"), { status: 502 })
  return collected
}

const userMessage = (content) => ({ id: `msg-${uuid8()}`, role: "user", content })
const toolResultMessage = (toolCallId, result) =>
  ({ id: `tool-result-${uuid8()}`, role: "tool", toolCallId, content: JSON.stringify(result) })

/** 报价轮：首轮 + 最多两条追问，直到拿到确认卡 */
async function requestSongConfirmation(ctx, input) {
  let collected = await runChatTurn({ ...ctx, message: userMessage(input) })
  const followUps = [
    `先做一段完整的${inferStyle(input)}纯音乐，用默认配置，先把方案和费用给我看`,
    SECOND_FOLLOW_UP_TEXT,
  ]
  for (const prompt of followUps) {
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
  if (!collected.taskId) throw Object.assign(new Error("确认提交后没拿到 task_id"), { status: 502 })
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
      signal: ctx.signal,
    })
    const { doc, ok, expired, code } = await parseMb(res)
    if (expired) throw Object.assign(new Error(`登录失效（code ${code}）`), { signIn: "expired" })
    const task = ok ? doc?.generation_task ?? doc?.data?.generation_task : null
    if (!task || typeof task !== "object") throw Object.assign(new Error("generation-status 没返回任务对象"), { status: 502 })
    const outcome = generationOutcome(task)
    if (outcome.kind === "ready") return outcome.song
    if (outcome.kind === "failed") throw Object.assign(new Error(outcome.message), { status: 502 })
    if (Date.now() >= deadline) throw Object.assign(new Error(`作歌超过 ${Math.round(maxWaitMs / 60000)} 分钟仍未完成`), { status: 504 })
    await delay(pollIntervalMs, ctx.signal)
  }
}

async function openAudioBody(url, { headers, signal, fetchImpl }) {
  try {
    const res = await fetchImpl(url, { headers, signal })
    if (!res.ok || !res.body) return null
    return res
  } catch (e) {
    if (signal?.aborted || e?.name === "AbortError") throw e
    return null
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
  throw Object.assign(new Error("作歌完成但拿不到音频"), { status: 502 })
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

/** 只读前 12 字节判 MIME，其余顺序流转发；宿主取消 → 取消上游 reader */
async function peekAudioStream(response) {
  const reader = response.body.getReader()
  const head = []
  let headLength = 0
  let finished = false
  while (headLength < AUDIO_HEAD_PROBE_BYTES) {
    const { value, done } = await reader.read()
    if (done) { finished = true; break }
    head.push(value)
    headLength += value.byteLength
  }
  if (headLength === 0) throw Object.assign(new Error("音频响应为空"), { status: 502 })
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
  const modelId = textOf(body?.model)
  if (!isAudioModel(modelId)) {
    return errorResponse(`model 必须是作歌模型（tme-standard / mureka_9.5 / mureka_8），收到 ${modelId || "(空)"}`, CODES.invalidRequest)
  }
  const input = textOf(body?.input)
  if (!input) return errorResponse("input 不能为空：写一段歌曲描述", CODES.invalidRequest)
  try {
    const threadId = await createSession(token, {}, accountId, fetchImpl, signal)
    const ctx = { token, accountId, threadId, modelId, signal, fetchImpl }
    const confirmation = await requestSongConfirmation(ctx, input)
    const taskId = await submitSongGeneration(ctx, confirmation)
    const song = await awaitGeneratedSong(ctx, taskId, { pollIntervalMs, maxWaitMs })
    const upstreamAudio = await openSongAudio(ctx, song)
    const { mime, stream } = await peekAudioStream(upstreamAudio)
    return new Response(stream, { status: 200, headers: { "content-type": mime || DEFAULT_AUDIO_MIME } })
  } catch (e) {
    // 用户主动停止 ≠ 上游故障：报 499，别让 agent 去重试已放弃的扣费请求
    if (signal?.aborted || e?.aborted || e?.name === "AbortError") {
      return errorResponse("请求已取消", CODES.invalidRequest, { status: 499 })
    }
    if (e?.signIn === "expired") return errorResponse(e.message, CODES.sessionExpired, { signIn: "expired" })
    const status = Number(e?.status) || 502
    const code = status === 504 ? CODES.upstreamTimeout : status === 429 ? CODES.rateLimited : CODES.upstreamError
    return errorResponse(e?.message ?? String(e), code, { status })
  }
}