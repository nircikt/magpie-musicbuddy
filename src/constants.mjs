// MusicBuddy 逆向得到的硬常量（见 evidence/agui-protocol.md）
import { EXPIRED_CODES } from "./errors.mjs"   // 登录失效码单一真源（errors.mjs 无依赖，不会成环）
export const PROVIDER = "musicbuddy"
export const PROVIDER_NAME = "MusicBuddy"

export const ORIGIN = "https://www.musicbuddy.cn"
export const API_BASE = `${ORIGIN}/openapi/musicbuddy`          // service client 前缀
export const AGUI_BASE = `${API_BASE}/api/agui`                  // AG-UI 端点
export const PASSPORT_BASE = `${ORIGIN}/passport/v1`             // 登录端点
export const LOGIN_URL = ORIGIN

// 登录页 / 面板
export const INVITE_URL = `${ORIGIN}/pages/invite-activity`

// 请求头（request-client Bs() + auth-token-storage + client-build-version）
export const CLIENT_VERSION = "20261204T111152301Z"
export const HEADER_TOKEN = "tme-header-token"
export const HEADER_CLIENT_VERSION = "X-MusicBuddy-Client-Version"

// AG-UI 端点路径
export const P_MODELS = "/api/agui/models"
export const P_SESSION_CREATE = "/api/agui/sessions/create"
export const P_CHAT = "/api/agui/chat"
export const P_GENERATION_STATUS = "/api/agui/generation-status"   // 作歌任务轮询（POST {task_id,threadId,state}）
export const P_AUDIO_CONTENT = "/api/asset/audioContent"           // 作歌音频兜底下载（?songId=）
export const P_RUN_STREAM = "/api/agui/run-stream"
export const P_TOOL_CALL = "/api/agui/tool-call"
export const P_SESSIONS = "/api/agui/sessions"
// 会话引导：App/网页每次启动都 POST 它，服务端据此记一次登录并发当日 DAILY_LOGIN 积分。
// 实测 2026-12-09：带有效 token 调一次，当日流水新增「每日登录MusicBuddy赠送 +1000」，
// 余额 9886→10886。插件自动签到就靠它，不需要验证码/App。
export const P_SESSION_BOOTSTRAP = "/api/session/bootstrap"

// 积分/账号端点
export const P_POINTS_CURRENT = "/api/points/current"
export const P_POINTS_RULES = "/api/points/rules"
export const P_POINTS_REWARD_RULES = "/api/points/reward-rules"
export const P_POINTS_EXPIRATIONS = "/api/points/upcoming-expirations"
// ⚠ 故意不调用：bind 不可逆（扣受邀名额 + 链式互绑是封号最敏感面）。
//   保留字面量只为文档完整；插件只做 overview 只读 + 用户手点 claim。
export const P_REFERRAL_BIND = "/api/referral/bind"
export const CAMPAIGN_KEY = "musicbuddy-msl"
export const P_POINTS_CONSUMPTIONS = "/api/points/consumptions"
export const P_USER_INFO = "/user/info"
export const P_REFERRAL_OVERVIEW = "/api/referral/overview"

// 登录端点
export const P_SMS_SEND = "/openapi/musicbuddy/sms/verifycode/sendByPhoneVerify"
export const P_MOBILE_LOGIN = "/openapi/musicbuddy/mobile/login"
export const P_CHECK_PHONE = "/openapi/musicbuddy/check/phone"
export const P_QQ_LOGIN = "/passport/v1/qqunion/login"
export const P_WX_QR_REQID = "/passport/v1/common/getReqId"
export const P_WX_QR_CREATE = "/passport/v1/wx/createMpQRCode"
export const P_WX_QR_LOGIN = "/passport/v1/qrCode/login"
export const P_WX_QUICK = "/passport/v1/wx/quickAppLogin"

// OAuth 应用凭据（前端 bundle 字面量，auth-re 实测抓包确认）
export const QQ_CLIENT_ID = "1905540601"                    // graph.qq.com OAuth client_id
export const QQ_REDIRECT = `${ORIGIN}/pages/qq-login`
export const WX_APPID = "wxd7f2f9dc4179edda"                // 微信开放平台扫码 appid
export const WX_REDIRECT = `${ORIGIN}/pages/musicbuddy-wx-fast-login`
export const CAPTCHA_AID = "25204103"                       // 腾讯滑块 appid（musicbuddy.cn）
export const PASSPORT_ORIGIN = "https://y.tencentmusic.com" // 腾讯音乐人授权页
export const AUTHING_ORIGIN = "https://authing.tencentmusic.com"

