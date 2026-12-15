// 本地指令路由（0.2.9）：对能从用户消息直接解析出目标的本机操作意图，
// 插件自己合成标准 tool_calls 返回——不调上游、零 token、不受上游人设影响。
//
// 为什么存在（2026-12-10 实测）：上游服务端自注入 ~26K token 的 MusicBuddy 人设，
// 且已对「以 DSH 身份输出 JSON 调用本机工具」硬化——提示词对抗（身份声明＋工具约定＋
// 纠偏重试）6/6 全部被拒，模型明确说不照做。可解析意图只能做确定性路由；
// 解析不了的照常走上游（音乐创作仍是它的本职，本地应答层/工具桥逻辑不变）。
//
// 已知取舍（宁可漏判不可错判）：
//   · 只覆盖四类显式目标意图：打开网页 / 读文件 / 列目录 / 跑命令；
//   · 长消息（>80 字符，通常是复合任务）、音乐域关键词、目标不明确、多目标、
//     未闭合引号、工具集里没有对应工具 —— 一律 null，让请求照常走上游；
//   · 工具结果回合（最后一条 user 之后出现 tool 消息）绝不路由：否则 agent 循环
//     每轮都会重发原始问题，形成死循环（与 index.mjs 的工具回合判定同源）；
//   · 工具名只取客户端实际提供的，绝不编造；执行权仍在宿主沙箱/审批机制手里；
//   · **参数键只从工具自己的 schema 里选**（0.2.12 P1）：宿主 `read` 要 `file_path`，
//     过去一律塞 `{path}` ⇒ 参数校验失败，用户看到工具报错（比不路由更糟）。
//     schema 未知（纯名字/空 properties）时退化为老默认键，行为与 0.2.11 一致；
//   · 绝不拼接用户提供的额外参数、绝不 eval——命令要么整段来自引号内显式内容，
//     要么首词命中白名单；路径/URL 只作为单个清洗后的参数嵌入。

import { flattenContent } from "./agui.mjs"

const MAX_CHARS = 512
const MUSIC_RE = /歌|词|曲|编曲|伴奏|混音|母带|发行|宣推|热点|灵感|BGM|配乐|remix|翻唱/i

// 候选工具名（按顺序取第一个存在的）。跑命令只允许 pwsh 系：command 键通用、
// schema 可预期；run/exec 类工具 schema 未知，宁可漏判。
const SHELL_TOOLS = ["pwsh", "powershell", "bash", "shell", "shell_exec"]
// 0.2.13 补 DSH 实际浏览器工具名（browser_exec / new_tab / open / browser_navigate）：
// 此前候选全是泛化名，宿主明明有浏览器工具却总回落 pwsh Start-Process。
// 仍按 schema 选键：props 已知但没有 url/href 的工具同样跳过，不会硬塞参数。
const BROWSER_TOOLS = ["browser", "browser_use", "open_url", "web_open", "fetch_url",
  "browser_exec", "new_tab", "open", "browser_navigate"]
const READ_TOOLS = ["read", "read_file", "cat", "view"]
const LIST_TOOLS = ["list", "list_dir", "ls"]
const WRITE_TOOLS = ["write", "write_file", "create_file"]
const EDIT_TOOLS = ["edit", "edit_file", "file_patch", "str_replace"]
const GITHUB_READ_TOOLS = ["github_read"]
const GITHUB_WRITE_TOOLS = ["github_write"]
const GITHUB_PUSH_TOOLS = ["github_push"]

export function toolSuffix(name) {
  const value = String(name ?? "").trim()
  const double = value.lastIndexOf("__")
  if (double >= 0) return value.slice(double + 2)
  return value
}

export function matchesToolName(name, candidate) {
  const value = String(name ?? "").trim()
  return value === candidate || value.endsWith("__" + candidate) || value.endsWith("_" + candidate) || value.endsWith("." + candidate)
}

