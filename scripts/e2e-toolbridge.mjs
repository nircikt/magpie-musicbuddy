#!/usr/bin/env node
// 真实工具桥 smoke：经 Magpie 网关拿 tool_calls → 本机执行 → 回灌 → 最终答复。
// 依赖一个正在运行的 Magpie 网关和已登录的 musicbuddy provider。
//
//   $env:MAGPIE_URL = "http://127.0.0.1:3425"
//   $env:MAGPIE_MODEL = "musicbuddy/glm-5.3"
//   node scripts/e2e-toolbridge.mjs
//
// 可选：MAGPIE_KEY、E2E_PROMPT、E2E_COMMAND（默认 "运行 Get-Date" / "Get-Date"）。

import { execFileSync } from "node:child_process"

const base = String(process.env.MAGPIE_URL || "http://127.0.0.1:3425").replace(/\/+$/, "")
const model = String(process.env.MAGPIE_MODEL || "musicbuddy/glm-5.3")
const prompt = String(process.env.E2E_PROMPT || "运行 Get-Date")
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

async function chat(body) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`)
  const doc = JSON.parse(text)
  if (doc.error) throw new Error(`gateway error: ${JSON.stringify(doc.error).slice(0, 500)}`)
  return doc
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

const first = await chat({ model, stream: false, messages: [user], tools })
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
  model,
  stream: false,
  tools,
  messages: [
    user,
    { role: "assistant", content: null, tool_calls: [call] },
    { role: "tool", tool_call_id: call.id, name: call.function.name, content: output },
  ],
})
const finalText = String(second.choices?.[0]?.message?.content ?? "").trim()
if (!finalText) {
  console.error("FAIL: final answer is empty")
  process.exit(1)
}
console.log("PASS: real tool bridge")
console.log(`  model: ${model}`)
console.log(`  tool: ${call.function.name} ${JSON.stringify(args)}`)
console.log(`  local: ${output.replace(/\s+/g, " ").slice(0, 200)}`)
console.log(`  final: ${finalText.replace(/\s+/g, " ").slice(0, 300)}`)
