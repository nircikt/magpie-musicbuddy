// test-r4-checks.mjs -- permanent round-4 (0.2.39) regression gate.
//
// Reads the REAL files from disk (scripts, tests, docs) -- no re-implemented
// copies -- so reverting any round-4 fix turns this file red:
//   1. scripts/check.mjs: cross-platform relative paths (path.relative + sep
//      normalized to "/"), src/ prefix check, test-file exclusion regex
//      /^test[^/]*\.mjs$/, and the unit step discovering ALL root test*.mjs.
//   2. scripts/verify-release.mjs: provider on-state is a real gate read from
//      `magpie providers` ("switched off" == off), not the plugin-list sub-line
//      (which reads identically on/off) and not a courtesy ok print.
//   3. test.mjs / test-polish.mjs: "today" fixtures use the Beijing day
//      (Date.now()+8h, UTC date), matching src/daily-usage.mjs isToday and
//      independent of the machine TZ; fixture behavior (stamps) is preserved.
//   4. README.md / AGENTS.md: exactly the 4 quota-card buttons
//      (points/hotspot/works/referral-claim), retired buttons gone, the test
//      command covers all test*.mjs, and no stale hardcoded test counts.
//
// Encoding discipline: this file is ASCII-only; Chinese needles are \u-escaped.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { execFileSync } from "node:child_process"
import { isToday } from "./src/daily-usage.mjs"

const root = dirname(fileURLToPath(import.meta.url))
const read = (p) => readFileSync(join(root, p), "utf8")

const BUTTON_IDS = ["points", "hotspot", "works", "referral-claim"]
// Retired card buttons / phrases that must not reappear in user docs:
// xiao-xi-zhong-xin (message center), gong-ju-jia-mu (tool prices),
// yao-qing-ye (invite page), liang-ge-an-niu ("two buttons").
const RETIRED = ["\u6d88\u606f\u4e2d\u5fc3", "\u5de5\u5177\u4ef7\u76ee", "\u9080\u8bf7\u9875", "\u4e24\u4e2a\u6309\u94ae"]
// "## e-du-ka-dong-cha-an-niu" == the quota-card insight buttons heading.
const BTN_HEADING = "## \u989d\u5ea6\u5361\u6d1e\u5bdf\u6309\u94ae"
const BJ_EXPR = "new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)"

test("r4: check.mjs normalizes paths via path.relative + sep, no hardcoded Windows separators", () => {
  const src = read("scripts/check.mjs")
  assert.match(src, /import\s*\{[^}]*\brelative\b[^}]*\}\s*from\s*"node:path"/, "must import relative from node:path")
  assert.match(src, /import\s*\{[^}]*\bsep\b[^}]*\}\s*from\s*"node:path"/, "must import sep from node:path")
  assert.ok(src.includes("relative(root, f)"), "relative paths must come from path.relative(root, f)")
  assert.ok(src.includes('.split(sep).join("/")'), "separators must be normalized to /")
  assert.ok(!src.includes('root + "\\\\"'), 'no root + "\\\\" literal may remain')
  assert.ok(!src.includes('startsWith("src\\\\")'), 'no startsWith("src\\\\") literal may remain')
  assert.ok(src.includes('startsWith("src/")'), "source-dir prefix must use the normalized src/ form")
})

test("r4: check.mjs excludes root test files with /^test[^/]*\\.mjs$/ and runs ALL of them", () => {
  const src = read("scripts/check.mjs")
  assert.ok(src.includes(String.raw`/^test[^/]*\.mjs$/`), "exclusion regex must be the /-based form")
  assert.ok(!src.includes(String.raw`/^test[^\\]*\.mjs$/`), "the old \\-based exclusion regex must be gone")
  assert.ok(!src.includes('"test.mjs", "test-polish.mjs"'), "unit step must not hardcode only the two old files")
  assert.match(src, /readdirSync\(root\)/, "unit step must discover test files from the root dir")
  assert.match(src, /\["--test",\s*\.\.\.testFiles\]/, "unit step must spread the discovered test files")
})

