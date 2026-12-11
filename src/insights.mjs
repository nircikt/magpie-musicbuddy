// 官网其余能力的只读洞察 + 用户手点型奖励领取（0.2.0）
//
// 端点来源：2026-12-09 官网 main bundle 全量字面量提取（见 CHANGELOG 0.2.0）。
// 原则：**只读 GET 做展示；写操作（claim）只在用户点卡片按钮时触发**，
// 不做自动轮询/自动绑定 —— 链式互绑与定时 claim 是风控/封号最敏感面。
import { API_BASE, CAMPAIGN_KEY, P_REFERRAL_OVERVIEW } from "./constants.mjs"
import { mbFetch, mbHeaders, parseMb } from "./credential.mjs"

export const P_HOTSPOT_EVENTS = "/api/hotspot-events"
export const P_HOTSPOT_COUNT = "/api/hotspot-events/available-count"
export const P_PROMPT_TEMPLATES = "/api/inspiration-center/prompt-templates"
export const P_DATA_OVERVIEW = "/api/business-analysis/data-overview"
export const P_PROMOTION_OVERVIEW = "/api/business-analysis/promotion-overview"
export const P_MESSAGES_UNREAD = "/api/messages/realtime-unread"
export const P_MESSAGES_LATEST = "/api/messages/latest"
export const P_TOOL_PRICE = "/api/points/tools/price"
export const P_REFERRAL_CLAIM_CODE = "/api/referral/code/claim"
export const P_REFERRAL_CLAIM_MILESTONE = "/api/referral/milestone/claim"

// 缺省走宿主注入 fetch（globalThis.__mbFetchImpl），显式注入优先（K6/M8）；
// 宿主调用点只传 {token, accountId, signal}，不改也生效。
const get = async (path, { token, accountId, signal, query = "", fetchImpl }) => {
  const res = await mbFetch(fetchImpl)(`${API_BASE}${path}${query}`, {
    headers: mbHeaders(token, accountId),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  })
  return parseMb(res)
}
const post = async (path, body, { token, accountId, signal, fetchImpl }) => {
  const res = await mbFetch(fetchImpl)(`${API_BASE}${path}`, {
    method: "POST",
    headers: mbHeaders(token, accountId),
    body: JSON.stringify(body ?? {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  })
  return parseMb(res)
}

/** 可选第二参数 fetchImpl 优先于 ctx.fetchImpl；都没有则走 globalThis 注入链。单参调用完全兼容。 */
const withFetch = (ctx, fetchImpl) => ({ ...ctx, fetchImpl: fetchImpl ?? ctx?.fetchImpl })

// null/undefined/空串 = 上游没给值 ⇒ null（隐藏窗口/不报数），不得经 Number(null)=0
// 编造「邀请 0 / 热点 0」（第十三轮）；真 0 仍原样返回。
// 第十六轮补同类残余：布尔/数组/对象/空白串也不是数值——Number(false)=0、Number([])=0、
// Number(" ")=0 会把「上游没给值」编造成「邀请 0 / 热点 0 个 / 未读 true」。只认数字与
// 非空白数字串，其余一律 null。
const num = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && v.trim() !== "") { const n = Number(v); return Number.isFinite(n) ? n : null }
  return null
}
const clip = (s, n = 600) => String(s ?? "").slice(0, n)

/** 邀请进度（只读）。形状实测自对方插件：data.{invitedCount, campaign.inviteLimit, inviteCode, canClaimMilestone} */
export async function referralProgress(ctx, fetchImpl) {
  const { doc, ok } = await get(P_REFERRAL_OVERVIEW, { ...withFetch(ctx, fetchImpl), query: `?campaignKey=${CAMPAIGN_KEY}` })
  if (!ok) return null
  const d = doc?.data ?? {}
  const invited = num(d.invitedCount)
  const limit = num(d?.campaign?.inviteLimit)
  if (invited === null) return null
  return {
    invited,
    limit,
    code: String(d.inviteCode ?? ""),
    canClaimMilestone: d.canClaimMilestone === true,
    display: limit ? `邀请 ${invited} / ${limit}` : `邀请 ${invited}`,
  }
}

/** 热点选题：当月热点事件 + 可用数 + prompt 模板（全只读） */
export async function hotspotTopics(ctx, fetchImpl) {
  // 月份按北京时间取（UTC 会在月初 8 点前取错月，L9）
  const month = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }).slice(0, 7)
  const lines = []
  const ev = await get(P_HOTSPOT_EVENTS, { ...withFetch(ctx, fetchImpl), query: `?month=${month}` })
  if (ev.ok) {
    const list = ev.doc?.data?.events ?? ev.doc?.data?.list ?? ev.doc?.data ?? []
    const arr = Array.isArray(list) ? list : []
    for (const e of arr.slice(0, 8)) {
      const title = e?.title ?? e?.name ?? e?.event_name ?? ""
      const word = e?.hot_word ?? e?.keyword ?? ""
      if (title || word) lines.push(`· ${clip(title || word, 60)}${word && title ? `（${clip(word, 30)}）` : ""}`)
    }
    if (!lines.length) lines.push(`· 原始数据：${clip(JSON.stringify(ev.doc?.data ?? {}), 300)}`)
  } else lines.push(`· 热点读取失败（code ${ev.code ?? "?"}）`)
  const cnt = await get(P_HOTSPOT_COUNT, withFetch(ctx, fetchImpl))
  if (cnt.ok) {
    const n = num(cnt.doc?.data?.availableCount ?? cnt.doc?.data?.count ?? cnt.doc?.data)
    if (n !== null) lines.unshift(`本月可用热点 ${n} 个`)
  }
  const tpl = await get(P_PROMPT_TEMPLATES, withFetch(ctx, fetchImpl))
  if (tpl.ok) {
    const list = tpl.doc?.data?.templates ?? tpl.doc?.data?.list ?? tpl.doc?.data ?? []
    const arr = Array.isArray(list) ? list : []
    const texts = arr.slice(0, 3).map((t) => clip(t?.templateText ?? t?.text ?? "", 80)).filter(Boolean)
    if (texts.length) lines.push(`创作模板：${texts.join(" / ")}`)
  }
  return lines.join("\n")
}

