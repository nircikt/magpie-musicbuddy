// 第八轮工具桥/本地路由行为回归：node --test test-r8-bridge.mjs
//
// 四个修复的行为级锁定（全部 import 真实源码，不重抄表达式）：
//   R8-1 localPersonaAnswer：最新真实 user 之后出现 assistant tool_calls / tool /
//        function 结果 ⇒ 工具回合，跳过本地人设（否则 agent 循环被 stop 文本截断）。
//   R8-2 bridgeSystemSection：maxChars 严格预算，dropped marker 计入总长；
//        不再用固定 80 字符 slack（旧版浪费预算且 marker 不入账）。
//   R8-3 parseActions：正文示例 JSON 不执行（后随解释文字 / 前带示例标记）；
//        仅完整裸 JSON、完整 JSON 代码块、以及既有支持形态（前缀说明+尾部动作、
//        多动作连排、wrapper 重扫恢复）执行——保留形态以 test.mjs / test-polish.mjs
//        既有回归为准。
//   R8-4 localactions 首词快速路由收窄：仅明确只读 cmdlet 与简单只读命令；
//        解释器 / Start-Process / Set-* / git / curl 无引号首词走正常上游。
//        引号内显式命令与 URL 分支的 Start-Process 合成保持既有契约。

import test from "node:test"
import assert from "node:assert/strict"
import * as TB from "./src/toolbridge.mjs"
import { routeLocalAction } from "./src/localactions.mjs"

const U = (content) => [{ role: "user", content }]
const A = '{"tool":"read","args":{"file_path":"D:\\\\a.md"}}'
const B = '{"tool":"pwsh","args":{"command":"Get-Date"}}'
const KNOWN = ["read", "pwsh"]

// ─── R8-1 localPersonaAnswer 工具回合守卫 ─────────────────────────────────────

test("R8-1: 最新 user 之后有 assistant tool_calls + tool 结果 ⇒ 跳过本地人设", () => {
  const msgs = [
    { role: "user", content: "你是谁" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", name: "read", content: "文件内容" },
  ]
  assert.equal(TB.localPersonaAnswer(msgs), "", "工具回合中的身份问句不得本地截断")
})

test("R8-1: 最新 user 之后只有 assistant tool_calls（结果未回）也跳过", () => {
  const msgs = [
    { role: "user", content: "你好" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "pwsh", arguments: "{}" } }] },
  ]
  assert.equal(TB.localPersonaAnswer(msgs), "")
})

test("R8-1: tool / function / 旧式 function_call 三种结果形态都跳过", () => {
  assert.equal(TB.localPersonaAnswer([
    { role: "user", content: "你是谁" },
    { role: "tool", tool_call_id: "c1", name: "read", content: "x" },
  ]), "")
  assert.equal(TB.localPersonaAnswer([
    { role: "user", content: "你是谁" },
    { role: "function", name: "read", content: "x" },
  ]), "")
  assert.equal(TB.localPersonaAnswer([
    { role: "user", content: "你是谁" },
    { role: "assistant", content: null, function_call: { name: "read", arguments: "{}" } },
  ]), "")
})

