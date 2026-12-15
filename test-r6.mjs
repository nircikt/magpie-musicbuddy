// 第六轮（0.2.41）上下文理解回归 —— BUG #468：工具结果在「用户追问」轮被历史回放丢弃。
// 全 mock、零真实上游、零扣费。
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { historyTranscript, openaiToAgui } from "./src/agui.mjs"
import { MAX_TOOL_RESULT_CHARS, MAX_FORWARDED_USER_CHARS, CONTEXT_REPLAY_MAX_CHARS } from "./src/constants.mjs"

const U = (content) => ({ role: "user", content })
const A = (content) => ({ role: "assistant", content })
const T = (name, content, id = "c1") => ({ role: "tool", tool_call_id: id, name, content })
const CALLS = (...names) => ({
  role: "assistant", content: null,
  tool_calls: names.map((n, i) => ({ id: `c${i + 1}`, type: "function", function: { name: n, arguments: "{}" } })),
})
const contentOf = (body) => String(body.messages[0]?.content ?? "")

// ─── 核心：user → tool_calls → tool×N → user 追问，工具输出必须进回放 ─────────
test("r6 #468: 用户追问轮的新 thread 回放必须带上此前工具结果", () => {
  const messages = [U("查两个值"), CALLS("pwsh", "pwsh"), T("pwsh", "第一个值=11111", "c1"), T("pwsh", "第二个值=22222", "c2"), U("第二个值是多少？")]
  const body = openaiToAgui({ messages }, "th-r6", "m", { fresh: true })
  const c = contentOf(body)
  assert.match(c, /11111/, "第一条工具结果不得丢")
  assert.match(c, /22222/, "第二条工具结果不得丢（旧版整体丢弃 ⇒ 模型说看不到）")
  assert.match(c, /第二个值是多少？/, "当前用户消息仍在末尾")
  assert.ok(c.indexOf("22222") < c.indexOf("第二个值是多少？"), "历史在前、当前消息在后")
})

test("r6 #468: historyTranscript 直接产出工具行（带工具名）", () => {
  const messages = [U("q"), CALLS("pwsh"), T("pwsh", "结果=42"), U("追问")]
  const t = historyTranscript(messages, 4, 6000)
  assert.match(t, /工具pwsh 返回：结果=42/)
  assert.match(t, /用户：q/)
})

test("r6 #468: 无 name 的工具结果也入账（不退化成空）", () => {
  const t = historyTranscript([{ role: "tool", content: "裸结果=7" }], 1, 6000)
  assert.match(t, /工具返回：裸结果=7/)
})

test("r6 #468: 单条工具结果受 MAX_TOOL_RESULT_CHARS 约束", () => {
  const huge = "x".repeat(MAX_TOOL_RESULT_CHARS * 3)
  const t = historyTranscript([T("pwsh", huge)], 1, CONTEXT_REPLAY_MAX_CHARS)
  assert.ok(t.length <= MAX_TOOL_RESULT_CHARS + 40, `单条应被截断，实际 ${t.length}`)
})

test("r6 #468: 工具结果超预算时尾优先（保最新那条）", () => {
  const messages = [U("q")]
  for (let i = 0; i < 12; i++) messages.push(T("pwsh", `R${i} ` + "y".repeat(900), `c${i}`))
  const t = historyTranscript(messages, messages.length, 2000)
  assert.match(t, /R11/, "最新工具结果必须保留")
  assert.match(t, /更早的记录已省略/, "超预算必须标注省略")
  assert.ok(t.length <= 2000)
})

test("r6 #468: 空工具结果不产生空行", () => {
  const t = historyTranscript([U("q"), T("pwsh", "   "), U("追问")], 3, 6000)
  assert.ok(!/工具pwsh 返回：\s*$/m.test(t), "空结果不得入回放")
})

// Cached upstream threads do not replace the client's conversation history.
test("r6 #468: 当前轮就是工具结果轮时，行为与旧版一致（不重复灌历史工具）", () => {
  const messages = [U("查两个值"), CALLS("pwsh", "pwsh"), T("pwsh", "第一个值=11111", "c1"), T("pwsh", "第二个值=22222", "c2")]
  const c = contentOf(openaiToAgui({ messages }, "th-r6b", "m", { fresh: true }))
  assert.match(c, /【当前消息】/)
  assert.match(c, /22222/)
  assert.ok(c.length <= MAX_FORWARDED_USER_CHARS)
})

test("r6 #468: cached threads still replay client history", () => {
  const messages = [U("q"), CALLS("pwsh"), T("pwsh", "结果=42"), U("追问")]
  const c = contentOf(openaiToAgui({ messages }, "th-r6c", "m", { fresh: false }))
  assert.ok(c.includes("本对话此前的记录"))
  assert.ok(c.includes("结果=42"))
  assert.ok(c.endsWith("【当前消息】\n追问"))
})

test("r6 #468: system 与 reminder 仍不进回放", () => {
  const messages = [
    { role: "system", content: "工程规则" },
    U("<system-reminder>激活指令</system-reminder>"),
    U("Time sampled while preparing turn 1: 2026-12-12"),
    T("pwsh", "结果=42"),
    U("真问题"),
  ]
  const t = historyTranscript(messages, 4, 6000)
  assert.ok(!t.includes("工程规则"))
  assert.ok(!t.includes("system-reminder"))
  assert.ok(!t.includes("Time sampled"))
  assert.match(t, /结果=42/)
})

test("r6 #468: 回放后总长仍受 MAX_FORWARDED_USER_CHARS 硬限", () => {
  const messages = [U("q".repeat(3000))]
  for (let i = 0; i < 10; i++) messages.push(T("pwsh", `R${i} ` + "z".repeat(1400), `c${i}`))
  messages.push(U("追问".repeat(500)))
  const c = contentOf(openaiToAgui({ messages }, "th-r6d", "m", { fresh: true }))
  assert.ok(c.length <= MAX_FORWARDED_USER_CHARS, `实际 ${c.length}`)
})

test("r6 #468: reserveChars 仍为桥接尾部预留（不被工具历史挤掉）", () => {
  const messages = [U("q"), CALLS("pwsh"), T("pwsh", "w".repeat(1400)), U("追问")]
  const reserve = 1200
  const c = contentOf(openaiToAgui({ messages }, "th-r6e", "m", { fresh: true, reserveChars: reserve }))
  assert.ok(c.length <= MAX_FORWARDED_USER_CHARS - reserve + 60, `实际 ${c.length}`)
})

// ─── 源码锁：防「修函数漏调用点」复发 ────────────────────────────────────────
test("r6 #468: historyTranscript 必须处理 role==='tool'（源码锁）", () => {
  const src = readFileSync(new URL("./src/agui.mjs", import.meta.url), "utf8")
  const fn = src.slice(src.indexOf("export function historyTranscript"), src.indexOf("export function openaiToAgui"))
  assert.match(fn, /m\.role === "tool"/, "historyTranscript 必须收工具结果")
  assert.match(fn, /MAX_TOOL_RESULT_CHARS/, "单条工具结果必须受限")
})
