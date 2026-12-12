import assert from "node:assert/strict"
import test from "node:test"
import { dailyUsageWindow } from "./src/daily-usage.mjs"

// 0.2.44：magpie 0.1.5560 真实口径是「已用百分比数值」（见 Marvis used=83.88）。
test("BUG #497: today quota used is a percent number that magpie routes on", () => {
  const w = dailyUsageWindow({ spent: 902, balance: 9984 })
  assert.equal(w.amount, 902)
  assert.equal(w.limit, 10886)
  assert.ok(w.used > 8.2 && w.used < 8.4, `used=${w.used} must be ~8.29 percent`)
  assert.match(w.display, /902 \/ 10886 · 剩余 91\.7%/)
})

test("BUG #497: exhausted quota reports used=100, not 1", () => {
  const w = dailyUsageWindow({ spent: 500, balance: 0 })
  assert.equal(w.used, 100)
  assert.match(w.display, /剩余 0%/)
})
