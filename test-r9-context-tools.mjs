import assert from "node:assert/strict"
import test from "node:test"
import { routeLocalAction } from "./src/localactions.mjs"
import { normalizeClientTools, selectPromptTools, parseActions, bridgeSystemSection, bridgeUserNote } from "./src/toolbridge.mjs"
import { historyTranscript, openaiToAgui } from "./src/agui.mjs"
import { MusicBuddyPlugin, _internal } from "./index.mjs"

const tool = (name, properties) => ({
  type: "function",
  function: { name, description: name, parameters: { type: "object", properties: Object.fromEntries(properties.map((key) => [key, { type: "string" }])) } },
})
const user = (content) => [{ role: "user", content }]
const fileTools = [
  tool("magpie-ima_ima_file_read", ["path", "offset", "limit"]),
  tool("magpie-ima_ima_file_write", ["path", "content"]),
  tool("magpie-ima_ima_file_edit", ["path", "old_text", "new_text", "replace_all"]),
  tool("magpie-ima_ima_file_list", ["path"]),
]

test("r9: real Magpie namespaced file tools route reads and lists", () => {
  const tools = normalizeClientTools(fileTools)
  assert.deepEqual(routeLocalAction(user("读一下 D:\\notes\\a.txt"), tools), {
    tool: "magpie-ima_ima_file_read", args: { path: "D:\\notes\\a.txt" },
  })
  assert.deepEqual(routeLocalAction(user("列一下 D:\\notes\\"), tools), {
    tool: "magpie-ima_ima_file_list", args: { path: "D:\\notes\\" },
  })
})

test("r9: empty provider name/api from saved config is backfilled", async () => {
  const p = await MusicBuddyPlugin({}, {})
  const cfg = { provider: { musicbuddy: { name: "", api: "", npm: "", models: {} } } }
  p.config(cfg)
  assert.equal(cfg.provider.musicbuddy.name, "MusicBuddy")
  assert.equal(cfg.provider.musicbuddy.api, "https://www.musicbuddy.cn/openapi/musicbuddy/api")
  assert.equal(cfg.provider.musicbuddy.npm, "@ai-sdk/openai-compatible")
})

test("r9: explicit writes and edits use the host schema without inventing keys", () => {
  const tools = normalizeClientTools(fileTools)
  assert.deepEqual(routeLocalAction(user('写入 D:\\notes\\a.txt 内容为 "hello"'), tools), {
    tool: "magpie-ima_ima_file_write", args: { path: "D:\\notes\\a.txt", content: "hello" },
  })
  assert.deepEqual(routeLocalAction(user('修改 D:\\notes\\a.txt 把 "hello" 改成 "world"'), tools), {
    tool: "magpie-ima_ima_file_edit", args: { path: "D:\\notes\\a.txt", old_text: "hello", new_text: "world" },
  })
  assert.equal(routeLocalAction(user("写入 D:\\notes\\a.txt"), tools), null)
})

test("r9: browser_exec opens, waits and reads a real page instead of Start-Process", () => {
  const tools = normalizeClientTools([
    tool("mcp__browser-use__browser_exec", ["code"]),
    tool("pwsh", ["command"]),
  ])
  const action = routeLocalAction(user("打开 https://example.com"), tools)
  assert.equal(action.tool, "mcp__browser-use__browser_exec")
  assert.match(action.args.code, /new_tab\("https:\/\/example\.com"\)/)
  assert.match(action.args.code, /wait_for_load\(\)/)
  assert.match(action.args.code, /print\(page_info\(\)\)/)
  assert.deepEqual(routeLocalAction(user("读取当前网页"), tools), {
    tool: "mcp__browser-use__browser_exec", args: { code: "print(page_info())" },
  })
})