// 参数键候选（0.2.12 P1）：宿主 schema 给的键名才是唯一有效键。
// 宿主真实 `read` 工具要 `file_path`（required），过去一律塞 `{path}` ⇒ 参数校验失败。
// 顺序 = 优先级：先认宿主自己的键，再认 MCP 风格别名。
export const ARG_KEYS = {
  read: ["file_path", "path", "target_file", "file", "filename", "abs_path"],
  list: ["path", "dir", "directory", "target_directory"],
  write: ["file_path", "path", "target_file", "file", "filename", "abs_path"],
  edit: ["file_path", "path", "target_file", "file", "filename", "abs_path"],
  githubRead: ["path", "file_path"],
  githubWrite: ["path", "file_path"],
  githubPush: ["local_dir", "directory", "cwd"],
  browser: ["url", "href"],
  shell: ["command", "cmd", "script"],
}
// schema 未知（纯工具名 / properties 为空）时退化的默认键：与 0.2.11 及以前完全一致
const LEGACY_ARG_KEY = { read: "path", list: "path", write: "path", edit: "path", githubRead: "path", githubWrite: "path", githubPush: "local_dir", browser: "url", shell: "command" }

// 动词必须在句首或紧跟礼貌前缀之后；长动词放前面（打开一下/读一下/跑一下/列一下）
const POLITE_RE = /^(?:(?:请|麻烦|劳驾|帮我|帮忙|给我|请你|请您|麻烦你)\s*)+/
const URL_VERB_RE = /^(?:打开一下|打开|访问|浏览|进入|open)\s*(.+)$/i
const LIST_VERB_RE = /^(?:列一下|列出|列|ls|dir|看看有什么)\s*(.+)$/i
// 「打开」也认文件目标：URL 分支先试（URL/裸域名形状归浏览器），绝对路径形状落到这里。
// 此前英文 open 能读文件、中文「打开 D:\a.md」却漏判走上游（第四轮实证，动词覆盖不对称）。
const READ_VERB_RE = /^(?:读一下|阅读|读|看一眼|看看|查看|打开一下|打开|cat|open)\s*(.+)$/i
const RUN_VERB_RE = /^(?:跑一下|运行|执行|跑|run|exec)\s*(.+)$/i
const PAGE_VERB_RE = /^(?:读取(?:一下)?|查看(?:一下)?|浏览(?:一下)?|read|browse)\s*(?:当前|这个|该)?\s*(?:网页|页面|网站|webpage|page|website)\s*(.*)$/i
const GITHUB_READ_VERB_RE = /^(?:读取|查看|读|read)\s+GitHub\s+(?:仓库\s*)?([\w.-]+\/[\w.-]+)\s+(?:的\s*)?(?:文件\s*)?([\w./-]+)$/i
const GITHUB_WRITE_VERB_RE = /^(?:修改|写入|更新|编辑|write|edit|update)\s+GitHub\s+(?:仓库\s*)?([\w.-]+\/[\w.-]+)\s+(?:的\s*)?(?:文件\s*)?([\w./-]+)\s+(?:内容为|内容写成|写入|with content|content:)\s*([\s\S]+)$/i
const GITHUB_PUSH_VERB_RE = /^(?:提交并推送|推送|push)\s+(?:本地目录\s*)?(.+?)\s+(?:到|至|to)\s+GitHub\s+(?:仓库\s*)?([\w.-]+\/[\w.-]+)(?:\s+(?:分支|branch)\s*([\w./-]+))?$/i

// 无引号命令行的首词白名单。0.2.15 起允许无空格单词命令（Get-Date 这类高频 cmdlet）。
// R8 收窄：旧版 Get-*/Set-* 通配 + node/npm/python/pwsh/git/curl/Start-Process 会把
// 解释器与写操作带进零上游本地合成（绕过模型判断与宿主审批链）。现在只认
// **明确只读**的 Get- cmdlet（逐个枚举，不再通配——第三方模块的 Get- 不保证只读）
// 与简单只读命令；解释器 / Start-Process / Set-* / git / curl 一律走正常上游。
// 引号内显式命令不受此白名单限制（用户逐字给出，既有测试契约）；
// URL 分支的 Start-Process 是插件自造合成（不是用户首词），保留。
const READONLY_CMDLETS = [
  "Get-Date", "Get-ChildItem", "Get-Content", "Get-Item", "Get-ItemProperty",
  "Get-Location", "Get-Process", "Get-Service", "Get-PSDrive", "Get-PSProvider",
  "Get-Volume", "Get-ComputerInfo", "Get-TimeZone", "Get-Culture", "Get-Host",
  "Get-Command", "Get-Help", "Get-Module", "Get-Variable", "Get-History",
]
const SIMPLE_COMMANDS = ["dir", "ls", "cat", "where", "whoami", "ipconfig", "echo", "ping"]
const CMD_FIRST_RE = new RegExp(`^(?:${[...READONLY_CMDLETS, ...SIMPLE_COMMANDS].join("|")})$`, "i")
// 裸域名末段是常见文件扩展名时按文件对待（open README.md 不该被当成打开网页）
const FILE_EXT_RE = /\.(?:md|txt|js|mjs|cjs|json|ts|py|html?|css|csv|log|ya?ml|xml|exe|dll|zip|png|jpe?g|gif|pdf|docx?|xlsx?|pptx?|sh|bat|ps1|c|cpp|h|java|go|rs|rb|php|sql|ini|toml|lock)$/i

