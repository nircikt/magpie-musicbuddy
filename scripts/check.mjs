// 统一自检：提交前跑这一个。
//
//   node scripts/check.mjs            静态 + 单测
//   node scripts/check.mjs --smoke    再加真机冒烟（需要登录态）
//
// 退出码 0 = 全过。任何一项失败即 exit 1，不吞。
import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, dirname, extname, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
// 相对路径一律 path.relative + sep 归一成 "/"，不硬编码 Windows "\"（POSIX 上同样成立）。
const relPath = (f) => relative(root, f).split(sep).join("/")
const withSmoke = process.argv.includes("--smoke")
const fails = []
const ok = (name, extra = "") => console.log(`PASS  ${name}${extra ? "  " + extra : ""}`)
const bad = (name, why) => { console.log(`FAIL  ${name}  ${why}`); fails.push(name) }

function run(name, cmd, args) {
  try {
    execFileSync(cmd, args, { cwd: root, stdio: "pipe", encoding: "utf8" })
    ok(name)
    return true
  } catch (e) {
    bad(name, String(e?.stdout ?? "").slice(-400) || String(e?.message ?? e))
    return false
  }
}

// ── 1. 语法 ────────────────────────────────────────────────────────────────
function walk(dir, out = [], { allFiles = false } = {}) {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === ".git" || n === ".code" || n.startsWith("_tmp") || n === "__pycache__" || n === ".cache" || n === "tmp" || n === "temp" || n === "scratch") continue
    const p = join(dir, n)
    if (statSync(p).isDirectory()) walk(p, out, { allFiles })
    else if (allFiles ? [".mjs", ".md", ".json", ".yml", ".yaml", ".txt"].includes(extname(p)) : extname(p) === ".mjs") out.push(p)
  }
  return out
}
const allTextFiles = walk(root, [], { allFiles: true })
for (const f of walk(root)) {
  try { execFileSync(process.execPath, ["--check", f], { cwd: root, stdio: "pipe" }) }
  catch (e) { bad(`语法 ${relPath(f)}`, String(e?.stderr ?? e).slice(0, 200)) }
}
if (!fails.length) ok("语法（全部 .mjs）")

// ── 2. 单测 ────────────────────────────────────────────────────────────────
// 根目录全部 test*.mjs 都跑（test-r4*.mjs 等后续新增自动纳入），不再钉死两个文件。
const testFiles = readdirSync(root)
  .filter((n) => /^test[^/]*\.mjs$/.test(n) && statSync(join(root, n)).isFile())
  .sort()
run("单测", process.execPath, ["--test", ...testFiles])

// ── 3. 文件里不许有裸 NUL（曾经因为用它做 key 分隔符，把 index.mjs 变成二进制文件）──
// ── 3. 文件卫生：裸 NUL / U+FFFD / BOM / 开发机绝对路径 ─────────────────────
// 裸 NUL 曾把 index.mjs 变成二进制文件；中文编辑也曾把源码写成 U+FFFD 而测试仍绿。
{
  const nul = [], fffd = [], bom = [], leak = []
  for (const f of allTextFiles) {
    const rel = relPath(f)
    const buf = readFileSync(f)
    if (buf.includes(0)) nul.push(rel)
    if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) bom.push(rel)
    const s = buf.toString("utf8")
    if (s.includes("\uFFFD")) fffd.push(rel)
    // 源码写死别人的用户目录 = 开发机路径泄漏；测试夹具与脚本注释里的示例路径不算
    const isSource = rel.startsWith("src/") || rel === "index.mjs"
    if (isSource && /[A-Za-z]:\\Users\\/.test(s)) leak.push(rel)
  }
  const line = (name, xs) => xs.length ? bad(name, xs.join(", ")) : ok(name)
  line("无裸 NUL 字节", nul)
  line("无 U+FFFD 替代字符", fffd)
  line("无 BOM", bom)
  line("源码无开发机用户路径", leak)
}

