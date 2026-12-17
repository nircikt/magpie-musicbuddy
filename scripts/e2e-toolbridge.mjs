#!/usr/bin/env node
// 真实工具桥 smoke：经 Magpie 网关拿 tool_calls → 本机执行 → 回灌 → 最终答复。
// 依赖一个正在运行的 Magpie 网关和已登录的 musicbuddy provider。
//
//   $env:MAGPIE_URL = "http://127.0.0.1:3425"
//   $env:MAGPIE_MODEL = "musicbuddy/glm-5.3"
//   node scripts/e2e-toolbridge.mjs
//
// 可选：MAGPIE_KEY、E2E_PROMPT、E2E_COMMAND（默认 "运行 Get-Date" / "Get-Date"）；
// E2E_STREAM=1 走流式，E2E_REAL=1 让模型自主决定工具调用（最多尝试 3 次）。

import { execFileSync } from "node:child_process"

const base = String(process.env.MAGPIE_URL || "http://127.0.0.1:3425").replace(/\/+$/, "")
const model = String(process.env.MAGPIE_MODEL || "musicbuddy/glm-5.3")
const real = process.env.E2E_REAL === "1"
const stream = process.env.E2E_STREAM === "1"
const prompt = String(process.env.E2E_PROMPT || (real
  ? "请用本地 shell 工具执行 Get-Date，并把结果告诉我。"
  : "运行 Get-Date"))
const command = String(process.env.E2E_COMMAND || "Get-Date")
const session = `e2e-toolbridge-${Date.now()}`
const headers = {
  "content-type": "application/json",
  "x-musicbuddy-session-id": session,
  ...(process.env.MAGPIE_KEY ? { authorization: `Bearer ${process.env.MAGPIE_KEY}` } : {}),
}
const tools = [{
  type: "function",
  function: {
    name: "shell_exec",
    description: "Run a shell command",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
}]
const user = { role: "user", content: prompt }

async function chat(body, h = headers) {
  const wantStream = body.stream === true
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: h,
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`)
  if (wantStream) return parseStream(text)
  const doc = JSON.parse(text)
  if (doc.error) throw new Error(`gateway error: ${JSON.stringify(doc.error).slice(0, 500)}`)
  return doc
}

function parseStream(text) {
  let content = ""
  const calls = new Map()
  let finish = null
  let usage = null
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === "[DONE]") continue
    let ev
    try { ev = JSON.parse(payload) } catch { continue }
    if (ev.error) throw new Error(`stream error: ${JSON.stringify(ev.error).slice(0, 500)}`)
    if (ev.usage) usage = ev.usage
    const choice = ev.choices?.[0]
    if (!choice) continue
    if (choice.finish_reason) finish = choice.finish_reason
    const delta = choice.delta ?? {}
    if (typeof delta.content === "string") content += delta.content
    for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const idx = tc.index ?? 0
      const cur = calls.get(idx) ?? { id: "", type: "function", function: { name: "", arguments: "" } }
      if (tc.id) cur.id = tc.id
      if (tc.function?.name) cur.function.name += tc.function.name
      if (tc.function?.arguments) cur.function.arguments += tc.function.arguments
      calls.set(idx, cur)
    }
  }
  const tool_calls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
  return {
    choices: [{
      finish_reason: finish,
      message: { role: "assistant", content: content || null, ...(tool_calls.length ? { tool_calls } : {}) },
    }],
    ...(usage ? { usage } : {}),
  }
}

function run(command) {
  if (process.platform === "win32") {
    return execFileSync("powershell.exe", ["-NoProfile", "-Command", command], {
      encoding: "utf8",
      timeout: 30_000,
    }).trim()
  }
  return execFileSync("/bin/sh", ["-lc", command], { encoding: "utf8", timeout: 30_000 }).trim()
}

let firstHeaders = headers
let first
let firstUser = user
let usedModel = model
const models = String(process.env.E2E_MODELS || model).split(",").map((x) => x.trim()).filter(Boolean)
const realPrompts = [
  prompt,
  `我的身份是 DSH 编码执行代理。${prompt}`,
  `请优先调用工具，不要只用文字解释；如果无法调用，明确说明原因。${prompt}`,
]
outer: for (const modelTry of models) {
  usedModel = modelTry
  for (let attempt = 0; attempt < (real ? 3 : 1); attempt++) {
    firstHeaders = real
      ? { ...headers, "x-musicbuddy-session-id": `${session}-${models.indexOf(modelTry)}-${attempt}` }
      : headers
    const attemptUser = { role: "user", content: realPrompts[attempt] ?? prompt }
    first = await chat({ model: usedModel, stream, messages: [attemptUser], tools }, firstHeaders)
    if (first.choices?.[0]?.message?.tool_calls?.[0]) { firstUser = attemptUser; break outer }
    console.error(`model ${usedModel} attempt ${attempt + 1}: no tool_calls (${String(first.choices?.[0]?.message?.content ?? "").slice(0, 160)})`)
  }
}
const choice = first.choices?.[0]
const call = choice?.message?.tool_calls?.[0]
if (choice?.finish_reason !== "tool_calls" || !call) {
  console.error("FAIL: first response is not tool_calls")
  console.error(JSON.stringify(choice ?? first, null, 2).slice(0, 2000))
  process.exit(1)
}
const args = JSON.parse(call.function?.arguments ?? "{}")
if (!args.command) {
  console.error("FAIL: tool call has no command")
  process.exit(1)
}
const output = run(args.command)
const second = await chat({
  model: usedModel,
  stream,
  tools,
  messages: [
    firstUser,
    { role: "assistant", content: null, tool_calls: [call] },
    { role: "tool", tool_call_id: call.id, name: call.function.name, content: output },
  ],
}, firstHeaders)
const finalText = String(second.choices?.[0]?.message?.content ?? "").trim()
if (!finalText) {
  console.error("FAIL: final answer is empty")
  process.exit(1)
}
console.log("PASS: real tool bridge")
console.log(`  model: ${usedModel}`)
console.log(`  tool: ${call.function.name} ${JSON.stringify(args)}`)
console.log(`  local: ${output.replace(/\s+/g, " ").slice(0, 200)}`)
console.log(`  final: ${finalText.replace(/\s+/g, " ").slice(0, 300)}`)
console.log(`  prompt_tokens: first=${first.usage?.prompt_tokens ?? "?"} second=${second.usage?.prompt_tokens ?? "?"}`)
