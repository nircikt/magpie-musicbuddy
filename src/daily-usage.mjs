// 每日消耗窗口 —— 把「今天用掉多少 / 每天发多少」做成额度卡上的进度条
//
// 为什么要它：平台上每日登录发 1000 积分（/api/points/reward-rules 的 DAILY_LOGIN，
// 有效期 1 天），但卡片只显示余额，用户看不出今天用了多少、还剩多少当日额度。
//
// ⚠ 事实边界：
//   · `/api/points/consumptions` **不支持日期筛选参数**（实测 startDate / startTime 都被忽略），
//     只能翻页自己按 occurredTime 过滤。
//   · pageSize 上限 100（传 200 返回 0 条）。
//   · occurredTime 是厂商本地时间字符串（"2026-12-08 23:03:51"），不带时区。
//
// 所以这个模块只做一件事：取第一页、按今天过滤、求和。今天超过 100 条时标 truncated，
// 不假装知道完整数字。

import { API_BASE, P_POINTS_CONSUMPTIONS, SUCCESS_BIZ_CODES, num } from "./constants.mjs"
import { mbFetch, mbHeaders } from "./credential.mjs"
import { guardReadOnlyWaf, wafCooldownRemaining } from "./waf.mjs"
import { readJsonBounded } from "./body.mjs"

const PAGE_MOST = 100

/** 厂商时间字符串 → 是否是今天。
 *  ⚠ 日界必须按**北京时间**（厂商 occurredTime 是北京本地时间，checkin/insights 同口径）。
 *  第七轮实证：按本机 getFullYear/getMonth/getDate 判断时，UTC 机器在北京 00:00–08:00
 *  之间会把「今天」算成昨天（漏记今日消耗），UTC+9 以东机器则反向提前计日 ——
 *  与签到的 Asia/Shanghai 日界不一致。中国无夏令时，+8h 后取 UTC 日期即北京日期。
 *  第九轮防御性硬化：现网格式是 "YYYY-MM-DD HH:mm:ss" 北京本地串（行为不变）；
 *  若上游哪天改发带显式时区的 ISO 变体（Z / ±HH:MM 偏移），按瞬时换算到北京日再比，
 *  不再拿 UTC 日期前缀误判（第八轮探针："2026-12-10T17:30:00Z" 是北京今天却判 false）。
 *  导出仅供测试：日界口径回归。 */
export function isToday(occurredTime, now = new Date()) {
  const s = String(occurredTime ?? "").trim()
  if (s.length < 10) return false
  const bjDay = (d) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10)
  // 带显式时区（Z / ±HH:MM / ±HHMM）⇒ 按瞬时换算北京日；解析失败保守判 false
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = Date.parse(s)
    return Number.isFinite(t) && bjDay(new Date(t)) === bjDay(now)
  }
  // 无时区串（现网格式 / 纯日期 / T 分隔无偏移）：厂商本地即北京，日期前缀就是北京日
  return s.startsWith(bjDay(now))
}

/**
 * 今日消耗合计。
 * @returns {Promise<{spent:number, count:number, truncated:boolean}|null>} null = 读不到
 */
