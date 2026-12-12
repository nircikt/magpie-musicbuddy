// test-r8-polish.mjs -- R8 打磨轮永久回归（直接 import 真实源码，不是重抄表达式）。
//
// 钉三件事：
//   1. 模型条目不编造绝对价格：cost 整个字段省略（上游只给 costMultiplier 倍率，
//      0 美元价会被读成「免费」）；倍率 rate 保留。
//   2. limit.output 不编造默认值：仓库证据（context_usage_updated 事件）只自报
//      usedInputTokens/contextWindowTokens/revision，没有输出上限依据 → 未知 0。
//      真实给到的正数（含 32768）原样保留，不做值哨兵；num() 判型防 bool/数组。
//      DEFAULT_MAX_TOKENS 常量本身保留（请求侧默认值语义不动）；limit.context 保留。
//   3. 浏览器登录轮询对同一 token+accountId 的失败候选去重；accountId 后到
//      （""→有值）或换新 token 是新键，允许再试。
//   4. README：邀请进度已移出额度窗口（人数不是额度）；输出上限不再宣称 32,768；
//      邀请数据由 referral-claim 按钮手点读取/领取。
import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as C from "./src/constants.mjs"
import * as B from "./src/browser-login.mjs"
import { loadModels } from "./src/agui.mjs"

const root = dirname(fileURLToPath(import.meta.url))
const read = (p) => readFileSync(join(root, p), "utf8")

// ─── 1+2：模型条目 cost 省略 / limit.output 未知 0 / context 保留 ─────────────

test("r8: modelEntry 省略 cost（无上游绝对价依据），倍率 rate 保留", () => {
  const m = C.modelEntry({ id: "ds-v4.1-flash-official", name: "DS", costMultiplier: 0.1 })
  assert.ok(!("cost" in m), "cost 字段必须整个省略，不编 0 美元价")
  assert.equal(m.rate, 0.1, "倍率保留")
  const noRate = C.modelEntry({ id: "x", name: "X" })
  assert.ok(!("cost" in noRate))
  assert.ok(!("rate" in noRate), "没给倍率不编 rate")
})

test("r8: modelEntry limit.output 无上游依据 → 0（未知），context 保留", () => {
  const bare = C.modelEntry({ id: "x", name: "X" })
  assert.equal(bare.limit.output, 0, "缺 output 不编 32768")
  assert.equal(bare.limit.context, C.CONTEXT_WINDOW, "context 保留（实测 1,048,576）")
  // 真实给到的正数原样保留 —— 含 32768，不做值哨兵（agui 硬传由 stream-fix 移除）
  assert.equal(C.modelEntry({ id: "x", name: "X", output: 4096 }).limit.output, 4096)
  assert.equal(C.modelEntry({ id: "x", name: "X", output: 32768 }).limit.output, 32768, "显式真实 32768 必须保留")
  assert.equal(C.modelEntry({ id: "x", name: "X", output: C.DEFAULT_MAX_TOKENS }).limit.output, 32768, "不拿常量值当哨兵")
  // 请求侧默认值常量本身不动
  assert.equal(C.DEFAULT_MAX_TOKENS, 32768, "DEFAULT_MAX_TOKENS 常量保留，不改请求侧默认值语义")
})

test("r8: modelEntry output 走 num() 判型——bool/数组/对象/空白不转数字，未知 0", () => {
  for (const bad of [true, false, [4096], [], { v: 4096 }, "", "   ", null, undefined, NaN, Infinity, -5, 0]) {
    assert.equal(C.modelEntry({ id: "x", name: "X", output: bad }).limit.output, 0,
      `output=${JSON.stringify(bad) ?? String(bad)} 不得编成上限`)
  }
  // 非空白数字串与有限正数同口径保留（num 单一真源）
  assert.equal(C.modelEntry({ id: "x", name: "X", output: "4096" }).limit.output, 4096)
})

test("r8: 静态表不传 output 硬默认；源码无 DEFAULT_MAX_TOKENS 值哨兵", () => {
  for (const s of C.STATIC_MODEL_SPECS) {
    assert.ok(!("output" in s), `静态 spec ${s.id} 不得硬传 output 默认值`)
  }
  const src = read("src/constants.mjs")
  assert.ok(!src.includes("!== DEFAULT_MAX_TOKENS"), "值哨兵必须移除（真实 32768 要保留）")
  assert.ok(src.includes("num(output)"), "output 判型必须走 num() 单一真源")
})

test("r8: audioModelEntry 省略 cost，limit.output 0，context 保留，rate 缺省回落 1", () => {
  const a = C.audioModelEntry({ id: "mureka_8", name: "Mureka 8" })
  assert.ok(!("cost" in a), "作歌条目同样不编绝对价")
  assert.equal(a.limit.output, 0)
  assert.equal(a.limit.context, C.CONTEXT_WINDOW)
  assert.equal(a.rate, 1, "倍率缺省回落 1 的旧行为保留")
  assert.equal(C.audioModelEntry({ id: "mureka_8", name: "Mureka 8", costMultiplier: 2 }).rate, 2)
})

test("r8: staticModels() 全表无 cost、output 0、context 保留", () => {
  for (const [id, m] of Object.entries(C.staticModels())) {
    assert.ok(!("cost" in m), `${id} 不得带编造的 cost`)
    assert.equal(m.limit.output, 0, `${id} output 应为未知 0`)
    assert.equal(m.limit.context, C.CONTEXT_WINDOW, `${id} context 保留`)
  }
})

