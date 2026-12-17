#!/usr/bin/env node
// verify-release.mjs — one-command proof that a plugin release is real.
// See references/battle-tested.md V1: never claim "merged / tagged / installed"
// without this passing with exit 0.
//
//   node scripts/verify-release.mjs <repoDir> <tag|--sha> [magpieSpecSubstring]
//
// Checks, all against live state:
//   1. working tree clean
//   2. HEAD == the tag's commit                 (tag points at the real code)
//   3. package.json version == tag minus "v"    (no version drift)
//   4. GitHub Release exists and is not a draft
//   5. the Release tag commit == local HEAD     (Release built from that code)
//   6. magpie has the plugin registered and its provider is on
//   7. the registered spec resolves to this version (local path or github sha)
// Exit 0 only when every check passes.

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const [repoDir, tagArg, specNeedle] = process.argv.slice(2)
if (!repoDir || !tagArg) {
  console.error("usage: node scripts/verify-release.mjs <repoDir> <tag|--sha> [magpieSpecSubstring]")
  process.exit(2)
}
const tagless = tagArg === "--sha" || tagArg === "-s"
const tag = tagless ? "" : tagArg

const fails = []
const ok = (m) => console.log("  ok   " + m)
const bad = (m) => { fails.push(m); console.log("  FAIL " + m) }
const check = (cond, m) => (cond ? ok(m) : bad(m))

const git = (...a) => execFileSync("git", a, { cwd: repoDir, encoding: "utf8" }).trim()
// api.github.com usually works without the proxy while codeload/github.com git
// transport is flaky; clear the proxy so gh reads the live refs directly.
const sh = (cmd, args) =>
  execFileSync(cmd, args, { encoding: "utf8", env: { ...process.env, HTTPS_PROXY: "", HTTP_PROXY: "", ALL_PROXY: "" } }).trim()

console.log("== 1. working tree ==")
const dirty = git("status", "--porcelain")
check(dirty === "", dirty === "" ? "clean" : "dirty:\n" + dirty)

const head = git("rev-parse", "HEAD")
if (tagless) {
  console.log("== 2. remote branch points at HEAD (tagless) ==")
  try {
    const remote = git("config", "--get", "remote.origin.url")
    const refs = execFileSync("git", ["ls-remote", remote, "refs/heads/*"], { cwd: repoDir, encoding: "utf8" }).trim()
    const hashes = refs.split(/\r?\n/).map((l) => l.split(/\s+/)[0]).filter(Boolean)
    check(hashes.includes(head), `remote heads contain local HEAD ${head.slice(0, 7)}`)
  } catch (e) { bad("remote branch lookup failed: " + String(e.message).split("\n")[0]) }
} else {
  console.log("== 2. tag points at HEAD ==")
  let tagSha = ""
  try { tagSha = git("rev-list", "-n1", tag) } catch { bad("tag missing locally: " + tag) }
  check(tagSha === head, `HEAD ${head.slice(0, 7)} == ${tag} ${tagSha.slice(0, 7)}`)
}

