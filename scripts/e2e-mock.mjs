#!/usr/bin/env node
// CI 可跑的工具桥 E2E：mock 上游 → 插件返回 tool_calls → 执行 → 回灌 → 最终文本。
import { execFileSync } from "node:child_process"
import { MusicBuddyPlugin } from "../index.mjs"

const sse = (text) => `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", delta: text })}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } })
let chats = 0
const prev = globalThis.__mbFetchImpl
globalThis.__mbFetchImpl = async (url, init = {}) => {
  const u = String(url)
  if (u.endsWith("/api/agui/sessions/create")) return json({ ok: true, session: { id: "mock-thread" } })
  if (u.endsWith("/api/agui/chat")) {
    chats++
    const body = JSON.parse(init.body)
    const last = body.messages?.[body.messages.length - 1]
    if (last?.role === "tool" || String(last?.content ?? "").includes("mock-output")) {
      return new Response(sse("mock final answer"), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return new Response(sse(JSON.stringify({ tool: "shell_exec", args: { command: "mock-command" } })), {
      status: 200, headers: { "content-type": "text/event-stream" },
    })
  }
  throw new Error(`unexpected ${u}`)
}

try {
  const p = await MusicBuddyPlugin({}, { fetch: globalThis.__mbFetchImpl })
  const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
  const tools = [{ type: "function", function: { name: "shell_exec", description: "run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } }]
  const first = await loader.fetch("http://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "请使用本地 shell 工具执行 mock 命令" }], tools }),
  })
  const d1 = await first.json()
  const call = d1.choices?.[0]?.message?.tool_calls?.[0]
  if (call?.function?.name !== "shell_exec") throw new Error(`expected tool_calls, got ${JSON.stringify(d1).slice(0, 300)}`)
  const output = execFileSync(process.execPath, ["-e", "console.log('mock-output')"], { encoding: "utf8" }).trim()
  const second = await loader.fetch("http://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "m", stream: false, tools,
      messages: [
        { role: "user", content: "请使用本地 shell 工具执行 mock 命令" },
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, name: call.function.name, content: output },
      ],
    }),
  })
  const d2 = await second.json()
  const final = String(d2.choices?.[0]?.message?.content ?? "")
  if (!final.includes("mock final answer")) throw new Error(`bad final: ${JSON.stringify(d2).slice(0, 300)}`)
  console.log(`PASS: mock bridge E2E (chats=${chats}, tool=${call.function.name}, output=${output})`)
} finally {
  if (prev === undefined) delete globalThis.__mbFetchImpl
  else globalThis.__mbFetchImpl = prev
}