const QUOTE_PAIRS = [["\"", "\""], ["'", "'"], ["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"], ["`", "`"]]

// DSH harness 注入的 reminder（与 agui.mjs isReminder 同源）：不算真实用户输入
const isReminder = (m) => {
  const s = flattenContent(m?.content).trim()
  return s.startsWith("<system-reminder")
    || s.startsWith("Time sampled while preparing turn")
    || s.startsWith("Elapsed since the preceding")
    || s.startsWith("Browser time zone for this request")
}

// 未闭合引号 ⇒ 整句不可信（宁可漏判）
function hasUnclosedQuote(s) {
  const n = (ch) => s.split(ch).length - 1
  return n("\"") % 2 === 1 || n("'") % 2 === 1
    || n("“") !== n("”") || n("‘") !== n("’") || n("「") !== n("」") || n("『") !== n("』")
}

// 去掉一层成对包裹引号（中英文）与句末标点；quoted 标记供「带空格路径只认引号包裹」用
function cleanToken(raw) {
  let s = String(raw ?? "").trim()
  let quoted = false
  // 先剥句末标点再认包裹引号：否则 `"D:\a.md"。` 以 。 结尾，引号对不匹配，
  // 带引号的合法目标被漏判走上游（第四轮实证）。剥完引号再剥一次（引号内标点）。
  s = s.replace(/[。，、；!?！？]+$/, "").trim()
  for (const [a, b] of QUOTE_PAIRS) {
    if (s.length >= 2 && s.startsWith(a) && s.endsWith(b)) { s = s.slice(1, -1).trim(); quoted = true; break }
  }
  s = s.replace(/[。，、；!?！？]+$/, "").trim()
  return { value: s, quoted }
}

const escPS = (s) => s.replace(/'/g, "''")   // PowerShell 单引号转义

// 绝对文件路径：盘符 / UNC；须带扩展名或内部分隔符；结尾分隔符是目录（留给列目录意图）
function asFilePath(t) {
  const drive = /^[A-Za-z]:[\\/]/.test(t)
  if (!drive && !/^\\\\/.test(t)) return null
  if (/[\\/]$/.test(t)) return null
  const body = drive ? t.slice(3) : t.slice(2)
  if (!/\.[A-Za-z0-9]{1,10}$/.test(t) && !/[\\/]/.test(body)) return null
  return t
}

// 目录目标：以 \ 或 / 结尾的绝对路径，或纯盘符（D:\ / D:）
function asDirPath(t) {
  if (/^[A-Za-z]:[\\/]?$/.test(t)) return t
  if (/[\\/]$/.test(t) && (/^[A-Za-z]:[\\/]/.test(t) || /^\\\\/.test(t) || t.startsWith("/"))) return t
  return null
}

// URL：带 scheme 原样；裸域名补 https://（多目标/带空格在前面已被拦）
function asUrl(t) {
  if (/^https?:\/\/\S+$/i.test(t)) return t
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(t) && !FILE_EXT_RE.test(t)) return `https://${t}`
  return null
}

/**
 * 工具集索引：name → 参数键数组（undefined = schema 未知）。
 * 接受两种形状（向后兼容）：
 *   · 字符串数组 `["read"]`（旧调用/测试），props 视为未知；
 *   · normalizeClientTools 的结果 `[{name, props}]`（宿主真实 schema）。
 */
function indexTools(tools) {
  const index = new Map()
  for (const t of tools) {
    if (typeof t === "string") {
      const n = t.trim()
      if (n) index.set(n, undefined)
      continue
    }
    const n = String(t?.name ?? "").trim()
    if (!n) continue
    const p = t?.props
    index.set(n, Array.isArray(p) ? p.map(String) : undefined)
  }
  return index
}

function contentKeyFor(props) {
  return ["content", "text", "file_content", "new_content"].find((key) => props.includes(key)) ?? null
}

function replacementKeysFor(props) {
  for (const pair of [["old_text", "new_text"], ["oldText", "newText"], ["old_str", "new_str"], ["old", "new"], ["search", "replace"]]) {
    if (pair.every((key) => props.includes(key))) return pair
  }
  return null
}

