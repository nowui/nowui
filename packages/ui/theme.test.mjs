import assert from "node:assert/strict"
import test from "node:test"
import { deriveTheme, contrast, against, slots } from "./theme.mjs"

test("不以显示精度裁决对比度，未知或互相冲突的承载面须拒绝", () => {
  const result = contrast("#6666ec", "#ffffff", "text")
  assert.equal(result.ratio.toFixed(2), "4.49")
  assert.equal(result.ratio.toFixed(1), "4.5")
  assert.equal(result.passed, false)
  assert.equal(contrast("#6666ec", "#ffffff", "largeText").passed, true)
  assert.equal(contrast("#8989f9", "#ffffff", "boundary").passed, false)
  assert.throws(() => against("text", "#777777", "text", ["#000000", "#777777", "#ffffff"]), /text.*text.*#000000, #777777, #ffffff/)
  assert.throws(() => against("text", "#777777", "text", [undefined]))
  assert.throws(() => deriveTheme("#12345680"))
  assert.throws(() => deriveTheme("#fff"))
  assert.throws(() => deriveTheme(undefined))
})

test("原种子须通过全组，按最终亮暗通道核前景和边界", () => {
  const theme = deriveTheme("#4488FF")
  assert.deepEqual(theme, deriveTheme("#4488ff"))
  assert.deepEqual(theme, deriveTheme())
  assert.equal(theme.dark.solid.base, "#4488ff")
  assert.equal(theme.light.solid.base, "#4183f6")
  for (const table of [theme.light, theme.dark]) {
    assert.equal(table.solid.checks.length, 8)
    for (const token of Object.values(table)) {
      if (token.checks) assert.ok(token.checks.every(check => check.passed))
    }
  }
})

test("按下优先于悬停，禁用不取按下色，焦点环独立", () => {
  const state = { pressed: true, hover: true, focused: true }
  const active = slots.Button(state)
  assert.equal(active.background, "solid.background.pressed")
  assert.equal(slots.Button({ ...state, disabled: true }).background, "solid.background.disabled")
  assert.equal(slots.Button({ ...state, focused: false }).focusRing, null)
  assert.equal(active.focusRing, "focus.base")
})
