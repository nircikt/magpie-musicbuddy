#!/usr/bin/env node
// 一条命令完成：magpie plugin add → 等 provider 注册 → 必要时重启宿主 → provider test。
//
//   node scripts/install-magpie.mjs
//   node scripts/install-magpie.mjs --no-restart
//   node scripts/install-magpie.mjs --spec github:nircikt/magpie-musicbuddy#<sha>
//
// 环境变量：MAGPIE_SPEC、MAGPIE_EXE、MAGPIE_URL。

import { execFileSync, spawn } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : ""
}
const noRestart = flag("--no-restart")
const noAdd = flag("--no-add")
const waitSec = flag("--wait") ? (Number(value("--wait")) || 10) : 0
const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
const spec = value("--spec") || process.env.MAGPIE_SPEC || `github:nircikt/magpie-musicbuddy#${head}`

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", ...opts })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function providerVisible() {
  try {
    return /musicbuddy/i.test(run("magpie", ["providers"]))
  } catch {
    return false
  }
}

function pluginSpec() {
  try {
    const line = run("magpie", ["plugin", "list"]).split(/\r?\n/)
      .find((l) => /magpie-musicbuddy/i.test(l))
    return line ? line.trim().split(/\s+\(/)[0].replace(/^>\s*/, "") : ""
  } catch {
    return ""
  }
}

function magpieStatus() {
  try { return JSON.parse(run("magpie", ["status", "--json"])) } catch { return null }
}

async function waitProvider(ms = 30_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (providerVisible()) return true
    await sleep(1000)
  }
  return false
}

function exeOfPid(pid) {
  if (process.env.MAGPIE_EXE) return process.env.MAGPIE_EXE
  if (process.platform === "win32") {
    try {
      return run("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).Path`]).trim()
    } catch { return "" }
  }
  try {
    return execFileSync("readlink", ["-f", `/proc/${Number(pid)}/exe`], { encoding: "utf8" }).trim()
  } catch { return "" }
}

async function restartHost() {
  const st = magpieStatus()
  if (!st?.pid) throw new Error("magpie status 没有 pid")
  const exe = exeOfPid(st.pid)
  if (!exe) throw new Error("找不到 Magpie 可执行文件；请设置 MAGPIE_EXE")
  if (waitSec > 0) {
    console.log(`waiting ${waitSec}s before restart (--wait)`)
    await sleep(waitSec * 1000)
  }
  console.log(`restarting Magpie ${st.role || ""} pid ${st.pid}`)
  try { process.kill(st.pid) } catch {}
  await sleep(2500)
  spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: true }).unref()
  await sleep(5000)
}

const beforeSpec = pluginSpec()
if (!noAdd) {
  console.log(`magpie plugin add ${spec}`)
  run("magpie", ["plugin", "add", spec], { stdio: "inherit" })
}

const afterSpec = pluginSpec()
const changed = !beforeSpec || beforeSpec !== afterSpec
if (!noRestart && (!providerVisible() || changed)) await restartHost()
let visible = await waitProvider(noAdd ? 5000 : 30_000)
if (!visible) {
  console.error("FAIL: provider musicbuddy 未出现；可重试或检查 magpie providers")
  process.exit(2)
}

try { run("magpie", ["provider", "on", "musicbuddy"], { stdio: "inherit" }) } catch {}
console.log("== provider test ==")
run("magpie", ["provider", "test", "musicbuddy"], { stdio: "inherit" })
console.log("PASS: MusicBuddy installed and provider on")