// ── 4. 错误 code 必须来自冻结词表 ──────────────────────────────────────────
{
  const vocab = new Set([
    "sign_in_required", "session_expired", "audit_blocked", "invalid_request",
    "model_not_found", "concurrency_conflict", "rate_limited", "upstream_unavailable",
    "upstream_timeout", "upstream_error", "internal_error", "not_implemented",
  ])
  const src = readFileSync(join(root, "src", "errors.mjs"), "utf8")
  const used = [...src.matchAll(/(?:signInRequired|sessionExpired|missingAccount|invalidRequest|modelNotFound|rateLimited|upstreamUnavailable|upstreamTimeout|upstreamError|internalError|notImplemented|auditBlocked):\s*"([^"]+)"/g)]
    .map((m) => m[1])
  const extra = [...new Set(used.filter((c) => !vocab.has(c)))]
  extra.length ? bad("错误码都在词表内", extra.join(", ")) : ok("错误码都在词表内", `${used.length} 个`)
  // 兜底：源码里手写的 snake_case code 字面量也要在词表内（绕过 CODES 的出最容易漏）
  const hard = []
  for (const f of walk(root)) {
    const base = relPath(f)
    // 测试夹具里的上游业务码/事件码（success、safety_revoke 等）不是本插件自造错误码
    if (f.endsWith("errors.mjs") || /^test[^/]*\.mjs$/.test(base)) continue
    const s = readFileSync(f, "utf8")
    for (const m of s.matchAll(/\bcode:\s*"([a-z][a-z0-9_]{2,})"/g)) {
      if (!vocab.has(m[1])) hard.push(`${base}:${m[1]}`)
    }
  }
  hard.length ? bad("源码无自造错误码", hard.join(", ")) : ok("源码无自造错误码")
}

// ── 5. 契约快照存在 ────────────────────────────────────────────────────────
{
  const snap = join(root, ".code", "contract", "snapshot.txt")
  try {
    const n = readFileSync(snap, "utf8").split("\n").length
    ok("契约基线存在", `${n} 行（node scripts/contract-diff.mjs 可比对）`)
  } catch {
    console.log("SKIP  契约基线未建（需 node scripts/contract-diff.mjs；要有 magpie.exe 路径或 MAGPIE_EXE，以及可用的 Python 3）")
  }
}

// ── 6. manifest 合法性 ──────────────────────────────────────────────────────
{
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const reg = JSON.parse(readFileSync(join(root, "registry-entry.json"), "utf8"))
  const want = []
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]{100,}$/.test(pkg?.magpie?.icon ?? "")) want.push("icon 不是合法 PNG data URL")
  if (pkg?.magpie?.name !== reg?.name) want.push(`显示名不一致：package=${pkg?.magpie?.name} registry=${reg?.name}`)
  const p = pkg?.magpie?.providers?.musicbuddy
  if (p?.id !== "musicbuddy" || !p?.name || !/^https?:\/\//.test(p?.website ?? "")) want.push("magpie.providers.musicbuddy 缺字段")
  // 0.2.38：源码链接元数据 —— 缺 repository/homepage 时 GUI 插件页不显示「源码」按钮
  // （用户实测报过）。与本机其他插件（howtofix/marvis/freepi）同口径。
  if (!/^git\+https:\/\/github\.com\/nircikt\/magpie-musicbuddy\.git$/.test(pkg?.repository?.url ?? "")) want.push("repository.url 缺失或不是本仓库")
  if (!/^https:\/\/github\.com\/nircikt\/magpie-musicbuddy/.test(pkg?.homepage ?? "")) want.push("homepage 缺失或不是本仓库")
  want.length ? bad("manifest 合法", want.join("；")) : ok("manifest 合法")
}

// ── 7. 真机冒烟（可选）─────────────────────────────────────────────────────
if (withSmoke) run("真机冒烟", process.execPath, [join(root, "scripts", "smoke.mjs")])

console.log(fails.length ? `\n失败 ${fails.length} 项` : "\n全部通过")
process.exit(fails.length ? 1 : 0)