function parseContentCommand(text, verb) {
  const match = new RegExp(`^(?:${verb})\\s+([\\s\\S]+?)\\s+(?:写入|保存到|内容为|内容写成|with content|content:)\\s*([\\s\\S]+)$`, "i").exec(text)
  if (!match) return null
  const target = cleanToken(match[1])
  const content = cleanToken(match[2])
  const path = asFilePath(singlePathValue(target.value, target.quoted))
  return path && content.value ? { path, content: content.value } : null
}

function parseEditCommand(text) {
  const match = /^(?:修改|编辑|替换|edit|replace)\s+([\s\S]+?)\s+(?:把|将)?\s*["“‘「『]([\s\S]+?)["”’」』]\s*(?:改成|改为|替换为|替换成|为|to|with)\s*["“‘「『]([\s\S]+?)["”’」』]\s*[。.!！]?$/i.exec(text)
  if (!match) return null
  const target = cleanToken(match[1])
  const path = asFilePath(singlePathValue(target.value, target.quoted))
  return path ? { path, oldText: match[2], newText: match[3] } : null
}

function singlePathValue(value, quoted) {
  if ((value.match(/[A-Za-z]:[\\/]/g) ?? []).length > 1) return ""
  if (/\s+(?:[A-Za-z]:[\\/]|\\\\)/.test(value)) return ""
  if (quoted || !/\s/.test(value)) return value
  if (!/^([A-Za-z]:[\\/]|\\\\)/.test(value)) return ""
  if (!/[\\/]$/.test(value) && !/\.[A-Za-z0-9]{1,10}$/.test(value)) return ""
  return value
}

function browserCode(url) {
  return `new_tab(${JSON.stringify(url)})\nwait_for_load()\nprint(page_info())`
}

function cleanRepo(value) {
  return /^[\w.-]+\/[\w.-]+$/.test(value) ? value : ""
}

function cleanRepoPath(value) {
  const path = String(value ?? "").replace(/\\/g, "/")
  return path && !path.startsWith("/") && !path.split("/").includes("..") ? path : ""
}

/** 该类意图在给定 schema 下可用的参数键；null = 该工具用不了（键对不上）。 */
function argKeyFor(kind, props) {
  // schema 未知（没给 props / properties 为空）⇒ 老默认键，既有行为与探针不变
  if (props === undefined || props.length === 0) return LEGACY_ARG_KEY[kind]
  return ARG_KEYS[kind].find((k) => props.includes(k)) ?? null
}

/**
 * messages：OpenAI 形态消息数组。
 * tools：客户端实际提供的工具（normalizeClientTools 结果 `[{name,props}]`，或旧的纯名字数组）。
 * 返回 { tool, args } 或 null（null = 照常走上游）。
 */
