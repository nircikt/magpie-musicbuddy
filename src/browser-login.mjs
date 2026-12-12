// 隔离 Chromium 浏览器登录，CDP 轮询 localStorage 抓 musicBuddyHeaderToken
// 借鉴本机 magpie-dumate/src/desktop.mjs 的成熟模式（隔离 profile + 调试端口 + onCapture 回调）；
// 差异：DuMate 抓 cookie，MusicBuddy 抓 localStorage token。
import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { createServer } from "node:net"
import http from "node:http"

// 宿主 --preload 会 patch 全局 fetch 强制走代理；本地 CDP 探测必须用原生 http，绕开 patch。
function httpJson(url, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    // 0.2.37：响应体被截断（有 headers、body 只写一半后 RST/FIN）时，Node 既不发
    // res "end" 也不在 req 上发 "error" —— 旧实现 Promise 永不 settle，登录轮询
    // 永久挂起、finally cleanup 永不执行（Temp profile + 浏览器进程泄漏）。
    // 与 0.2.17/0.2.19 给 cdpSend/cdpOpen 补的 settle 守卫同款，这是第三处。
    let settled = false
    let hard = null
    const finish = (fn, v) => {
      if (settled) return
      settled = true
      if (hard) clearTimeout(hard)
      fn(v)
    }
    const req = http.get(url, (res) => {
      let data = ""
      res.setEncoding("utf8")
      res.on("data", (c) => { data += c })
      res.on("end", () => {
        try { finish(resolve, JSON.parse(data)) } catch { finish(reject, new Error("CDP 响应不是 JSON")) }
      })
      res.on("error", (e) => finish(reject, e))
      // close 且未 complete ⇒ 截断（FIN/RST 都算），立即失败让轮询继续走 deadline 出口
      res.on("close", () => { if (!res.complete) finish(reject, new Error("CDP 响应被截断")) })
    })
    hard = setTimeout(() => {
      try { req.destroy() } catch {}
      finish(reject, new Error("CDP 探测超时"))
    }, timeoutMs)
    req.on("error", (e) => finish(reject, e))
  })
}

const WIN_EXES = [
  "chrome.exe", "msedge.exe", "360ChromeX.exe", "360chrome.exe", "360se.exe",
  "QQBrowser.exe", "Brave.exe", "vivaldi.exe", "opera.exe", "SogouExplorer.exe",
  "2345Explorer.exe", "liebao.exe", "Maxthon.exe", "UCBrowser.exe", "Quark.exe",
]
const CHROMIUM = new Set(WIN_EXES.map((x) => x.toLowerCase()))