export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000
export const DEFAULT_MAX_TOKENS = 32768
// 实测（context_usage_updated 事件）：平台上下文窗口 1,048,576 tokens
export const CONTEXT_WINDOW = 1_048_576

// AG-UI /api/agui/chat 对 tools 的**硬上限**：第 65 个就整轮 400
//   {"type":"invalid_request","message":"tools 数量不能超过 64"}
// 实测 2026-12-09：63/64 → 200，65/100 → 400；messages 无同类限制。
// DSH 带 MCP 时工具常 100+，不截断等于每轮必 400（真实用户故障）。
export const MAX_UPSTREAM_TOOLS = 64

/**
 * 透传给上游 state.system_prompt 的最大字符数。
 * 上游是自带 prompt 的音乐 agent，不执行客户端的工程规则；DSH 的 system
 * 动辄数万字符，全量塞进去只会诱发「这是文件更新提示」式误判。
 */
export const MAX_SYSTEM_PROMPT_CHARS = 4000

/**
 * 上游对**单条用户消息**有约 10000 字符的硬上限（2026-12-09 实测二分钉死：
 * 9503 字符 → 200，10503 → 400 audit_blocked「当前内容生成异常」）。
 * system_prompt 不受同一限制（11700 字符仍 200），但用户消息超了必炸。
 * 工具桥把 60 个工具的清单附在用户消息里，DSH agent 形态下轻松破万 ⇒ 每轮 400。
 * 留安全余量取 8000；超出截断并标注，绝不整轮失败。
 */
export const MAX_FORWARDED_USER_CHARS = 8000
/** 组合后的 system_prompt（客户端 4000 + 工具桥）总上限，防上游日后收紧。 */
export const MAX_FORWARDED_SYSTEM_CHARS = 12000
/**
 * 新上游会话恢复上下文时，并入当前用户消息的**历史记录**上限（0.2.36）。
 * 上游每轮只读最后一条消息、靠 threadId 记忆；缓存未命中（进程重启 / 空闲
 * 超 30 分钟 / 重登 / LRU 淘汰）时新 thread 没有任何记忆，必须把历史并进
 * 这一条。与当前消息共享 MAX_FORWARDED_USER_CHARS 的 8000 预算，实际取
 * min(本值, 8000 − 当前消息 − 头尾标注)。
 */
export const CONTEXT_REPLAY_MAX_CHARS = 6000
/** 工具结果回合里单条结果截断长度（多条合并后仍受 MAX_FORWARDED_USER_CHARS 约束）。 */
export const MAX_TOOL_RESULT_CHARS = 1500

/**
 * HTTP 200 + 业务码信封的成功码白名单（J17 实测 "0"/"200"/"success"/"ok" 都见过）。
 * 空串 = 信封没有 code 字段（上游直接回 OpenAI 形状 JSON）。单一真源：chat 路径与
 * credential.parseMb（所有只读端点）共用，避免只读面把 code:"200" 误判失败（0.2.37）。
 */
export const SUCCESS_BIZ_CODES = new Set(["", "0", "200", "success", "ok"])

/** 截断到 max 字符并标注原长；不超则原样返回。保留头部（指令/结果开头信息密度最高）。 */
export const capForUpstream = (text, max) => {
  const s = String(text ?? "")
  if (s.length <= max) return s
  const marker = `\n…[内容过长已截断：原 ${s.length} 字符，上游单条消息上限约 1 万]`
  let head = s.slice(0, Math.max(0, max - marker.length))
  // 0.2.39：slice 可能从**代理对中间**切断 —— 末尾留下孤高代理（如 😀=D83D+DE00 切掉
  // DE00），编码成 UTF-8 变 U+FFFD，上游收到损坏字符。探针实证：8000 边界裁
  // "a".repeat(7999)+"😀Z" 末字符 code=D83D。切到孤代理就丢弃它（宁丢半个字）。
  const last = head.charCodeAt(head.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1)
  return head + marker
}

