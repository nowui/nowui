import assert from "node:assert/strict"
import test from "node:test"
import { Decimal } from "../core/dist/decimal.js"
import { mountNumber } from "./number.mjs"

class Field extends EventTarget {
  type = "text"
  ownerDocument = {}
  isConnected = true
  getAttribute(name) { return name === "aria-label" ? "数值" : null }
  get value() { return this.raw }
  set value(_) { assert.fail("接管和回声不能重写原文") }
  select(raw, start = raw.length, end = start, direction = "none") {
    this.raw = raw
    this.selectionStart = start
    this.selectionEnd = end
    this.selectionDirection = direction
    return this
  }
  send(type, isComposing) {
    this.dispatchEvent(Object.assign(new Event(type), { isComposing }))
  }
}

function attach(field, onChange, report = assert.fail) {
  const owner = new AbortController()
  const current = mountNumber(field, owner.signal, { value: null, accessibilityLabel: "数值", onChange }, report)
  return { current, owner }
}

test("接管只读原节点，确认按当次原文解析一次，等值不改选区，空值与零分开", t => {
  const parse = t.mock.method(Decimal, "parse")
  const field = new Field().select("001.20", 1, 5, "backward")
  const values = [], problems = []
  const { current } = attach(field, v => values.push(v), p => problems.push(p))
  assert.deepEqual(current(), { text: "001.20", anchor: 5, focus: 1, unit: "utf16", composition: "unknown" })
  field.send("input")
  field.send("blur")
  assert.equal(parse.mock.callCount(), 0)
  field.send("input", false)
  field.send("input", false)
  field.select("1.200", 1, 4, "backward").send("input", false)
  assert.equal(parse.mock.callCount(), 2)
  assert.deepEqual(current(), { text: "1.200", anchor: 4, focus: 1, unit: "utf16", composition: "confirmed" })
  field.select("1.").send("input", false)
  field.select("9".repeat(1001)).send("input", false)
  assert.equal(current().text.length, 1001)
  field.select("1.2").send("input", false)
  assert.deepEqual(problems, ["incomplete", "limit", undefined])
  assert.equal(parse.mock.callCount(), 5)
  field.select("9007199254740993.01").send("input", false)
  field.select("-0.00").send("input", false)
  field.select("").send("input", false)
  assert.ok(values[1] instanceof Decimal)
  assert.deepEqual(values.map(v => v?.toString() ?? null), ["1.2", "9007199254740993.01", "0", null])
})

test("只确认本次组字，撤销重挂后旧结束事件不能提交新绑定", t => {
  const field = new Field().select("")
  const listeners = t.mock.method(field, "addEventListener")
  const first = attach(field, assert.fail)
  const late = listeners.mock.calls.find(c => c.arguments[0] === "input").arguments[1]
  field.send("compositionstart")
  field.select("12").send("input", true)
  first.owner.abort()
  const values = []
  const next = attach(field, v => values.push(v.toString()))
  late({ isComposing: false })
  field.send("compositionend")
  assert.equal(first.current(), undefined)
  assert.deepEqual(values, [])
  field.send("compositionstart")
  field.select("23").send("input", false)
  assert.deepEqual(values, [])
  field.send("compositionend")
  field.send("input", false)
  field.select("234", 0, 1).send("selectionchange")
  assert.equal(next.current().composition, "unknown")
  assert.deepEqual(values, ["23"])
})

test("变更回调中撤销后不再交付旧提示", () => {
  const field = new Field().select("")
  const notices = []
  const { owner } = attach(field, () => owner.abort(), reason => notices.push(reason))
  field.select(".1").send("input", false)
  field.select("0.1").send("input", false)
  assert.deepEqual(notices, ["format"])
})