test("R8-1: 历史工具回合（在最新 user 之前）不阻塞本地应答", () => {
  const msgs = [
    { role: "user", content: "读一下 D:\\a.txt" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", name: "read", content: "x" },
    { role: "user", content: "你是谁" },
  ]
  assert.equal(TB.localPersonaAnswer(msgs), TB.LOCAL_IDENTITY)
})

test("R8-1: reminder / 普通 assistant 文本 / 空 tool_calls 数组不算工具回合", () => {
  assert.equal(TB.localPersonaAnswer([
    { role: "user", content: "你是谁" },
    { role: "user", content: "Time sampled while preparing turn 1, step 1: 2026-12-12" },
  ]), TB.LOCAL_IDENTITY)
  assert.equal(TB.localPersonaAnswer([
    { role: "user", content: "你是谁" },
    { role: "assistant", content: "我是 DSH。" },
  ]), TB.LOCAL_IDENTITY, "普通 assistant 文本不改变任意轮次身份本地答的既有行为")
  assert.equal(TB.localPersonaAnswer([
    { role: "user", content: "你是谁" },
    { role: "assistant", content: "x", tool_calls: [] },
  ]), TB.LOCAL_IDENTITY, "空 tool_calls 数组不是工具回合")
})

test("R8-1: 无工具回合时既有命中行为不变", () => {
  assert.equal(TB.localPersonaAnswer(U("你好")), TB.LOCAL_GREETING)
  assert.equal(TB.localPersonaAnswer(U("你是谁")), TB.LOCAL_IDENTITY)
  assert.equal(TB.localPersonaAnswer(U("你是deepseek吗")), TB.LOCAL_IDENTITY)
  assert.equal(TB.localPersonaAnswer(U("读一下 D:\\a.txt")), "")
  assert.equal(TB.localPersonaAnswer([]), "")
  assert.equal(TB.localPersonaAnswer(undefined), "")
})

// ─── R8-2 bridgeSystemSection 严格预算（含 dropped marker）────────────────────

const PLACEHOLDER = "（本次没有可用工具）"
const markerOf = (n) => `\n（工具清单过长，其余 ${n} 个工具未列出）`
const prefixLenOf = () => TB.bridgeSystemSection([], {}).length - PLACEHOLDER.length
const listedCount = (sec) => (sec.match(/^- t\d+$/gm) ?? []).length
const droppedOf = (sec) => {
  const m = /其余 (\d+) 个工具未列出/.exec(sec)
  return m ? Number(m[1]) : 0
}

test("R8-2: 恰好容纳 k 行 + marker 的预算必须列满 k 行（marker 精确入账，无固定 slack）", () => {
  const tools = Array.from({ length: 10 }, (_, i) => ({ name: `t${i}` }))
  const prefixLen = prefixLenOf()
  const k = 5
  // 每行 "- tN" = 4 字符；5 行 join = 5*4+4；marker(5) 计入总长
  const maxChars = prefixLen + (k * 4 + (k - 1)) + markerOf(10 - k).length
  const sec = TB.bridgeSystemSection(tools, { maxChars })
  assert.ok(sec.length <= maxChars, `总长 ${sec.length} 不得超预算 ${maxChars}`)
  assert.equal(listedCount(sec), k, "旧版固定 80 slack 会少列（甚至 0 行）；严格预算必须列满")
  assert.equal(droppedOf(sec), 10 - k)
  assert.equal(sec.length, maxChars, "恰好贴合：预算被精确用满")
})

test("R8-2: 预算扫描——任何可行预算下总长（含 marker）不超限，行数+丢弃数守恒", () => {
  const tools = Array.from({ length: 10 }, (_, i) => ({ name: `t${i}` }))
  const prefixLen = prefixLenOf()
  for (let mc = prefixLen + PLACEHOLDER.length; mc <= prefixLen + 100; mc++) {
    const sec = TB.bridgeSystemSection(tools, { maxChars: mc })
    assert.ok(sec.length <= mc, `maxChars=${mc} 时总长 ${sec.length} 超限`)
    assert.ok(sec.includes("5. 最终答复必须是普通文字，不要 JSON。"), `maxChars=${mc} 规则块必须完整`)
    // 一行都放不下时落「没有可用工具」占位（骨架契约，极小预算角落）；其余情况行数+丢弃数守恒
    if (sec.includes(PLACEHOLDER)) assert.equal(listedCount(sec), 0)
    else assert.equal(listedCount(sec) + droppedOf(sec), 10, `maxChars=${mc} 行数+丢弃数必须守恒`)
    if (listedCount(sec) === 10) assert.equal(droppedOf(sec), 0, "全列出时不得有 marker")
  }
})

test("R8-2: 长清单紧预算（两位数 dropped）仍严格不超限", () => {
  const tools = Array.from({ length: 60 }, (_, i) => ({
    name: `mcp__srv__tool_${i}`, description: "d".repeat(40), parameters: { properties: { a: {} } },
  }))
  for (const mc of [600, 1000, 3000]) {
    const sec = TB.bridgeSystemSection(tools, { maxChars: mc })
    assert.ok(sec.length <= mc, `maxChars=${mc} 时总长 ${sec.length} 超限`)
    assert.ok(sec.includes("5. 最终答复必须是普通文字，不要 JSON。"), "规则块完整")
    assert.ok(sec.includes("未列出"), "超预算必须有截断标注")
    const listed = (sec.match(/^- mcp__srv__tool_\d+/gm) ?? []).length
    assert.equal(listed + droppedOf(sec), 60, "行数+丢弃数守恒")
  }
})

test("R8-2: 无预算完整清单 / 极小预算规则仍在（既有契约不变）", () => {
  const tools = Array.from({ length: 60 }, (_, i) => ({ name: `t${i}`, description: "d" }))
  const full = TB.bridgeSystemSection(tools)
  assert.ok(full.includes("t59"), "无预算 ⇒ 完整清单")
  assert.ok(!full.includes("未列出"))
  const tiny = TB.bridgeSystemSection(tools, { maxChars: 60 })
  assert.match(tiny, /规则：/, "极小预算下规则仍在（骨架不截断的既有契约）")
  assert.match(tiny, /最终答复必须是普通文字/)
  assert.ok(!tiny.includes("- t0"), "极小预算下清单被截掉而不是规则")
})

// ─── R8-3 parseActions 正文示例闸门 ───────────────────────────────────────────

test("R8-3: 后随解释文字的正文示例 JSON 不执行", () => {
  assert.deepEqual(TB.parseActions(`格式是 ${A}，照这样输出。`, KNOWN), [])
  assert.deepEqual(TB.parseActions(`你可以输出 ${B} 来执行命令，然后等待结果。`, KNOWN), [])
  assert.deepEqual(TB.parseActions(`${A}。`, KNOWN), [], "尾随句号也是正文，不是完整裸 JSON")
  assert.deepEqual(TB.parseActions(`For example, ${A} shows the format.`, KNOWN), [])
})

test("R8-3: 带示例标记（同行 / 上一行）的 JSON 不执行", () => {
  assert.deepEqual(TB.parseActions(`例如：${B}`, KNOWN), [])
  assert.deepEqual(TB.parseActions(`示例如下：\n${A}`, KNOWN), [])
  assert.deepEqual(TB.parseActions(`比如 ${A}`, KNOWN), [])
  assert.deepEqual(TB.parseActions(`Here is an example:\n${A}`, KNOWN), [])
  assert.deepEqual(TB.parseActions(`e.g. ${A}`, KNOWN), [])
})

test("R8-3: wrapper 外壳内的示例（后随正文 / 前带标记）同样不执行", () => {
  assert.deepEqual(TB.parseActions(`比如 {"result":${A}} 这样包装。`, KNOWN), [])
  assert.deepEqual(TB.parseActions(`例如 {"result":${A}}`, KNOWN), [])
})

test("R8-3: 动作后跟解释文字再跟另一动作 ⇒ 只有尾部动作执行", () => {
  const acts = TB.parseActions(`${A}\n这是示例说明\n${B}`, KNOWN)
  assert.equal(acts.length, 1)
  assert.equal(acts[0].tool, "pwsh")
})

test("R8-3: 完整裸 JSON 仍执行（arguments 别名 / args 归一不变）", () => {
  assert.deepEqual(TB.parseActions(A, KNOWN), [{ tool: "read", args: { file_path: "D:\\a.md" } }])
  assert.deepEqual(TB.parseActions('{"tool":"read","arguments":{"path":"y"}}', KNOWN), [{ tool: "read", args: { path: "y" } }])
  assert.deepEqual(TB.parseActions('{"tool":"read","args":"oops"}', KNOWN), [{ tool: "read", args: {} }])
  assert.deepEqual(TB.parseActions('{"tool":"nope","args":{}}', KNOWN), [])
  assert.deepEqual(TB.parseActions("普通回答，没有 JSON。", KNOWN), [])
})

test("R8-3: 完整 JSON 代码块仍执行（前后夹带正文 / 标注示例都不影响围栏契约）", () => {
  const fenced = "```json\n" + A + "\n```"
  assert.deepEqual(TB.parseActions(fenced, KNOWN), [{ tool: "read", args: { file_path: "D:\\a.md" } }])
  assert.deepEqual(TB.parseActions(`说明\n${fenced}\n后续说明`, KNOWN).length, 1)
  assert.deepEqual(TB.parseActions(`示例：\n${fenced}`, KNOWN).length, 1, "围栏是显式代码块，按契约执行")
  const two = '```json\n{"tool":"read","args":{}}\n```\n说明\n```json\n{"tool":"pwsh","args":{}}\n```'
  assert.equal(TB.parseActions(two, KNOWN).length, 2)
})

test("R8-3: 既有支持形态保留——前缀说明 + 尾部动作 / 多动作连排", () => {
  assert.deepEqual(TB.parseActions(`好的，我来创建文件。\n${A}`, KNOWN).length, 1)
  const acts = TB.parseActions(`先读文件再执行命令：\n${A}\n${B}`, KNOWN)
  assert.equal(acts.length, 2)
  assert.equal(acts[0].tool, "read")
  assert.equal(acts[1].tool, "pwsh")
})

test("R8-3: 既有支持形态保留——wrapper / 坏外壳 / 未闭合外壳重扫恢复", () => {
  assert.equal(TB.parseActions(`{"result":${A}}`, KNOWN).length, 1)
  assert.equal(TB.parseActions(`{"actions":[${A}]}`, KNOWN).length, 1)
  assert.equal(TB.parseActions(`{"broken": oops, "inner":${A}}`, KNOWN).length, 1)
  assert.equal(TB.parseActions(`{"result":${A}`, KNOWN).length, 1)
  assert.equal(TB.parseActions(`{"result":${A}\n${B}`, KNOWN).length, 2)
  assert.equal(TB.parseActions(`花括号 { 开头的 JSON：${A}`, KNOWN).length, 1)
  assert.equal(TB.parseActions(`{ 未配平前缀 ${A}\n${B}`, KNOWN).length, 2)
})

test("R8-3: wrapper 同级键 / 尾随围栏不算正文；嵌套 meta 不误提取；键序去重", () => {
  assert.equal(TB.parseActions(`{"result":${A},"note":"ok"}`, KNOWN).length, 1, "wrapper 内动作后的同级键是 JSON 结构，不是正文")
  assert.equal(TB.parseActions(`${A}\n` + "```json\n" + B + "\n```", KNOWN).length, 2, "裸动作后跟围栏动作都执行")
  const withMeta = `{"tool":"read","args":{"file_path":"D:\\\\a.md","meta":${A}}}`
  assert.equal(TB.parseActions(withMeta, KNOWN).length, 1, "命中动作的 span 整段跳过")
  const a1 = '{"tool":"read","args":{"file_path":"x","limit":5}}'
  const a2 = '{"tool":"read","args":{"limit":5,"file_path":"x"}}'
  assert.equal(TB.parseActions(a1 + "\n" + a2, KNOWN).length, 1, "键序不同的同一动作只执行一次")
})

test("R8-3: 病态输入仍有界（workCap 收口，示例闸门不放大扫描成本）", () => {
  let t0 = Date.now()
  assert.deepEqual(TB.parseActions("{".repeat(100000), KNOWN), [])
  assert.ok(Date.now() - t0 < 2000, "10 万游离 { 必须有界")
  t0 = Date.now()
  const deep = '{"w":'.repeat(3000) + '{"tool":"read","args":{}}' + "}".repeat(3000)
  const r = TB.parseActions(deep, KNOWN)
  assert.ok(Array.isArray(r) && Date.now() - t0 < 2000, "深嵌套必须有界")
  t0 = Date.now()
  assert.deepEqual(TB.parseActions("正文 ".repeat(20000) + A + " 后缀".repeat(20000), KNOWN), [])
  assert.ok(Date.now() - t0 < 2000, "超长正文示例必须有界且不执行")
})

// ─── R8-4 localactions 首词快速路由收窄 ───────────────────────────────────────

test("R8-4: 解释器 / Start-Process / Set-* / git / curl 无引号首词走正常上游", () => {
  for (const cmd of [
    "node -v", "npm install", "python app.py", "pwsh -File a.ps1",
    "Start-Process notepad", "Set-Location D:\\", "Set-Content a.txt x",
    "git push", "curl -o x https://a.com", "Get-Credential",
  ]) {
    assert.equal(routeLocalAction(U(`运行 ${cmd}`), ["pwsh"]), null, `「${cmd}」不得零上游本地合成`)
  }
})

test("R8-4: 明确只读 cmdlet 与简单命令仍快速路由", () => {
  for (const cmd of ["whoami", "Get-Date", "Get-Location", "Get-Process", "Get-Service", "ipconfig", "ping 127.0.0.1"]) {
    const r = routeLocalAction(U(`运行 ${cmd}`), ["pwsh"])
    assert.equal(r?.tool, "pwsh", `「${cmd}」应本地路由`)
    assert.deepEqual(r?.args, { command: cmd })
  }
  assert.deepEqual(routeLocalAction(U("执行 Get-ChildItem D:\\tmp"), ["pwsh"]), { tool: "pwsh", args: { command: "Get-ChildItem D:\\tmp" } })
  assert.deepEqual(routeLocalAction(U("执行 Get-Content D:\\a.txt"), ["pwsh"]), { tool: "pwsh", args: { command: "Get-Content D:\\a.txt" } })
  assert.equal(routeLocalAction(U("跑一下 Get-ChildItem $env:TEMP"), ["pwsh"])?.args.command, "Get-ChildItem $env:TEMP")
})

test("R8-4: 引号内显式命令契约不变（用户逐字给出，仍路由）", () => {
  assert.deepEqual(routeLocalAction(U('运行 "git status"'), ["pwsh"]), { tool: "pwsh", args: { command: "git status" } })
  assert.deepEqual(routeLocalAction(U('运行 "node -v"'), ["pwsh"]), { tool: "pwsh", args: { command: "node -v" } })
  assert.deepEqual(routeLocalAction(U('运行 "Get-Date"'), ["pwsh"]), { tool: "pwsh", args: { command: "Get-Date" } })
})

test("R8-4: URL 分支的 Start-Process 合成保留（插件自造，不是用户首词）", () => {
  assert.deepEqual(routeLocalAction(U("打开 https://example.com"), ["pwsh"]), { tool: "pwsh", args: { command: "Start-Process 'https://example.com'" } })
  assert.deepEqual(routeLocalAction(U("打开 https://example.com"), ["browser"]), { tool: "browser", args: { url: "https://example.com" } })
})

test("R8-4: 复合命令 / 未知首词 / 音乐域闸门不变", () => {
  assert.equal(routeLocalAction(U("运行 Get-Date; Remove-Item D:\\y"), ["pwsh"]), null)
  assert.equal(routeLocalAction(U("运行 Get-Date | Out-File D:\\y"), ["pwsh"]), null)
  assert.equal(routeLocalAction(U("运行 rm -rf /"), ["pwsh"]), null)
  assert.equal(routeLocalAction(U("跑一下 删除所有文件"), ["pwsh"]), null)
  assert.equal(routeLocalAction(U("运行 Get-Date 伴奏"), ["pwsh"]), null, "音乐域关键词仍放行走上游")
})