test("r4: verify-release.mjs gates provider on-state via `magpie providers`, not the plugin-list sub-line", () => {
  const src = read("scripts/verify-release.mjs")
  assert.match(src, /sh\("magpie",\s*\["providers"\]\)/, "must read live on/off state from magpie providers")
  assert.match(src, /switched off/, "must treat 'switched off' as the off state")
  assert.match(src, /check\(providerOn/, "provider on-state must be a check() gate, not an ok print")
  assert.ok(!src.includes("if (provider) ok("), "provider state must not be a mere ok print")
  assert.ok(!/check\(\s*!!provider\s*&&\s*\/\\bon\\b\/\.test\(provider\)/.test(src), "the broken plugin-list /\\bon\\b/ sub-line gate must be gone")
  assert.match(src, /check\(\/\\bon\\b\/\.test\(line\)/, "plugin-line on gate must stay")
})

test("r4: both scripts parse, and verify-release usage gate exits 2 without args", () => {
  for (const p of ["scripts/check.mjs", "scripts/verify-release.mjs"]) {
    execFileSync(process.execPath, ["--check", join(root, p)], { stdio: "pipe" })
  }
  let status = 0
  try {
    execFileSync(process.execPath, [join(root, "scripts", "verify-release.mjs")], { stdio: "pipe", encoding: "utf8" })
  } catch (e) { status = e.status }
  assert.equal(status, 2, "no-args invocation must exit 2 (usage)")
})

test("r4: test.mjs today fixtures use the Beijing day, stamps preserved", () => {
  const src = read("test.mjs")
  assert.ok(!src.includes("today.getFullYear()"), "local-date today fixture must be gone")
  assert.ok(!src.includes("now.getFullYear()"), "local-date now fixture must be gone")
  const hits = src.split(BJ_EXPR).length - 1
  assert.ok(hits >= 2, `both fixtures must use the Beijing expression (found ${hits})`)
  assert.ok(src.includes("const stamp = `${today} 10:00:00`"), "10:00 stamp behavior preserved")
  assert.ok(src.includes("const stamp = `${now} 09:00:00`"), "09:00 stamp behavior preserved")
})

test("r4: test-polish.mjs todayStr is the Beijing day", () => {
  const src = read("test-polish.mjs")
  assert.ok(src.includes(`const todayStr = () => ${BJ_EXPR}`), "todayStr must use the Beijing expression")
  assert.ok(!src.includes("d.getFullYear()"), "local-date todayStr body must be gone")
})

test("r4: Beijing fixture formula agrees with the real isToday (behavior, not text)", () => {
  const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  assert.equal(isToday(`${day} 10:00:00`), true, "fixture stamp must count as today")
  assert.equal(isToday(`${day} 09:00:00`), true, "fixture stamp must count as today")
  assert.equal(isToday("2020-01-01 00:00:00"), false, "old dates must not count as today")
})

test("r4: README lists exactly the four quota buttons, retired ones gone", () => {
  const readme = read("README.md")
  const start = readme.indexOf(BTN_HEADING)
  assert.ok(start >= 0, "button section heading must exist")
  const rest = readme.slice(start + BTN_HEADING.length)
  const end = rest.indexOf("\n## ")
  const sec = end >= 0 ? rest.slice(0, end) : rest
  const rows = sec.split("\n").filter((l) => /^\|.*`[a-z-]+`/.test(l))
  assert.equal(rows.length, 4, "button table must have exactly 4 id rows")
  for (const id of BUTTON_IDS) {
    assert.ok(rows.some((r) => r.includes("`" + id + "`")), `button ${id} must be listed`)
  }
  for (const s of RETIRED) {
    assert.ok(!readme.includes(s), `retired button/phrase ${JSON.stringify(s)} must not appear in README`)
  }
})

test("r4: docs test command covers all test*.mjs, no stale counts, regression referenced", () => {
  for (const f of ["README.md", "AGENTS.md"]) {
    const s = read(f)
    assert.ok(s.includes('node --test "test*.mjs"'), `${f} must use the all-files glob command`)
    assert.ok(!/node --test test\.mjs\b/.test(s), `${f} must not pin only test.mjs`)
    assert.ok(!/\b(?:116|330)\b/.test(s), `${f} must not hardcode stale test counts`)
    for (const needle of RETIRED.slice(0, 3)) {
      assert.ok(!s.includes(needle), `${f} must not list retired button ${JSON.stringify(needle)}`)
    }
  }
  const agents = read("AGENTS.md")
  assert.ok(agents.includes("test-r4-checks.mjs"), "AGENTS must reference the permanent regression file")
  for (const id of BUTTON_IDS) {
    assert.ok(agents.includes("`" + id + "`"), `AGENTS must name button ${id}`)
  }
})