import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"

const SRC = fs.readFileSync(new URL("./index.mjs", import.meta.url), "utf8")

test("BUG #469: 邀请人数不得作为额度窗口进入 windows（否则 GUI 显示剩余 0 人）", () => {
  assert.ok(!SRC.includes('windows.push({ name: "邀请进度"'), "邀请进度不得 push 进 windows")
  assert.ok(!SRC.includes('quotaHint:'), "省略宿主不读取的扩展字段")
  const usage = SRC.slice(SRC.indexOf('async usage('), SRC.indexOf('async action('))
  assert.ok(!usage.includes('await referralProgress('), "usage 不白读邀请数据，按钮按需读取")
})
