import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"

const SRC = fs.readFileSync(new URL("./index.mjs", import.meta.url), "utf8")

test("BUG #469: 邀请人数不得作为额度窗口进入 windows（否则 GUI 显示剩余 0 人）", () => {
  assert.ok(!SRC.includes('windows.push({ name: "邀请进度"'), "邀请进度不得 push 进 windows")
  assert.ok(SRC.includes('outQuotaHint = inviteWindow.display'), "邀请信息只进非窗口字段")
  assert.ok(SRC.includes('quotaHint: outQuotaHint || undefined'), "额度卡仍保留邀请提示字段")
})