export async function todayConsumption(token, accountId, { fetchImpl, signal, maxPages = 5 } = {}) {
  // 缺省走宿主注入 fetch（globalThis.__mbFetchImpl），显式 fetchImpl 优先（K6/M8）
  const doFetch = mbFetch(fetchImpl)
  const head = (page) => `${API_BASE}${P_POINTS_CONSUMPTIONS}?page=${page}&pageSize=${PAGE_MOST}`
  const headers = mbHeaders(token, accountId)

  let spent = 0
  let count = 0
  let hitOlder = false   // 翻到了非今天的记录，说明今天已经数完
  let pages = 0

  for (let page = 1; page <= maxPages; page++) {
    // 0.2.39：WAF 冷却期内不打上游 —— 宿主周期刷新额度卡（失败 TTL 仅 5s），
    // 冷却期里继续请求只会持续撞风控。首页撞冷却 ⇒ 整体读不到（null，退回钱包型窗口）。
    if (wafCooldownRemaining() > 0) { if (page === 1) return null; break }
    let doc
    try {
      const res = await doFetch(head(page), {
        headers,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      })
      // 0.2.39：只读面 WAF 守卫（与 agui.loadModels 同口径）——风控页记冷却并按读不到处理，
      // 不再走 res.json() 失败那条「不记账」的 catch（旧版持续撞风控的根源之一）。
      const wafMs = await guardReadOnlyWaf(res)
      if (wafMs > 0) { if (page === 1) return null; break }
      // 0.2.45：有界读（X1）—— 翻页响应挂死时旧版 res.json() 会永久挂住整条 usage
      doc = (await readJsonBounded(res, { idleMs: 10_000, maxBytes: 2 * 1024 * 1024 })).doc
    } catch {
      // 第一页就失败 ⇒ 整体读不到；后续页失败 ⇒ 用已经数到的
      if (page === 1) return null
      break
    }
    // 0.2.38：与 parseMb / chat 同口径的成功码白名单（单一真源）。旧版硬编码 code!=="0"，
    // 上游回 "200"/"success"/"ok" 或 {success:true} 无 code 时首页被判失败 ⇒ null ⇒
    // 今日消耗进度条整条消失、退回钱包型（0.2.37 只修了 parseMb，漏了这个第三处只读调用点）。
    // 空信封 {} 仍不算成功（没有数据，不编造「今日 0」）。
    const code = String(doc?.code ?? "")
    const ok = doc?.ok === true || doc?.success === true || (code !== "" && SUCCESS_BIZ_CODES.has(code))
    if (!ok) { if (page === 1) return null; break }

    const items = doc?.data?.items
    // 畸形页（items 非数组）：首页当读不到（与 code 非 0 同口径，不编造「今日 0」）；
    // 后续页保留已数到的，但 hitOlder 保持 false ⇒ truncated=true，不谎报完整（第十三轮）。
    if (!Array.isArray(items)) { if (page === 1) return null; break }
    if (!items.length) { hitOlder = true; break }
    pages = page

    for (const i of items) {
      // 畸形空洞（null/非对象）跳过、不当日界：一个空洞不该让今日合计提前收口
      // 还谎报 truncated=false（第十三轮实证 [今天,null,今天] 只数到第一条）。
      if (!i || typeof i !== "object") continue
      // 第二十轮：畸形 occurredTime（缺失/短/非日期形）当空洞跳过，不当日界收口——
      //   与第十三轮 null/非对象洞同口径。旧版把坏时间当「翻到旧记录」⇒ hitOlder=true
      //   提前收口，漏计其后的今日条还谎报 truncated=false（违背本模块「不假装知道完整
      //   数字」契约）。只有看起来是日期（YYYY-MM-DD 前缀，覆盖现网本地串与 ISO 变体）
      //   的旧记录才是真日界。
      const occurred = String(i?.occurredTime ?? "").trim()
      if (occurred.length < 10 || !/^\d{4}-\d{2}-\d{2}/.test(occurred)) continue
      if (!isToday(occurred)) { hitOlder = true; break }
      // ⚠ 只算 DEDUCTION（扣分）。这个列表里混着 GRANT（赠送，如首次登录 +10000），
      //   之前用 Math.abs 一律累加，把一个刚登录的新账号算成「今日消耗 9998」——
      //   用户看到的是一个根本不存在的高消耗。
      const kind = String(i?.entryType ?? "").toUpperCase()
      // 畸形分值跳过：null/缺失不算 0 分扣分条，NaN 不得污染整页合计
      // （窗口侧 ||0 会把 NaN 静默显示成 0 消耗，第十三轮实证）。
      // 0.2.39：改用共享 num 严格归一 —— Number(true)=1、Number([-5])=-5、Number(" ")=0
      // 会把布尔/数组/空白串编造成扣分条；只认有限 number 与非空白数字串。
      const delta = num(i?.pointDelta)
      if (delta === null) continue
      if (kind === "DEDUCTION" || (kind === "" && delta < 0)) {
        spent += Math.abs(delta)
        count++
      }
    }
    if (hitOlder) break
    if (items.length < PAGE_MOST) { hitOlder = true; break }
  }

  // 0.2.37：区分两种「读不全」——
  //   truncated：翻满 maxPages 仍未到日界，可能还有更多（真·超过 500 条）
  //   partial：翻页中途失败/畸形页中断，已读到的数字偏小（不是 500 条，是没读完）
  // 旧版一律 truncated=true，文案宣称「今日超过 500 条」——数字与原因双错。
  const truncated = pages === maxPages && !hitOlder
  const partial = !hitOlder && pages < maxPages
  return { spent, count, pages, truncated, partial }
}

// dailyGrant 已删（0.2.13）：全仓库零引用的死代码。每日发放事实见文件头注释；
// 窗口分母用「今天起始余额」，本来就不需要它。

/**
 * 构造「今日消耗 / 今日起始池」窗口 —— 就是图里那种 `消耗 X / Y · 剩余 N%`。
 *
 * 分母取 **今天的起始余额 = 当前余额 + 今日已消耗**，不是「每日发放 1000」。
 * 因为实测：每日发放 1000 只是每天送的分，用户实际是从累计余额里扣，
 * 拿 1000 当分母会出现「已用 180%」这种没意义的数。
 *
 * 形状是数量型（amount + limit + used）：契约里这是唯一能画出进度条的写法，
 * 且 used 同时是智能路由的排序输入。
 *
 * @returns 窗口对象；算不出（没余额或没消耗数据）时返回 null，调用方改用钱包型
 */
export function dailyUsageWindow({ spent, balance, truncated, partial }) {
  // 0.2.39：严格 num（constants 共享单一真源）—— Number(null)=0、Number(false)=0、
  // Number([])=0、Number(" ")=0 会把「上游没给余额」编造成「余额 0」画假进度条；
  // 余额取不到 ⇒ null，调用方退回钱包型。数字串（"990"）仍认。
  const amount = num(spent)
  const left = num(balance)
  if (amount === null || left === null || left < 0) return null
  const used = Math.max(0, amount)
  if (used === 0 && left === 0) return null

  const limit = used + left
  if (!(limit > 0)) return null

  // 0.2.44：纠正 0.2.43 对宿主契约的误判 —— magpie 0.1.5560 的 `windows[].used`
  // 实测是「已用百分比数值」，不是 0..1 ratio：Marvis 主窗口 used=83.88 表示
  // 8,388,403 / 10,000,000（83.88%），宿主二进制说明也是 “% is how much of a window is used”。
  // 0.2.43 传 0.0829 ⇒ 宿主当成 0.0829%，路由页进度条几乎不动。
  const usedPct = Math.round((used / limit) * 10000) / 100
  const leftPct = Math.round((left / limit) * 1000) / 10
  const note = truncated ? "（今日超过 500 条，按前 500 条计）" : partial ? "（今日流水未读全，数字偏小）" : ""
  return {
    name: "今日消耗",
    used: usedPct,
    amount: used,
    limit,
    unit: "积分",
    display: `${used} / ${limit} · 剩余 ${leftPct}%${note}`,
  }
}
