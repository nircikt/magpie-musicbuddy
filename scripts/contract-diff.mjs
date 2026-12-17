// magpie 升级后自动比对插件契约有没有变。
//
// 用法：
//   node scripts/contract-diff.mjs [magpie.exe]        比对，有变化 exit 1
//   node scripts/contract-diff.mjs --update            用当前版本覆盖基线
//
// 为什么需要它：插件契约是嵌在 magpie 二进制里的源码。magpie 发新版可能改字段名或语义，
// 而插件不会因此报错 —— 只会静默少一块能力（比如 limit.context 改名后窗口就传不出去）。
// 没有这个脚本，只能等用户报「模型上下文显示 0」才发现。
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const SNAP = join(root, ".code", "contract", "snapshot.txt")
const PY = join(root, "scripts", "extract-contract.py")
const update = process.argv.includes("--update")

/** magpie 可执行文件：显式参数 > MAGPIE_EXE 环境变量 > PATH 里能找到的 magpie。
 *  ⚠ 不写死任何本机绝对路径（源码里留 C:\Users\<某人>\... 等于泄漏开发机路径，
 *  换个机器/用户就直接 exit 2，契约基线永远建不起来）。 */
function resolveExe() {
  const arg = [process.argv[3], process.argv[2]].find((a) => a && !a.startsWith("--"))
  if (arg) return arg
  if (process.env.MAGPIE_EXE) return process.env.MAGPIE_EXE
  const names = process.platform === "win32" ? ["magpie.exe"] : ["magpie"]
  for (const dir of String(process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue
    for (const name of names) {
      const p = join(dir, name)
      if (existsSync(p)) return p
    }
  }
  return ""
}

const EXE = resolveExe()

if (!existsSync(PY)) {
  console.error("缺 scripts/extract-contract.py")
  process.exit(2)
}
if (!EXE || !existsSync(EXE)) {
  console.error(
    `找不到 magpie 可执行文件${EXE ? `：${EXE}` : ""}\n` +
    `用法：node scripts/contract-diff.mjs <magpie.exe>\n` +
    `或用环境变量：$env:MAGPIE_EXE = "D:\\magpie\\magpie.exe"（也可把 magpie 放进 PATH）`,
  )
  process.exit(2)
}

let raw
const FULL = join(root, "scripts", "magpie-plugin-contract-full.txt")
/** Python 3 候选：显式 PYTHON > PATH 启动器 > Windows 常见安装目录（含 D 盘）。
 *  商店版 python 别名在 PATH 里但运行时直接报错，必须继续尝试后面的真实解释器。 */
function pythonCandidates() {
  const out = []
  if (process.env.PYTHON) out.push(process.env.PYTHON)
  out.push("python", "python3", "py")
  if (process.platform === "win32") {
    const roots = [
      "D:\\", "C:\\",
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs", "Python") : "",
      process.env.ProgramFiles || "",
    ].filter(Boolean)
    for (const root of roots) {
      let names = []
      try { names = readdirSync(root) } catch { continue }
      for (const name of names) {
        if (!/^Python\d+/i.test(name)) continue
        const p = join(root, name, "python.exe")
        if (existsSync(p)) out.push(p)
      }
      const direct = join(root, "python.exe")
      if (existsSync(direct)) out.push(direct)
    }
  }
  return [...new Set(out)]
}
try {
  let lastErr = null
  for (const cmd of pythonCandidates()) {
    try {
      execFileSync(cmd, [PY, EXE], {
        encoding: "utf8",
        maxBuffer: 128 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      })
      lastErr = null
      break
    } catch (e) { lastErr = e }
  }
  if (lastErr) throw lastErr
  // extract-contract.py 把正文写进同目录的 magpie-plugin-contract-full.txt，
  // stdout 只是摘要 —— 摘要比对毫无意义，必须读正文。
  raw = readFileSync(FULL, "utf8")
} catch (e) {
  console.error("抽取契约失败（需要可用的 Python 3）：", e?.message ?? e)
  process.exit(2)
}

// 只留「行」做集合比对：抽取结果夹着二进制噪声，逐行比反而更稳
const now = raw.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean)
const nowSet = new Set(now)

mkdirSync(dirname(SNAP), { recursive: true })

if (update || !existsSync(SNAP)) {
  writeFileSync(SNAP, now.join("\n"))
  console.log(`${update ? "已更新" : "已写入"}基线：${SNAP}（${now.length} 行）`)
  process.exit(0)
}

const was = readFileSync(SNAP, "utf8").split("\n").filter(Boolean)
const wasSet = new Set(was)
const added = now.filter((l) => !wasSet.has(l))
const removed = was.filter((l) => !nowSet.has(l))

if (!added.length && !removed.length) {
  console.log(`契约无变化（${now.length} 行）`)
  process.exit(0)
}

console.log(`契约有变化：+${added.length} / -${removed.length}`)
for (const l of added.slice(0, 40)) console.log("  +", l.slice(0, 160))
for (const l of removed.slice(0, 40)) console.log("  -", l.slice(0, 160))
if (added.length > 40 || removed.length > 40) console.log(`  …（各只列前 40 行）`)
console.log("\n确认无影响后跑：node scripts/contract-diff.mjs --update")
process.exit(1)