/**
 * 上游数值字段单一真源（0.2.39）：只认有限 number 与**非空白数字串**；
 * null/undefined/布尔/数组/对象/空白串一律 null（=「上游没给值」，隐藏/不报数）。
 * 旧版散落四份的 `Number(v ?? 0)` / `Number(v)` 是编造数据温床：
 * Number(null)=0、Number(false)=0、Number("")=0、Number([])=0、Number([5])=5 ——
 * 上游没报的数额被编成 0/5 展示或入账。insights/daily-usage/index usage/action/
 * agui 计费全部改用这一份，不再各持副本。
 */
export function num(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

// 平台目录里 isDefault=true 的文本模型；也是未登录时的兜底默认
export const DEFAULT_MODEL = "ds-v4.1-flash-official"

// 登录失效业务码：真源在 errors.mjs（0.2.13 收敛），这里重导出保持旧 import 路径兼容
export { EXPIRED_CODES }
export const isExpiredCode = (code) => EXPIRED_CODES.includes(String(code ?? ""))

// AG-UI SSE body 空闲看门狗：只认真实 data 事件续期，心跳/注释不续期
export const SSE_BODY_IDLE_MS = 45_000
// RUN_FINISHED 后等待晚到计费帧的短窗口：实际 settled 多在毫秒级到达，
// 45s 只是防止无限 drain；收口延迟单独缩短，不影响正文空闲看门狗。
export const SSE_TERMINAL_DRAIN_MS = 5_000

// threadId 会话缓存：TTL + LRU 上限，防无限增长
export const THREAD_CACHE_TTL_MS = 30 * 60_000
export const THREAD_CACHE_MAX = 500

export const SDK = "@ai-sdk/openai-compatible"

// 静态兜底模型（未登录/在线拉取失败时展示，绝不把「读不到」写成「没有」）
//
// ⚠ 形状是硬要求：magpie 的 config 路径读 `limit.context` / `limit.output`，
//   **不读** `context` / `maxTokens`（契约 `info()`：`limit: {...was.limit, ...m.limit}`）。
//   早期版本写成 `{context, maxTokens}`，结果 1,048,576 的窗口一个都没传出去，
//   agent 侧按「未知」处理，压缩点完全靠猜。
// ⚠ 这份表只放**确认能聊天**的模型（category = text / lyrics）。
//   平台目录里还有 category = "music" 的生成模型（tme-standard / mureka_9.5 / mureka_8），
//   它们走的是作歌端点，放进 chat 列表只会让用户选中后报错 —— loadModels 会过滤掉。
// ⚠ name 只写纯 label；family（厂商）与 tag（类目短标签）由 modelEntry 补。
export const STATIC_MODEL_SPECS = [
  { id: DEFAULT_MODEL, name: "DeepSeek V4.1 Flash", category: "text", costMultiplier: 0.1 },
  { id: "glm-5.3", name: "GLM-5.3", category: "text", costMultiplier: 0.6 },
  { id: "tokenhub-glm-5.3-flash-conversation", name: "GLM-5.3 Flash 对话", category: "text", costMultiplier: 0.12 },
  { id: "tokenhub-kimi-k3.1-pro", name: "Kimi K3.1 Pro", category: "text", costMultiplier: 1.86 },
  { id: "kimi-k2.8-preview", name: "Kimi K2.8 Preview", category: "text", costMultiplier: 0.9 },
  { id: "versea", name: "词海", category: "lyrics", costMultiplier: 0.1 },
  { id: "wenqu", name: "文曲", category: "lyrics", costMultiplier: 0.1 },
]

// 能聊天的类目；其余（music）是作歌端点，不进 chat 列表
export const CHAT_CATEGORIES = ["text", "lyrics"]
// 当前上游目录没有声明 reasoning 能力；只有将来实测确认的模型才允许请求开启时
// 回传 reasoning_content。空集合 = 普通请求永不透出内部思考。
export const REASONING_MODELS = new Set()

// ── 展示分组：厂商（family）与类目短标签（tag）──────────────────────────────
//
// 厂商在契约里叫 `family`，magpie GUI 按它分组（与站点自己的模型选择器一致）。
// 上游目录**不下发**厂商，只能按 id 推。实测 2026-12-08 的 7 个 chat 模型：
//   ds-v4.1-flash-official                          → DeepSeek
//   glm-5.3 / tokenhub-glm-5.3-flash-conversation   → 智谱
//   tokenhub-kimi-k3.1-pro / kimi-k2.8-preview      → 月之暗面
//   versea（词海）/ wenqu（文曲）                    → 腾讯音乐
// ⚠ 先查精确表，再按前缀推；都不中就**不给 family**（不编），宿主按「未分组」显示。
const FAMILY_BY_ID = {
  "ds-v4.1-flash-official": "DeepSeek",
  "glm-5.3": "智谱",
  "tokenhub-glm-5.3-flash-conversation": "智谱",
  "tokenhub-kimi-k3.1-pro": "月之暗面",
  "kimi-k2.8-preview": "月之暗面",
  versea: "腾讯音乐",
  wenqu: "腾讯音乐",
}

// 前缀规则只覆盖**确定归属**的命名：模型名带上厂商名才归类。
// `tokenhub-` 是平台转售前缀，厂商在它后面，先剥掉再判。
const FAMILY_BY_PREFIX = [
  ["deepseek", "DeepSeek"],
  ["ds-", "DeepSeek"],
  ["glm", "智谱"],
  ["kimi", "月之暗面"],
  ["moonshot", "月之暗面"],
  ["versea", "腾讯音乐"],
  ["wenqu", "腾讯音乐"],
]

/** 由模型 id 推厂商；推不出返回 ""（不写 family 字段）。 */
export function familyOf(id) {
  const s = String(id ?? "").trim().toLowerCase()
  if (!s) return ""
  if (FAMILY_BY_ID[s]) return FAMILY_BY_ID[s]
  const bare = s.startsWith("tokenhub-") ? s.slice("tokenhub-".length) : s
  for (const [prefix, family] of FAMILY_BY_PREFIX) if (bare.startsWith(prefix)) return family
  return ""
}

// 类目短标签：给 GUI 显示用，替代往 name 后面拼「· text/lyrics」。
export const CATEGORY_TAGS = { text: "文本", lyrics: "歌词" }

/** "text/lyrics" → "文本/歌词"；未知类目原样保留。 */
export function categoryTag(category) {
  const parts = String(category ?? "").split("/").map((p) => p.trim()).filter(Boolean)
  if (!parts.length) return ""
  const tags = parts.map((p) => CATEGORY_TAGS[p] ?? p)
  return [...new Set(tags)].join("/")
}

/** 单条模型条目：config 路径与 provider.models 路径读的是不同的字段，两套一起写。 */
export function modelEntry({ id, name, category = "", tag, family, context, output, description = "", availability, costMultiplier }) {
  const ctx = Number(context) > 0 ? Number(context) : CONTEXT_WINDOW
  // limit.output 只报上游真实给过的输出上限（R8）：num() 单一真源判型，
  // bool/数组/对象/空白串一律 null → 0（宿主按未知处理，不编上限）。
  // 上游没给输出上限的证据：context_usage_updated 事件只自报
  // usedInputTokens / contextWindowTokens / revision，/api/agui/models 的
  // metrics 是能力数组、不含输出窗口。真实给到的正数（含 32768）原样保留，
  // 不做值哨兵；agui 动态目录不再硬传 DEFAULT_MAX_TOKENS（stream-fix 移除）。
  // DEFAULT_MAX_TOKENS 常量本身保留不动（请求侧默认值语义不变）。
  const outN = num(output)
  const out = outN !== null && outN > 0 ? outN : 0
  // name 只放纯 label（调用方负责），类目走 tag，厂商走 family —— 三者互不叠加
  const tagText = typeof tag === "string" && tag ? tag : categoryTag(category)
  const familyName = typeof family === "string" && family ? family : familyOf(id)
  return {
    // ── 两条路径共用 ───────────────────────────────────────────────
    id,
    name,
    // 宿主只过滤 status === "deprecated"；上游没给就按 active
    status: availability === "deprecated" ? "deprecated" : "active",
    // 绝对价格无上游依据（上游只给 costMultiplier 倍率）：整个 cost 字段省略，
    // 不编 0 美元价（0 会被读成「免费」）；倍率走下面的 rate（R8）。
    // ⚠ 唯一被读的窗口字段名
    limit: { context: ctx, output: out },

    // ── ① config 钩子路径读的顶层平字段 ────────────────────────────
    reasoning: false,
    // ⚠ 0.2.8 修正：这里曾是 false（0.1.9 之前上游不收客户端工具时留的），
    //   后果是宿主认为「该模型不支持工具」，**根本不发 tools**，本地工具桥永远不触发
    //   ——模型只能回「我没有本机权限／桥没注册」。0.1.9 起插件自己把动作翻译成标准
    //   tool_calls，宿主侧看到的是正常工具调用，所以必须声明 true。
    tool_call: true,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },

    // ── ② provider.models 路径原样当 Model 用 ──────────────────────
    api: { id, url: `${API_BASE}/api`, npm: SDK },
    capabilities: {
      // 采样参数（temperature/top_p 等）未转发上游（openaiToAgui 不写它们）：
      // 声明 true 会让客户端以为生效。能力承诺与实际行为对齐，先声明 false；
      // 实测上游接受后再翻 true 并补转发。
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: true,
      // 五个模态键必须显式布尔：省掉 image ≠ 不支持，宿主会拿 models.dev 同名模型投票
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    variants: {},

    // ── 展示用（宿主忽略未知字段，不报错）──────────────────────────
    // ⚠ 类目进 tag、厂商进 family，**都不拼进 name**：
    //   旧版把 name 写成 "DeepSeek V4.1 Flash · text/lyrics"，GUI 里又长又难认。
    ...(category ? { category } : {}),
    ...(tagText ? { tag: tagText } : {}),
    // 契约 Model.family：GUI 按它分组；推不出厂商就不写这个字段
    ...(familyName ? { family: familyName } : {}),
    ...(description ? { description } : {}),
    ...(Number(costMultiplier) > 0 ? { rate: Number(costMultiplier) } : {}),
  }
}

/** config 钩子的静态表 */
export function staticModels() {
  const out = {}
  for (const s of STATIC_MODEL_SPECS) out[s.id] = modelEntry(s)
  for (const s of AUDIO_MODEL_SPECS) out[s.id] = audioModelEntry(s)
  return out
}

// ── 作歌模型（category = music，audio-only）─────────────────────────────────
// 走 /v1/audio/speech → AG-UI 报价/确认/轮询 → mp3（~300 积分/首）。
// ⚠ output.text 必须显式 false：宿主据此把它们踢出 chat 列表（正确行为），
//   并进音频路由（/v1/audio/speech 裸名解析）。写 true 会让用户选中后 chat 400。
export const AUDIO_MODEL_SPECS = [
  { id: "tme-standard", name: "未音", costMultiplier: 1 },
  { id: "mureka_9.5", name: "Mureka 9.5", costMultiplier: 1 },
  { id: "mureka_8", name: "Mureka 8", costMultiplier: 1 },
]
export const AUDIO_MODEL_IDS = AUDIO_MODEL_SPECS.map((s) => s.id)
export function isAudioModel(id) {
  return AUDIO_MODEL_IDS.includes(String(id ?? "").trim())
}

/** 作歌模型条目：audio-only，两条路径字段一起写（同 modelEntry 的双形状约定） */
export function audioModelEntry({ id, name, costMultiplier }) {
  return {
    id,
    name,
    status: "active",
    // 同 modelEntry（R8）：绝对价格无上游依据，省略 cost；输出上限无上游依据 → 0（未知）
    limit: { context: CONTEXT_WINDOW, output: 0 },
    reasoning: false,
    tool_call: false,
    attachment: false,
    modalities: { input: ["text"], output: ["audio"] },
    api: { id, url: `${API_BASE}/api`, npm: SDK },
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: false, image: false, audio: true, video: false, pdf: false },
      interleaved: false,
    },
    variants: {},
    category: "music",
    tag: "作歌 · 以上游报价为准（约 300 积分/首）",
    // ⚠ 与 modelEntry/familyOf 同口径 String 防御（第十四轮）：目录里一条非字符串 id
    //   的 music 条目（如数字）旧版在此抛 TypeError，loadModels 整份动态目录被打成静态兜底。
    family: String(id ?? "").startsWith("mureka") ? "Mureka" : "腾讯音乐",
    // 倍率缺省回落 1：mureka_* 上游不带 costMultiplier 时别显示 0 倍率（0.2.13）
    rate: Number(costMultiplier) > 0 ? Number(costMultiplier) : 1,
  }
}

export const ICON = "data:image/png;base64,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"
