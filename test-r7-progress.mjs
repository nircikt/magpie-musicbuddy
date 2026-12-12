import assert from "node:assert/strict"
import test from "node:test"
import { dailyUsageWindow } from "./src/daily-usage.mjs"

test("BUG #497: today quota used is a 0..1 progress ratio, not a percent number", () => {
  const w = dailyUsageWindow({ spent: 902, balance: 9984 })
  assert.equal(w.amount, 902)
  assert.equal(w.limit, 10886)
  assert.ok(w.used > 0.08 && w.used < 0.09, `used=${w.used} must be ~8.29% as ratio`)
  assert.match(w.display, /902 \/ 10886 · 剩余 91\.7%/)
})

test("BUG #497: exhausted quota reports used=1, not 100", () => {
  const w = dailyUsageWindow({ spent: 500, balance: 0 })
  assert.equal(w.used, 1)
  assert.match(w.display, /剩余 0%/)
})
