// 官网其余能力的只读洞察 + 用户手点型奖励领取（0.2.0）
//
// 端点来源：2026-12-09 官网 main bundle 全量字面量提取（见 CHANGELOG 0.2.0）。
// 原则：**只读 GET 做展示；写操作（claim）只在用户点卡片按钮时触发**，
// 不做自动轮询/自动绑定 —— 链式互绑与定时 claim 是风控/封号最敏感面。
import { API_BASE, CAMPAIGN_KEY, P_REFERRAL_OVERVIEW, num } from "./constants.mjs"
import { mbFetch, mbHeaders, parseMb } from "./credential.mjs"
import { guardReadOnlyWaf, wafCooldownRemaining, wafMessage } from "./waf.mjs"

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
// 0.2.39：只读面 WAF 守卫（与 agui.loadModels 同口径）——冷却期内**不打上游**直接说人话；
// 响应命中风控页则记冷却并抛错。旧版绕过 WAF 判定：风控页只报通用「code 」错误且不记账，
// 宿主周期刷新额度卡（失败 TTL 仅 5s）会持续撞风控，正是 waf.mjs 要打断的恶性循环。
const get = async (path, { token, accountId, signal, query = "", fetchImpl }) => {
  const cooling = wafCooldownRemaining()
  if (cooling > 0) throw new Error(wafMessage(cooling))
  const res = await mbFetch(fetchImpl)(`${API_BASE}${path}${query}`, {
    headers: mbHeaders(token, accountId),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  })
  const wafMs = await guardReadOnlyWaf(res)
  if (wafMs > 0) throw new Error(wafMessage(wafMs))
  return parseMb(res)
}
const post = async (path, body, { token, accountId, signal, fetchImpl }) => {
  const cooling = wafCooldownRemaining()
  if (cooling > 0) throw new Error(wafMessage(cooling))
  const res = await mbFetch(fetchImpl)(`${API_BASE}${path}`, {
    method: "POST",
    headers: mbHeaders(token, accountId),
    body: JSON.stringify(body ?? {}),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  })
  const wafMs = await guardReadOnlyWaf(res)
  if (wafMs > 0) throw new Error(wafMessage(wafMs))
  return parseMb(res)
}

/** 可选第二参数 fetchImpl 优先于 ctx.fetchImpl；都没有则走 globalThis 注入链。单参调用完全兼容。 */
const withFetch = (ctx, fetchImpl) => ({ ...ctx, fetchImpl: fetchImpl ?? ctx?.fetchImpl })

// 数值归一用 constants.num 单一真源（0.2.39 移除自持副本，防口径再分叉）：
// 只认有限 number 与非空白数字串；null/布尔/数组/对象/空白串一律 null（= 上游没给值，
// 隐藏/不报数），不得经 Number(null)=0 / Number(false)=0 / Number([])=0 编造数字。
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
    // 0.2.39：条目限 20、类目名 clip、数值用归一后的 num 值 —— 上游类目映射可任意大、
    // 键可任意长、值可为超长数字串，卡片文本必须有界（与 toolPrices 同族防御）。
    const parts = Object.entries(d)
      .filter(([, v]) => num(v) !== null && num(v) > 0)
      .slice(0, 20)
      .map(([k, v]) => `${clip(k, 40)} ${num(v)}`)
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
    // 0.2.39：每条 name/price 都 clip/归一 —— name 可为任意长串或对象，price 可为布尔/
    // 数组/超长数字串，旧版原样内插会让卡片文本无界、甚至编造「true 积分」。
    // price 取第一个有效 num（0 是合法免费价，?? 不跳 0）；取不到显示「?」不编造。
    return arr.slice(0, 20).map((t) => {
      const name = clip(t?.toolName ?? t?.name ?? t?.tool_code ?? "?", 60)
      const price = num(t?.pointCost) ?? num(t?.points) ?? num(t?.price)
      return `· ${name}：${price === null ? "?" : price} 积分`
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
  // 0.2.40（R5-5）：inviteCode 上游可控，clip + 判型 —— 旧版原样内插可被 50K 长串 /
  // 对象（[object Object]）无界进卡片。非字符串/数字一律当「已领过」分支。
  const rawCode = code?.doc?.data?.inviteCode
  const myCode = (typeof rawCode === "string" || typeof rawCode === "number") ? clip(String(rawCode), 60) : ""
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