console.log("== 3. version agrees ==")
const pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"))
const want = tagless ? pkg.version : tag.replace(/^v/, "")
if (tagless) {
  const changelog = readFileSync(join(repoDir, "CHANGELOG.md"), "utf8")
  check(changelog.includes(`## ${pkg.version} `), `CHANGELOG contains ${pkg.version}`)
  // 版本必须相对上一个提交递增；否则“安装版本 == package 版本”只是自证。
  try {
    const prev = JSON.parse(execFileSync("git", ["show", "HEAD^:package.json"], { cwd: repoDir, encoding: "utf8" }))
    const key = (v) => String(v).split(".").map((n) => Number(n) || 0)
    const a = key(prev.version)
    const b = key(pkg.version)
    let gt = false
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if ((b[i] || 0) > (a[i] || 0)) { gt = true; break }
      if ((b[i] || 0) < (a[i] || 0)) break
    }
    if (prev.version === pkg.version) {
      // docs-only follow-up（例如 pin README）允许版本不变，但 package.json 不能有改动。
      const changed = execFileSync("git", ["diff", "--name-only", "HEAD^", "HEAD", "--", "package.json"], { cwd: repoDir, encoding: "utf8" }).trim()
      check(!changed, `version ${pkg.version} unchanged only with docs-only follow-up`)
    } else {
      check(gt, `package version ${pkg.version} > previous ${prev.version}`)
    }
  } catch {}
  const readme = readFileSync(join(repoDir, "README.md"), "utf8")
  const pin = (readme.match(/#([0-9a-f]{7,40})/i) || [])[1] || ""
  let pinOk = !!pin && head.startsWith(pin)
  if (!pinOk && pin) {
    try { execFileSync("git", ["merge-base", "--is-ancestor", pin, head], { cwd: repoDir }); pinOk = true } catch {}
  }
  check(pinOk, `README install pin ${pin || "(missing)"} is HEAD or an ancestor (docs-only follow-up allowed)`)
} else {
  check(pkg.version === want, `package.json ${pkg.version} == ${want}`)
}

console.log(tagless ? "== 4/5. GitHub Release skipped (SHA direct push) ==" : "== 4/5. GitHub Release ==")
const remote = git("config", "--get", "remote.origin.url")
const slug = (remote.match(/github\.com[:/]([^/]+\/[^/.]+)/) || [])[1]
let rel = null
if (!tagless) {
  try {
    rel = JSON.parse(sh("gh", ["release", "view", tag, "--repo", slug, "--json", "tagName,isDraft,url"]))
  } catch (e) { bad("gh release view failed: " + String(e.message).split("\n")[0]) }
}
if (rel) {
  check(rel.isDraft === false, "release published (not draft): " + rel.url)
  try {
    const ref = JSON.parse(sh("gh", ["api", `repos/${slug}/git/ref/tags/${tag}`]))
    let remoteSha = ref.object.sha
    if (ref.object.type === "tag") {
      remoteSha = JSON.parse(sh("gh", ["api", `repos/${slug}/git/tags/${remoteSha}`])).object.sha
    }
    check(remoteSha === head, `remote tag commit ${remoteSha.slice(0, 7)} == local HEAD`)
  } catch (e) { bad("remote tag lookup failed: " + String(e.message).split("\n")[0]) }
}

console.log("== 6/7. magpie install ==")
try {
  const list = sh("magpie", ["plugin", "list"])
  const lines = list.split(/\r?\n/)
  const needle = specNeedle || slug.split("/")[1]
  const idx = lines.findIndex((l) => l.includes(needle) && !l.includes("keepalive"))
  if (idx < 0) bad("plugin not registered: " + needle)
  else {
    const line = lines[idx]
    check(/\bon\b/.test(line), "registered and on: " + line.trim())
    // the spec may contain spaces (local path); the tail is "[ (pkgname x.y.z) ] on|off"
    const parsed = line.trim().match(/^(.*?)(?:\s+\(([^)]*)\))?\s+(on|off)\s*$/)
    const spec = parsed ? parsed[1].trim() : line.trim()
    const shown = parsed && parsed[2] ? (parsed[2].match(/(\d+\.\d+\.\d+)/) || [])[1] : undefined
    if (shown) check(shown === want, `magpie reports version ${shown} == ${want}`)
    if (/^[A-Za-z]:[\\/]/.test(spec)) {
      const installed = JSON.parse(readFileSync(join(spec, "package.json"), "utf8"))
      check(installed.version === want, `local-path spec version ${installed.version} == ${want}`)
      const installedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: spec, encoding: "utf8" }).trim()
      check(installedHead === head, "installed tree == released commit")
    } else {
      const sha = (spec.match(/#([0-9a-f]{7,40})/) || [])[1]
      let specOk = !!sha && head.startsWith(sha)
      if (!specOk && sha) {
        // docs-only follow-up 允许安装 spec 是 HEAD 的祖先，只要 package.json 没变。
        try {
          execFileSync("git", ["merge-base", "--is-ancestor", sha, head], { cwd: repoDir })
          const changed = execFileSync("git", ["diff", "--name-only", sha, head, "--", "package.json"], { cwd: repoDir, encoding: "utf8" }).trim()
          specOk = !changed
        } catch {}
      }
      check(specOk, `github spec sha ${sha || "(missing)"} matches HEAD or is a docs-only ancestor`)
      const pj = join(process.env.USERPROFILE || process.env.HOME, ".config", "magpie", "plugins", "node_modules", pkg.name, "package.json")
      try {
        const installed = JSON.parse(readFileSync(pj, "utf8"))
        check(installed.version === want, `installed package version ${installed.version} == ${want}`)
      } catch { bad("installed package.json unreadable: " + pj) }
    }
    const provider = lines.slice(idx + 1).find((l) => /^\s+\S+\s+\(/.test(l))
    // Provider on/off is NOT reflected in `magpie plugin list` — its provider
    // sub-line reads identically whether the provider is on or off. The real
    // state lives in `magpie providers`: off reads "○ switched off", on reads
    // "● signed in …" / "● ready". Gate on that live state, not the sub-line.
    const providerId = (provider && provider.trim().match(/^(\S+)\s+\(/)?.[1]) || needle
    let provRow = ""
    try {
      const provs = sh("magpie", ["providers"]).split(/\r?\n/)
      const idRe = new RegExp("\\b" + providerId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b")
      provRow = provs.find((l) => idRe.test(l) && /signed in|switched off|ready|no account/i.test(l)) || ""
    } catch (e) { bad("magpie providers failed: " + String(e.message).split("\n")[0]) }
    const providerOn = !!provRow && !/switched off/i.test(provRow)
    check(providerOn, providerOn ? "provider on: " + provRow.trim() : "provider not on (magpie providers): " + (provRow.trim() || "no state row for " + providerId))
  }
} catch (e) { bad("magpie plugin list failed: " + String(e.message).split("\n")[0]) }

console.log("")
console.log(`RESULT: ${fails.length} fail`)
process.exit(fails.length ? 1 : 0)