test("r8: 动态目录（真实 loadModels）同样无 cost；output 随 stream-fix 收口到 0", async () => {
  const doc = {
    code: "0",
    models: [
      { id: "ds-v4.1-flash-official", label: "DS", category: "text", costMultiplier: 0.1 },
      { id: "versea", label: "词海", category: "lyrics", costMultiplier: 0.1 },
      { id: "tme-standard", label: "未音", category: "music", costMultiplier: 1 },
    ],
  }
  const fetchImpl = async () => new Response(JSON.stringify(doc), { status: 200, headers: { "content-type": "application/json" } })
  const models = await loadModels("tok", "5491001", fetchImpl)
  // stream-fix 去掉 agui 动态硬传 output: DEFAULT_MAX_TOKENS 之前，32768 只能来自
  // 那一处硬传（modelEntry 自身已不编默认值）；落地后上游没给 output → 必须是 0。
  const hardPass = /output:\s*DEFAULT_MAX_TOKENS/.test(read("src/agui.mjs"))
  for (const id of ["ds-v4.1-flash-official", "versea", "tme-standard"]) {
    const m = models[id]
    assert.ok(m, `${id} 应在目录里`)
    assert.ok(!("cost" in m), `${id} 动态条目不得带编造的 cost`)
    // 作歌条目 audioModelEntry 恒 0；文本条目在 stream-fix 前吃 agui 硬传的 32768
    const expectOut = id === "tme-standard" ? 0 : hardPass ? 32768 : 0
    assert.equal(m.limit.output, expectOut, `${id} 动态条目 output（stream-fix ${hardPass ? "未落地" : "已落地"}）`)
    assert.equal(m.limit.context, C.CONTEXT_WINDOW, `${id} context 保留`)
  }
  assert.equal(models["ds-v4.1-flash-official"].rate, 0.1, "动态倍率保留")
})

// ─── 3：浏览器登录失败候选去重 ────────────────────────────────────────────────

test("r8: captureCandidateKey 同 token+accountId 同键；accountId 后到/新 token 新键", () => {
  const k = B.captureCandidateKey("tokA", "5491001")
  assert.equal(k, B.captureCandidateKey("tokA", "5491001"), "同候选同键")
  assert.notEqual(k, B.captureCandidateKey("tokA", ""), "accountId 未到是另一个候选")
  assert.notEqual(B.captureCandidateKey("tokA", ""), k, "accountId 后到（''→有值）必须可再试")
  assert.notEqual(k, B.captureCandidateKey("tokB", "5491001"), "新 token 必须可再试")
  assert.notEqual(k, B.captureCandidateKey("tokA", "5491002"), "换账号必须可再试")
  // 分隔符防拼接碰撞：token 尾段 + accountId 头段不得拼出同键
  assert.notEqual(B.captureCandidateKey("tokA5", "491001"), B.captureCandidateKey("tokA", "5491001"))
  // 判型防御：null/undefined 不抛
  assert.equal(B.captureCandidateKey(null, undefined), B.captureCandidateKey("", ""))
})

test("r8: 失败候选去重语义（真实键函数 + Set，模拟轮询序列）", () => {
  const failed = new Set()
  const tried = []
  // 与 browserTokenLogin 循环同判定：键已在失败集里就跳过，否则试一次并记失败
  const poll = (token, accountId) => {
    const key = B.captureCandidateKey(token, accountId)
    if (failed.has(key)) return false
    tried.push([token, accountId])
    failed.add(key) // onCapture 返回非 done
    return true
  }
  assert.equal(poll("tokA", ""), true, "首次捕获（accountId 未到）试一次")
  assert.equal(poll("tokA", ""), false, "同一死值不重试")
  assert.equal(poll("tokA", ""), false, "同一死值不重试（第三轮）")
  assert.equal(poll("tokA", "5491001"), true, "accountId 后到 → 新候选再试")
  assert.equal(poll("tokA", "5491001"), false, "带 accountId 的死值也不重试")
  assert.equal(poll("tokB", "5491001"), true, "换新 token → 再试")
  assert.deepEqual(tried, [["tokA", ""], ["tokA", "5491001"], ["tokB", "5491001"]])
})

test("r8: 源码接线——onCapture 被失败候选闸门包住，失败后才记键", () => {
  const src = read("src/browser-login.mjs")
  assert.ok(src.includes("const failedCandidates = new Set()"), "轮询前必须建失败候选集")
  const guard = src.indexOf("if (!failedCandidates.has(candidate))")
  const capture = src.indexOf("await onCapture?.({ token, accountId, href })")
  const add = src.indexOf("failedCandidates.add(candidate)")
  const doneCheck = src.indexOf("if (r?.done)")
  assert.ok(guard >= 0 && capture > guard, "onCapture 必须在去重闸门之内")
  assert.ok(add > capture && add > doneCheck, "失败记键必须在 onCapture 与 done 判定之后（成功不记键）")
  assert.ok(src.includes("captureCandidateKey(token, accountId)"), "键必须同时含 token 与 accountId")
})

// ─── 4：源码/文档回归 ────────────────────────────────────────────────────────

test("r8: constants.mjs 不再含编造的 cost 字面量", () => {
  const src = read("src/constants.mjs")
  assert.ok(!src.includes("cost: { input: 0"), "全 0 绝对价字面量必须消失")
})

test("r8: README 不再宣称输出上限 32,768；邀请进度移出窗口；referral-claim 手点读取", () => {
  const readme = read("README.md")
  assert.ok(!readme.includes("输出上限 32,768"), "无上游依据的输出上限不得再宣称")
  assert.ok(!/窗口：[^。\n]*邀请进度/.test(readme), "邀请进度不得再列进窗口枚举")
  assert.ok(readme.includes("邀请进度**不在窗口里**"), "必须明说邀请进度不在窗口")
  assert.ok(readme.includes("referral-claim"), "邀请奖励按钮仍要在文档里")
  assert.ok(readme.includes("手点"), "按钮仅手点触发的语义保留")
})