test("r9: model short names resolve only to a unique real tool", () => {
  const tools = normalizeClientTools(fileTools)
  const names = tools.map((entry) => entry.name)
  const index = new Map(tools.map((entry) => [entry.name, entry.props]))
  const actions = parseActions('{"tool":"ima_file_read","args":{"path":"D:\\\\a.txt"}}', names, index)
  assert.deepEqual(actions, [{ tool: "magpie-ima_ima_file_read", args: { path: "D:\\a.txt" } }])
  assert.deepEqual(parseActions('{"tool":"unknown","args":{}}', names, index), [])
  const ambiguous = [...names, "other_ima_file_read"]
  assert.deepEqual(parseActions('{"tool":"ima_file_read","args":{}}', ambiguous, index), [])
})

test("r9: namespaced core tools survive a long catalog and browser guidance survives budget", () => {
  const filler = Array.from({ length: 100 }, (_, index) => tool(`filler_${index}`, ["value"]))
  const tools = [...filler, ...fileTools, tool("mcp__browser-use__browser_exec", ["code"])]
  const normalized = normalizeClientTools(tools)
  for (const name of fileTools.map((entry) => entry.function.name)) assert.ok(normalized.some((entry) => entry.name === name))
  assert.ok(normalized.some((entry) => entry.name === "mcp__browser-use__browser_exec"))
  const section = bridgeSystemSection(tools, { maxChars: 3000 })
  assert.match(section, /browser_exec/)
  assert.match(section, /new_tab/)
  assert.ok(section.length <= 3000)
  assert.match(bridgeUserNote(tools), /GitHub/)
})

test("r9: prompt tool selection keeps intent tools and stays bounded", () => {
  const tools = [
    ...Array.from({ length: 100 }, (_, index) => tool(`filler_${index}`, ["value"])),
    ...fileTools,
    tool("mcp__browser-use__browser_exec", ["code"]),
    tool("pwsh", ["command"]),
  ]
  const normalized = normalizeClientTools(tools, { maxTools: 1000 })
  const selected = selectPromptTools(normalized, user("读一下 D:\\notes\\a.txt"), { maxTools: 24 })
  assert.ok(selected.length <= 24)
  assert.ok(selected.some((t) => t.name.includes("file_read")), "读意图必须保留读工具")
  assert.ok(selected.some((t) => t.name === "pwsh"), "核心 shell 工具仍保留")
})

test("r9: cached threads replay prior tool arguments and results on follow-up", () => {
  const messages = [
    { role: "user", content: "查两个值" },
    { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "pwsh", arguments: '{"command":"Get-Date"}' } }] },
    { role: "tool", tool_call_id: "call-1", name: "pwsh", content: "结果=42" },
    { role: "user", content: "刚才的结果是多少" },
  ]
  const body = openaiToAgui({ messages }, "cached-thread", "model", { fresh: false })
  const content = body.messages[0].content
  assert.match(content, /Get-Date/)
  assert.match(content, /结果=42/)
  assert.ok(content.endsWith("【当前消息】\n刚才的结果是多少"))
  assert.match(historyTranscript(messages, 3, 6000), /pwsh\(\{"command":"Get-Date"\}\)/)
})

test("r9: malformed tool markup gets one format-correction retry on the same thread", async () => {
  const prev = globalThis.__mbFetchImpl
  let chatCalls = 0
  const sse = (text) => `data: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", delta: text })}\n\ndata: {"type":"RUN_FINISHED"}\n\n`
  const mock = async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/agui/sessions/create")) {
      return new Response(JSON.stringify({ ok: true, session: { id: "th-r9-correction" } }), { status: 200, headers: { "content-type": "application/json" } })
    }
    if (u.endsWith("/api/agui/chat")) {
      chatCalls++
      const body = JSON.parse(init.body)
      const text = chatCalls === 1
        ? '{"tool":"read","args":{BROKEN}}'
        : '{"tool":"read","args":{"file_path":"D:\\\\a.txt"}}'
      assert.equal(body.threadId, "th-r9-correction", "纠偏必须在同一 thread")
      return new Response(sse(text), { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    throw new Error(`意外请求 ${u}`)
  }
  globalThis.__mbFetchImpl = mock
  try {
    const p = await MusicBuddyPlugin({}, {})
    const loader = await p.auth.loader(async () => ({ access: "token:tok", metadata: { token: "tok", accountId: "1" } }))
    const res = await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "m",
        stream: false,
        tools: [tool("read", ["file_path"])],
        messages: user("检查一下项目状态"),
      }),
    })
    assert.equal(res.status, 200)
    const doc = await res.json()
    assert.equal(doc.choices[0].message.tool_calls[0].function.name, "read")
    assert.equal(chatCalls, 2, "第一次 malformed + 一次纠偏")
  } finally {
    if (prev === undefined) delete globalThis.__mbFetchImpl
    else globalThis.__mbFetchImpl = prev
    _internal.threadCache.clear()
  }
})