export function registryAppPath(exe) {
  if (process.platform !== "win32") return ""
  for (const root of ["HKCU", "HKLM"]) {
    for (const tail of [
      `SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
      `SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`,
    ]) {
      try {
        const out = execFileSync("reg", ["query", `${root}\\${tail}`, "/ve"], { encoding: "utf8", timeout: 5000, windowsHide: true })
        const line = out.split("\n").find((l) => /REG_SZ/i.test(l))
        const path = line?.split("REG_SZ")[1]?.trim()
        if (path && existsSync(path)) return path
      } catch {}
    }
  }
  return ""
}

function regValue(key, value = "/ve") {
  if (process.platform !== "win32") return ""
  try {
    const out = execFileSync("reg", value === "/ve" ? ["query", key, "/ve"] : ["query", key, "/v", value],
      { encoding: "utf8", timeout: 5000, windowsHide: true })
    const line = out.split("\n").find((l) => /REG_SZ/i.test(l))
    return line?.split("REG_SZ")[1]?.trim() ?? ""
  } catch { return "" }
}

function exeFromCommand(cmd) {
  const s = String(cmd ?? "")
  const q = s.match(/"([^"]+\.exe)"/i) || s.match(/([^\s"]+\.exe)/i)
  return q ? q[1] : ""
}

export function findBrowser() {
  const env = process.env
  if (process.platform === "win32") {
    // 系统默认浏览器
    const progId = regValue("HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "ProgId") ||
      regValue("HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice", "ProgId")
    if (progId) {
      for (const root of ["HKCR", "HKLM\\SOFTWARE\\Classes", "HKCU\\Software\\Classes"]) {
        const exe = exeFromCommand(regValue(`${root}\\${progId}\\shell\\open\\command`))
        if (exe && existsSync(exe) && CHROMIUM.has(exe.split(/[\\/]/).pop().toLowerCase())) return { name: `默认浏览器(${progId})`, path: exe }
      }
    }
    const list = []
    const pf = env.PROGRAMFILES || "", pf86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || ""
    const local = env.LOCALAPPDATA || ""
    for (const exe of WIN_EXES) {
      const p = registryAppPath(exe)
      if (p) list.push(p)
    }
    for (const p of [
      win32.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      win32.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      win32.join(local, "Google", "Chrome", "Application", "chrome.exe"),
      win32.join(local, "Chromium", "Application", "chrome.exe"),
      win32.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      win32.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      win32.join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
      win32.join(local, "Tencent", "QQBrowser", "Application", "QQBrowser.exe"),
      win32.join(local, "360ChromeX", "Chrome", "Application", "360ChromeX.exe"),
    ]) if (existsSync(p)) list.push(p)
    const path = list.find((p) => existsSync(p))
    return path ? { name: path.split(/[\\/]/).pop(), path } : null
  }
  for (const p of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    `${env.HOME}/.config/google-chrome/chrome`, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]) {
    if (existsSync(p)) return { name: p, path: p }
  }
  return null
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function cdpSend(ws, id, method, params = {}) {
  return new Promise((resolve, reject) => {
    // 0.2.17（第三轮猎查）：连接关闭/出错/超时都必须 settle。旧版只监听 message——
    // 用户关掉登录窗口或浏览器崩溃时 ws 直接 close，Promise 永不 settle ⇒
    // 登录流程无限挂起，finally cleanup 永远不跑（Temp profile 残留、宿主登录卡死）。
    let settled = false
    const finish = (fn, arg) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.removeEventListener("message", onMessage)
      ws.removeEventListener("close", onClose)
      ws.removeEventListener("error", onClose)
      fn(arg)
    }
    const onMessage = (event) => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (msg.id !== id) return
      if (msg.error) finish(reject, new Error(msg.error.message || "CDP error"))
      else finish(resolve, msg.result)
    }
    const onClose = () => finish(reject, new Error("CDP 连接已关闭（登录窗口被关或浏览器已退出）"))
    const timer = setTimeout(() => finish(reject, new Error("CDP 响应超时")), 10_000)
    ws.addEventListener("message", onMessage)
    ws.addEventListener("close", onClose, { once: true })
    ws.addEventListener("error", onClose, { once: true })
    try { ws.send(JSON.stringify({ id, method, params })) } catch (e) { finish(reject, e) }
  })
}

async function cdpOpen(wsUrl, timeoutMs = 10_000) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    // 0.2.19（第五轮猎查）：open/error 都不来（TCP 通了但 WS 升级挂死）时旧版永不
    // settle —— 登录循环卡在 await 上，deadline 只在迭代间检查，finally cleanup
    // 永远不跑（Temp profile 残留、宿主登录卡死）。超时必须 close + reject。
    const timer = setTimeout(() => {
      try { ws.close() } catch {}
      reject(new Error("CDP WebSocket 连接超时"))
    }, timeoutMs)
    ws.addEventListener("open", () => { clearTimeout(timer); resolve() }, { once: true })
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket 连不上")) }, { once: true })
  })
  return ws
}

/** 纯函数：从进程清单里挑出**属于本登录 profile** 的残留浏览器 PID（导出供测试）。
 *  只认 --user-data-dir 的值与本 profile **精确相等**（带引号/不带引号都认，大小写不敏感、
 *  斜杠与尾分隔符归一）——绝不做子串匹配：musicbuddy-login-abc 不得命中 musicbuddy-login-abcd，
 *  更不得碰用户自己的浏览器（user-data-dir 不同）。仅 win32 使用（POSIX 路径大小写敏感）。 */
export function profileBrowserPids(processes, profile) {
  const norm = (s) => String(s ?? "").replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase()
  const want = norm(profile)
  if (!want) return []
  const out = []
  for (const p of Array.isArray(processes) ? processes : []) {
    const cl = String(p?.commandLine ?? "")
    const name = String(p?.name ?? exeFromCommand(cl).split(/[\\/]/).pop() ?? "").toLowerCase()
    if (!cl || !CHROMIUM.has(name)) continue
    // 0.2.40（R5-4）：Node spawn 在 profile 路径含空格时把**整个参数**包进引号
    // （`"--user-data-dir=<含空格的 profile 路径>"`），flag 前是 `"` 而非空白 ⇒ 旧正则
    // `(?:^|\s)--user-data-dir=` 永不匹配，漏掉持有 profile 锁的主进程（清扫失效、
    // Temp profile 删不掉 + 孤儿调试端口）。先认整参数引号形态，再认值引号/裸形态。
    for (const m of cl.matchAll(/"--user-data-dir=([^"]*)"|(?:^|\s)--user-data-dir=(?:"([^"]*)"|([^\s"]+))(?=\s|$)/g)) {
      if (norm(m[1] ?? m[2] ?? m[3] ?? "") === want) { out.push(p.pid); break }
    }
  }
  return out
}

/** 按本登录 profile 精确清扫残留浏览器进程（win32，0.2.39）。
 *  WMI 侧先按 --user-data-dir 子串粗滤缩小输出，精确判定在 profileBrowserPids（真实源码可测）。
 *  profile 不拼进命令行：无引号/注入面，powershell 自身命令行也不含 profile，不会自匹配自杀。 */
function sweepProfileBrowsers(profile) {
  try {
    const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance -Query "SELECT ProcessId, Name, CommandLine FROM Win32_Process WHERE CommandLine LIKE '%--user-data-dir=%'" | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name; commandLine = $_.CommandLine } } | ConvertTo-Json -Compress`
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: 15_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    })
    let list
    try { list = JSON.parse(String(out || "[]")) } catch { return }
    if (!Array.isArray(list)) list = list ? [list] : []
    for (const pid of profileBrowserPids(list, profile)) {
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue
      try {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 })
      } catch {}
    }
  } catch {}
}

/** CDP 失败后判「浏览器已死」还是「换 target 继续」（0.2.39，导出供测试注入 listPages）。
 *  exitCode 0 可能是启动器转交（spawn 的 exe 把真浏览器转交后自己退出），CDP 也有瞬断——
 *  HTTP /json/list 仍活就不判关闭，重拉活 target；只有进程已退出**且**调试端口无响应才判死。 */
export async function probeAfterCdpError({ port, pageWs, exitCode, listPages }) {
  const list = listPages ?? ((p) => httpJson(`http://127.0.0.1:${p}/json/list`))
  let alive = false
  let next = ""
  try {
    const pages = await list(port)
    if (Array.isArray(pages)) {
      alive = true
      next = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
    }
  } catch {}
  const retargeted = Boolean(next && next !== pageWs)
  return { dead: !alive && exitCode !== null, retargeted, pageWs: retargeted ? next : pageWs }
}

/** CDP Runtime.evaluate 表达式：读 localStorage token + accountId。
 *  导出供测试在 VM 里执行**真实表达式**（不是重抄一份）。 */
export function tokenExpression() {
  return `(() => {
      try {
        const t = localStorage.getItem('musicBuddyHeaderToken')
          || localStorage.getItem('tme-header-token')
          || '';
        let accountId = '';
        try {
          const raw = localStorage.getItem('musicBuddyHeaderToken:account');
          if (raw) {
            const o = JSON.parse(raw);
            // 0.2.37：localStorage 里的 accountId 可能是字符串形态（"5491001"），
            // 旧版 Number.isSafeInteger("5491001") 为 false ⇒ 账号 ID 永远读不到、
            // 登录空转到 5 分钟超时。
            // 0.2.39：只认严格 number / 非空白数字串（与 constants.num 同口径）。
            // Number(true)=1、Number([5491001])=5491001 —— 旧版 Number(o.accountId)
            // 把布尔/数组编造成账号 ID，导入后 X-Account-Id 带假值，上游 401 还误标 expired。
            const v = o ? o.accountId : undefined;
            const n = (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) ? Number(v) : NaN;
            if (Number.isSafeInteger(n) && n > 0 && (!o.token || o.token === t)) accountId = String(n);
          }
        } catch (e) {}
        return { token: String(t || ''), accountId, href: location.href };
      } catch (e) { return { token: '', accountId: '', href: location.href, error: String(e) } }
    })()`
}

/** 失败候选键（R8，导出供测试）：token + accountId 联合键，\u0000 分隔防拼接碰撞。
 *  同一键的失败候选只试一次；accountId 后到（""→有值）或换新 token 都是新键，可再试。
 *  键只存内存 Set，绝不进日志。 */
export function captureCandidateKey(token, accountId) {
  return `${String(token ?? "")}\u0000${String(accountId ?? "")}`
}

/** CDP Runtime.evaluate 读 localStorage token（必须在 musicbuddy.cn 域下执行） */
export async function cdpToken(pageWsUrl) {
  const ws = await cdpOpen(pageWsUrl)
  try {
    const r = await cdpSend(ws, 1, "Runtime.evaluate", { expression: tokenExpression(), returnByValue: true })
    const v = r?.result?.value ?? {}
    return { token: String(v.token ?? "").trim(), accountId: String(v.accountId ?? "").trim(), href: String(v.href ?? "") }
  } finally {
    try { ws.close() } catch {}
  }
}

async function cdpBanner(wsUrl, text, tone = "info") {
  // 0.2.19：cdpSend 失败（超时/连接关闭）时旧版不 close —— 每次失败的 banner
  // 都泄漏一条活 WS 连接。close 挪进 finally，成功失败都释放。
  let ws = null
  try {
    ws = await cdpOpen(wsUrl)
    const payload = JSON.stringify({ text: String(text ?? ""), tone })
    const expr = `(() => {
      const P = ${payload}; const ID = '__mb_login_banner__';
      let el = document.getElementById(ID);
      if (!el) { el = document.createElement('div'); el.id = ID;
        el.style.cssText = ['position:fixed','left:0','right:0','top:0','z-index:2147483647',
          'padding:10px 14px','font:14px/1.5 system-ui,sans-serif','color:#fff',
          'box-shadow:0 2px 10px rgba(0,0,0,.25)','white-space:pre-wrap'].join(';');
        document.documentElement.appendChild(el); }
      el.style.background = P.tone === 'ok' ? '#0a7d33' : P.tone === 'info' ? '#1b5fbf' : '#b3261e';
      el.textContent = P.text; return true;
    })()`
    await cdpSend(ws, 2, "Runtime.evaluate", { expression: expr, returnByValue: true })
  } catch {} finally { try { ws?.close() } catch {} }
}

/**
 * 打开一次性 Chromium profile 登录 musicbuddy.cn，轮询 localStorage token，
 * 拿到后交 onCapture({token, href}) 验证+落盘；onCapture 返回 {done:true,result} 时关闭窗口。
 */
export async function browserTokenLogin({ url, timeoutMs, signal, browser, onCapture }) {
  // 宿主 option() 可能返回 "" / "0" / null —— Date.now()+"" 会变字符串导致循环不跑。
  const ms = Number(timeoutMs)
  const effectiveMs = Number.isFinite(ms) && ms > 1000 ? ms : 5 * 60_000
  const found = browser ?? findBrowser()
  if (!found?.path) throw new Error("没有可用的 Chromium 浏览器（Chrome / Edge / QQ / 360 都没找到）")
  // 0.2.16：profile/端口/spawn 全部移进 try —— 前置失败（mkdtemp 后 freePort reject、
  // spawn 竞态）也走 finally cleanup，不再残留 Temp profile 目录。
  let profile = ""
  let child = null
  let spawnError = null
  let exitCode = null   // 0.2.39：提升到 cleanup 可见 —— exitCode 0 是启动器转交的特征
  const cleanup = () => {
    let treeKilled = false
    if (child && exitCode === null) {
      if (process.platform === "win32") {
        // child.kill() 在 Windows 只结束启动器；Chromium 的主进程与渲染进程会活下来，
        // 占住 profile 目录 → Temp 里每次登录残留一个删不掉的目录。/T 连进程树一起结束。
        try {
          execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore", windowsHide: true, timeout: 10_000,
          })
          treeKilled = true
        } catch {}
      } else {
        try { child.kill("SIGKILL"); treeKilled = true } catch {}
      }
    }
    // 0.2.39：启动器转交的浏览器（exitCode 0）不在 child 进程树里，/T 够不着；进程还活着
    // 但树杀失败时同样可能有残留。按**本登录唯一 profile 路径**精确清扫残留浏览器进程
    // （--user-data-dir 精确相等，见 profileBrowserPids），绝不碰用户自己的浏览器。
    // 非零退出 = 启动失败，没有浏览器可扫，不白花一次 WMI 查询。
    if (profile && process.platform === "win32" && (exitCode === 0 || (!treeKilled && exitCode === null))) {
      sweepProfileBrowsers(profile)
    }
    // Chromium 释放 profile 有几十毫秒延迟；rmSync 自带重试，不必自己写循环
    if (profile) { try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {} }
  }
  const deadline = Date.now() + effectiveMs
  try {
    profile = mkdtempSync(join(tmpdir(), "musicbuddy-login-"))
    const port = await freePort()
    // 浏览器进程显式清掉代理变量，避免它连本地 CDP 端口时绕道代理
    const cleanEnv = { ...process.env }
    for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete cleanEnv[k]
    cleanEnv.NO_PROXY = cleanEnv.no_proxy = "*"
    child = spawn(found.path, [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--no-service-autorun",
      url,
    ], { stdio: "ignore", windowsHide: false, env: cleanEnv })
    // spawn 失败会异步 emit 'error'；无监听器即 uncaughtException 崩宿主进程。接住并快速失败。
    child.on("error", (e) => { spawnError = e })
    // 0.2.19（第五轮猎查）：进程秒退（缺 DLL/参数被拒/杀软拦截）不 emit 'error'，
    // 旧版只轮询调试端口 ⇒ 空转满 5 分钟才报「没有打开调试端口」。跟踪退出码：
    // 非零码 = 确定失败，立即报错；零码可能是启动器转交（真浏览器还活着），
    // 只在「进程已退出 且 HTTP 调试端口也无响应」时才判死（0.2.39），不误杀转交型浏览器。
    child.on("exit", (code) => { exitCode = code ?? -1 })
    let pageWs = ""
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(`浏览器启动失败：${spawnError.message ?? spawnError}`)
      if (exitCode !== null && exitCode !== 0) throw new Error(`浏览器进程提前退出（code ${exitCode}），未能打开调试端口`)
      if (signal?.aborted) throw new Error("登录已取消")
      try {
        const pages = await httpJson(`http://127.0.0.1:${port}/json/list`)
        if (Array.isArray(pages)) {
          pageWs = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? ""
          if (pageWs) break
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 300))
    }
    if (!pageWs) throw new Error("受控浏览器没有打开调试端口（浏览器可能吞掉了 --remote-debugging-port）")

    await cdpBanner(pageWs, "正在等待你在 MusicBuddy 登录…登录成功会自动导入并关闭本窗口。", "info")
    let lastError = ""
    // R8：失败候选去重 —— 同一 token+accountId 只试一次。旧版每 1.5s 拿同一份
    // localStorage 反复打验证/导入，死值无限重试（刷上游也刷横幅）；accountId
    // 后到（""→有值）或换新 token 是新键，允许再试。
    const failedCandidates = new Set()
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(`浏览器启动失败：${spawnError.message ?? spawnError}`)
      if (exitCode !== null && exitCode !== 0) throw new Error(`浏览器进程已退出（code ${exitCode}），登录未完成`)
      if (signal?.aborted) throw new Error("登录已取消")
      const r = await cdpToken(pageWs).catch((e) => ({ token: "", accountId: "", href: "", err: e }))
      // 0.2.39：CDP 失败不再立即判「窗口已关闭」—— exitCode 0 可能是启动器转交（真浏览器
      // 还活着），CDP 也有瞬断。HTTP /json/list 仍活就重拉 target 继续（合并 0.2.38 的
      // retarget 分支）；只有进程已退出且调试端口无响应才判死，立即失败不空转到超时。
      if (r.err) {
        const probe = await probeAfterCdpError({ port, pageWs, exitCode })
        if (probe.dead) throw new Error("登录窗口已关闭（浏览器进程已退出且调试端口无响应），登录未完成")
        if (probe.retargeted) {
          pageWs = probe.pageWs
          await cdpBanner(pageWs, "正在等待你在 MusicBuddy 登录…登录成功会自动导入并关闭本窗口。", "info")
        }
      }
      const { token, accountId, href } = r
      if (token) {
        const candidate = captureCandidateKey(token, accountId)
        if (!failedCandidates.has(candidate)) {
          await cdpBanner(pageWs, "已捕获登录态，正在验证并导入…", "info")
          const r = await onCapture?.({ token, accountId, href })
          if (r?.done) {
            await cdpBanner(pageWs, "导入成功，窗口即将自动关闭。", "ok")
            return { result: r.result }
          }
          failedCandidates.add(candidate)
          lastError = String(r?.error ?? "导入失败")
          await cdpBanner(pageWs, `导入还没成功：${lastError}\n可以在本窗口换号或重新登录再试，窗口会保留。`, "error")
        }
      }
      await new Promise((r) => setTimeout(r, 1500))
    }
    throw new Error(lastError ? `登录未完成：${lastError}` : "登录超时：没有在 localStorage 找到 musicBuddyHeaderToken")
  } finally {
    cleanup()
  }
}

export const _internal = { findBrowser, freePort, cdpOpen, cdpToken, cdpBanner, httpJson, tokenExpression, probeAfterCdpError, profileBrowserPids, sweepProfileBrowsers, captureCandidateKey }