/** 作品数据大盘 + 推广阶段（只读） */
export async function worksOverview(ctx, fetchImpl) {
  const lines = []
  const a = await get(P_DATA_OVERVIEW, withFetch(ctx, fetchImpl))
  if (a.ok) lines.push(`数据大盘：${clip(JSON.stringify(a.doc?.data ?? {}), 400)}`)
  else lines.push(`数据大盘读取失败（code ${a.code ?? "?"}）`)
  const b = await get(P_PROMOTION_OVERVIEW, withFetch(ctx, fetchImpl))
  if (b.ok) lines.push(`推广概览：${clip(JSON.stringify(b.doc?.data ?? {}), 400)}`)
  return lines.join("\n")
}

/** 消息中心未读（rewards 类 = 积分/奖励到账通知） */
export async function messagesDigest(ctx, fetchImpl) {
  const u = await get(P_MESSAGES_UNREAD, withFetch(ctx, fetchImpl))
  const lines = []
  if (u.ok) {
    // data 必须是普通对象（未读类目→数量映射）。字符串/数组会被 Object.entries 拆成
    // 索引键，把 "123" 编造成「未读：0 1，1 2，2 3」、[5] 编造成「未读：0 5」（第十六轮）。
    const raw = u.doc?.data
    const d = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
    const parts = Object.entries(d)
      .filter(([, v]) => num(v) !== null && num(v) > 0)
      .map(([k, v]) => `${k} ${v}`)
    lines.push(parts.length ? `未读：${parts.join("，")}` : "没有未读消息")
  } else lines.push(`未读读取失败（code ${u.code ?? "?"}）`)
  const l = await get(P_MESSAGES_LATEST, withFetch(ctx, fetchImpl))
  if (l.ok) {
    const list = l.doc?.data?.messages ?? l.doc?.data?.list ?? l.doc?.data ?? []
    const arr = Array.isArray(list) ? list : []
    for (const m of arr.slice(0, 5)) {
      const title = m?.title ?? m?.content ?? ""
      if (title) lines.push(`· ${clip(title, 80)}`)
    }
  }
  return lines.join("\n")
}

/** AI 工具积分价目表（只读 GET） */
export async function toolPrices(ctx, fetchImpl) {
  const { doc, ok, code } = await get(P_TOOL_PRICE, withFetch(ctx, fetchImpl))
  if (!ok) return `价目读取失败（code ${code ?? "?"}）`
  const d = doc?.data ?? {}
  const arr = Array.isArray(d) ? d : (d.tools ?? d.list ?? d.prices ?? [])
  if (Array.isArray(arr) && arr.length) {
    return arr.slice(0, 20).map((t) => {
      const name = t?.toolName ?? t?.name ?? t?.tool_code ?? "?"
      const price = t?.pointCost ?? t?.points ?? t?.price ?? "?"
      return `· ${name}：${price} 积分`
    }).join("\n")
  }
  return clip(JSON.stringify(d), 500)
}

/**
 * 领邀请奖励（**仅用户点按钮时调用**）：领自己的邀请码 + 里程碑兑换。
 * 不做 bind（不可逆 + 名额扣减 + 批量特征），不做自动轮询。
 */
export async function claimReferralRewards(ctx, fetchImpl) {
  const lines = []
  const code = await post(P_REFERRAL_CLAIM_CODE, { campaignKey: CAMPAIGN_KEY }, withFetch(ctx, fetchImpl))
  const myCode = code?.doc?.data?.inviteCode
  if (code.ok && myCode) lines.push(`你的邀请码：${myCode}`)
  else if (code.ok) lines.push("邀请码：已领过或活动未开放")
  else lines.push(`领码失败（code ${code.code ?? "?"}）`)
  const ms = await post(P_REFERRAL_CLAIM_MILESTONE, { campaignKey: CAMPAIGN_KEY }, withFetch(ctx, fetchImpl))
  const d = ms?.doc?.data ?? {}
  if (ms.ok && d.rewardStage === "MILESTONE") {
    // 0.2.38：上游没报数额时不许 `?? 0` 拼成「+0 积分」（编造数字，V3 同族）。
    // 兑换成功是事实，数额未知就如实说未知。
    const amt = num(d.pointsAmount)
    const promo = num(d.promotionAmount)
    lines.push(`里程碑兑换成功：${amt !== null ? `+${amt} 积分` : "积分已到账（上游未报数额）"}${promo ? `，激励金 ${promo}` : ""}`)
  } else if (ms.ok) lines.push("里程碑：暂不可兑换")
  else lines.push(`里程碑兑换失败（code ${ms.code ?? "?"}）`)
  return lines.join("\n")
}