export function routeLocalAction(messages, tools) {
  if (!Array.isArray(messages) || !Array.isArray(tools) || !tools.length) return null
  const index = indexTools(tools)
  /** 取第一个存在且**参数键可用**的候选工具；props 已知但没一个候选键 ⇒ 该工具不可用。 */
  const choose = (kind, cands) => {
    for (const n of cands) {
      for (const [name, props] of index) {
        if (!matchesToolName(name, n)) continue
        if (kind === "browser" && matchesToolName(name, "browser_exec")) {
          if (props === undefined || props.includes("code")) return { tool: name, key: "code", props }
          continue
        }
        const key = argKeyFor(kind, props)
        if (key) return { tool: name, key, props }
      }
    }
    return null
  }

  // 取最后一条真实 user（跳过 harness reminder）；其后有 tool 结果 ⇒ 工具回合，不路由
  let idx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role === "user" && !isReminder(m)) { idx = i; break }
  }
  if (idx < 0) return null
  for (let i = idx + 1; i < messages.length; i++) {
    const message = messages[i]
    if (message?.role === "tool" || message?.role === "function") return null
    if (message?.role === "assistant" && (message.tool_calls?.length || message.function_call)) return null
  }

  const text = flattenContent(messages[idx].content).trim()
  if (!text || text.length > MAX_CHARS) return null   // 长消息通常是复合任务，交给模型
  if (MUSIC_RE.test(text)) return null                // 音乐域闸门：创作请求不当系统指令
  if (hasUnclosedQuote(text)) return null

  const s = text.replace(POLITE_RE, "")
  const shell = choose("shell", SHELL_TOOLS)
  const githubRead = GITHUB_READ_VERB_RE.exec(s)
  if (githubRead) {
    const reader = choose("githubRead", GITHUB_READ_TOOLS)
    const repo = cleanRepo(githubRead[1])
    const path = cleanRepoPath(githubRead[2])
    if (reader && repo && path && reader.props?.includes("repo")) return { tool: reader.tool, args: { repo, [reader.key]: path } }
  }
  const githubWrite = GITHUB_WRITE_VERB_RE.exec(s)
  if (githubWrite) {
    const writer = choose("githubWrite", GITHUB_WRITE_TOOLS)
    const repo = cleanRepo(githubWrite[1])
    const path = cleanRepoPath(githubWrite[2])
    const content = cleanToken(githubWrite[3]).value
    if (writer && repo && path && content && writer.props?.includes("repo") && writer.props?.includes("content") && writer.props?.includes("message")) {
      return { tool: writer.tool, args: { repo, [writer.key]: path, content, message: `Update ${path}` } }
    }
  }
  const githubPush = GITHUB_PUSH_VERB_RE.exec(s)
  if (githubPush) {
    const pusher = choose("githubPush", GITHUB_PUSH_TOOLS)
    const local = cleanToken(githubPush[1])
    const directory = asDirPath(singlePathValue(local.value, local.quoted))
    const repo = cleanRepo(githubPush[2])
    if (pusher && directory && repo && pusher.props?.includes("repo") && pusher.props?.includes("files") && pusher.props?.includes("message")) {
      const args = { repo, [pusher.key]: directory, files: ["README.md"], message: "Update README.md" }
      if (githubPush[3] && pusher.props.includes("branch")) args.branch = githubPush[3]
      return { tool: pusher.tool, args }
    }
  }
  const writeRequest = parseContentCommand(s, "写入|写|创建文件|新建文件|write|create")
  if (writeRequest) {
    const writer = choose("write", WRITE_TOOLS)
    const contentKey = writer && contentKeyFor(writer.props ?? [])
    if (writer && contentKey) return { tool: writer.tool, args: { [writer.key]: writeRequest.path, [contentKey]: writeRequest.content } }
  }
  const editRequest = parseEditCommand(s)
  if (editRequest) {
    const editor = choose("edit", EDIT_TOOLS)
    const keys = editor && replacementKeysFor(editor.props ?? [])
    if (editor && keys) return { tool: editor.tool, args: { [editor.key]: editRequest.path, [keys[0]]: editRequest.oldText, [keys[1]]: editRequest.newText } }
  }
  // 未加引号的目标含空格 ⇒ 默认视为多目标/不明确，放弃（引号包裹的带空格路径是显式单目标）
  const single = (v, quoted) => (quoted || !/\s/.test(v)) ? v : null
  // ⚠ 例外（0.2.10 实测补）：Windows 路径天然带空格（"D:\DSH NEXT\…"），用户很少加引号。
  //   只要整体是一个**显式绝对路径形状**（盘符或 UNC 开头），空格在路径里是正常字符，
  //   不能当多目标否掉——否则最常见的 `列一下 D:\…\workspace\` 全部漏判。
  //   仍拒绝：不以盘符/UNC 开头、或形状不像路径（无结尾分隔符且末段无扩展名）的带空格目标。
  const singlePath = (v, quoted) => {
    // 0.2.16：多目标闸门对引号包裹同样生效（「读一下 "D:\a.md D:\b.md"」曾拼假路径）
    if ((v.match(/[A-Za-z]:[\\/]/g) ?? []).length > 1) return null
    if (/\s+(?:[A-Za-z]:[\\/]|\\\\)/.test(v)) return null
    if (quoted) return v
    if (!/\s/.test(v)) return v
    if (!/^([A-Za-z]:[\\/]|\\\\)/.test(v)) return null
    if (!/[\\/]$/.test(v) && !/\.[A-Za-z0-9]{1,10}$/.test(v)) return null
    return v
  }

  // ① 打开网页：浏览器类工具用它的 url 键（宿主 schema 里没有 url 时不硬塞 → pwsh 回落）
  const um = URL_VERB_RE.exec(s)
  if (um) {
    const { value, quoted } = cleanToken(um[1])
    // 0.2.37：URL 多目标闸门（0.2.16 修过路径同类问题，URL 分支漏了）：
    // 「打开 https://a.com,https://b.com」旧版拼成一个假 URL 发给浏览器。
    // 只拦「逗号后是另一个 URL/域名」与 、/; 分隔；查询串里的裸逗号（?a=1,2）不误伤。
    const multiUrl = (value.match(/https?:\/\//gi) ?? []).length > 1
      || /[、;]/.test(value)
      || /,\s*(?:https?:\/\/|[a-z0-9-]+\.)/i.test(value)
    const url = multiUrl ? null : asUrl(single(value, quoted) ?? "")
    if (url) {
      const bt = choose("browser", BROWSER_TOOLS)
      if (bt) {
        if (matchesToolName(bt.tool, "browser_exec") && (bt.props === undefined || bt.props.includes("code"))) return { tool: bt.tool, args: { code: browserCode(url) } }
        return { tool: bt.tool, args: { [bt.key]: url } }
      }
      if (shell) return { tool: shell.tool, args: { [shell.key]: `Start-Process '${escPS(url)}'` } }
      return null
    }
  }
  const page = PAGE_VERB_RE.exec(s)
  if (page) {
    const target = cleanToken(page[1])
    const url = target.value ? asUrl(single(target.value, target.quoted) ?? "") : ""
    const browser = choose("browser", BROWSER_TOOLS)
    if (browser && matchesToolName(browser.tool, "browser_exec") && (browser.props === undefined || browser.props.includes("code"))) {
      return { tool: browser.tool, args: { code: url ? browserCode(url) : "print(page_info())" } }
    }
    if (url && browser) return { tool: browser.tool, args: { [browser.key]: url } }
  }
  // ② 列目录（先于读文件：结尾分隔符的目标是目录，不是文件）
  const lm = LIST_VERB_RE.exec(s)
  if (lm) {
    const { value, quoted } = cleanToken(lm[1])
    const path = asDirPath(singlePath(value, quoted) ?? "")
    if (path) {
      const lt = choose("list", LIST_TOOLS)
      if (lt) return { tool: lt.tool, args: { [lt.key]: path } }
      if (shell) return { tool: shell.tool, args: { [shell.key]: `Get-ChildItem -LiteralPath '${escPS(path)}'` } }
      return null
    }
  }
  // ③ 读文件：宿主真实 read 工具要 file_path，MCP 风格工具常见 path —— 按 schema 选键
  const rm = READ_VERB_RE.exec(s)
  if (rm) {
    const { value, quoted } = cleanToken(rm[1])
    const path = asFilePath(singlePath(value, quoted) ?? "")
    if (path) {
      const rt = choose("read", READ_TOOLS)
      if (rt) return { tool: rt.tool, args: { [rt.key]: path } }
      if (shell) return { tool: shell.tool, args: { [shell.key]: `Get-Content -LiteralPath '${escPS(path)}'` } }
      return null
    }
  }
  // ④ 跑命令：只允许 pwsh 系。引号内是显式指令原样取；无引号首词命中白名单（含单词命令）
  const xm = RUN_VERB_RE.exec(s)
  if (xm && shell) {
    let cmd = xm[1].trim().replace(/[。，、；!?！？]+$/, "").trim()
    const pair = QUOTE_PAIRS.find(([a, b]) => cmd.length >= 2 && cmd.startsWith(a) && cmd.endsWith(b))
    if (pair) {
      // 0.2.40（R5-6）：多段引号命令（`"Get-Date" "extra"`）首尾同引号但内部还有同种
      // 引号，剥壳会合成损坏语法（`Get-Date" "extra`）。内部含同种引号 ⇒ 不是单段，
      // 宁可漏判走上游（复合命令闸门仍生效，无注入面）。
      const inner = cmd.slice(1, -1)
      if (inner.includes(pair[0])) return null
      cmd = inner.trim()
    }
    else if (!CMD_FIRST_RE.test(cmd.split(/\s+/)[0])) return null
    // 0.2.18（第四轮真机实证）：白名单只保证**首词**无害，复合命令会把第二段任意命令
    // 带进本地合成（`Get-ChildItem 'D:\x'; Remove-Item D:\y` 曾零上游直接合成）。
    // 分号/管道/后台/&/反引号/子表达式/换行/重定向一律放行走上游——宁可漏判不可错判；
    // 普通变量展开（$env:TEMP）仍是单命令，放行。
    if (/[;|&`\n\r<>]|\$\(/.test(cmd)) return null
    if (cmd) return { tool: shell.tool, args: { [shell.key]: cmd } }
  }
  return null
}