test("r9: loader routes namespaced read with session header disabled and zero upstream calls", async () => {
  const previousFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error("local route must not call upstream") }
  _internal.threadCache.clear()
  try {
    const plugin = await MusicBuddyPlugin({ magpie: { option: (_provider, key) => key !== "session-header" } })
    const loader = await plugin.auth.loader(async () => ({ access: "token:test", metadata: { token: "test", accountId: "1" } }))
    const response = await loader.fetch("http://localhost/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "ds-v4.1-flash-official", messages: user("读一下 D:\\notes\\a.txt"), tools: fileTools }),
    })
    const document = await response.json()
    assert.equal(document.choices[0].finish_reason, "tool_calls")
    assert.equal(document.choices[0].message.tool_calls[0].function.name, "magpie-ima_ima_file_read")
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = previousFetch
    _internal.threadCache.clear()
  }
})

test("r9: GitHub commit/push remains an explicit client shell action", () => {
  const tools = normalizeClientTools([tool("pwsh", ["command"])])
  const action = routeLocalAction(user('运行 "git push origin main"'), tools)
  assert.equal(action.tool, "pwsh")
  assert.equal(action.args.command, "git push origin main")
  assert.equal(routeLocalAction(user('运行 "git add README.md; git commit -m update; git push"'), tools), null)
  assert.equal(routeLocalAction(user("运行 git push"), tools), null)
})

test("r9: Magpie GitHub read/write/push tools use their real schemas", () => {
  const tools = normalizeClientTools([
    tool("magpie-plugin-loomy_github_read", ["repo", "path", "branch"]),
    tool("magpie-plugin-loomy_github_write", ["repo", "path", "content", "message", "branch"]),
    tool("magpie-plugin-loomy_github_push", ["repo", "local_dir", "files", "message", "branch"]),
  ])
  assert.deepEqual(routeLocalAction(user("读取 GitHub nircikt/demo 的 README.md"), tools), {
    tool: "magpie-plugin-loomy_github_read", args: { repo: "nircikt/demo", path: "README.md" },
  })
  assert.deepEqual(routeLocalAction(user('修改 GitHub nircikt/demo 的 README.md 内容为 "hello"'), tools), {
    tool: "magpie-plugin-loomy_github_write", args: { repo: "nircikt/demo", path: "README.md", content: "hello", message: "Update README.md" },
  })
  // 插件无法枚举目录真实文件：push 不做本地路由，避免把「整个目录」猜成只推 README。
  assert.equal(routeLocalAction(user("推送 D:\\repo\\ 到 GitHub nircikt/demo 分支 main"), tools), null)
})

test("r9: Magpie open_url and shell_exec names are recognized", () => {
  const tools = normalizeClientTools([
    tool("magpie-plugin-loomy_open_url", ["url"]),
    tool("magpie-plugin-loomy_shell_exec", ["command", "cwd"]),
  ])
  assert.deepEqual(routeLocalAction(user("打开 https://example.com"), tools), {
    tool: "magpie-plugin-loomy_open_url", args: { url: "https://example.com" },
  })
  assert.deepEqual(routeLocalAction(user("运行 Get-Date"), tools), {
    tool: "magpie-plugin-loomy_shell_exec", args: { command: "Get-Date" },
  })
})
