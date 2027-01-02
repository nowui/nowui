import assert from "node:assert/strict"
import test from "node:test"
import { Decimal } from "../core/dist/index.js"
import { encodeDecimal } from "../api/dist/decimal.js"
import { formDraft } from "./form.mjs"
import { readNumber } from "./number.mjs"

function event(text, composition = "confirmed") {
  return { text, composition, unit: "utf16", anchor: text.length, focus: 0 }
}

test("独立数值读取区分空、零、未完成、组字和核心上限，保留精确值", () => {
  const read = (text, state) => readNumber(Decimal, event(text, state))
  assert.equal(read("").value, null)
  assert.equal(read("-0.00").value.compare(Decimal.fromInteger(0)), 0)
  assert.equal(read("1.").reason, "incomplete")
  assert.equal(read(".1").reason, "format")
  assert.equal(read("0", "composing").reason, "unconfirmed")
  assert.equal(read("0".repeat(1025)).reason, "limit")
  const text = "9007199254740993.01"
  assert.equal(read(text).value.toString(), text)
})

const field = { kind: "decimal", name: "value", precision: 4, scale: 2, nullable: false, optional: true }

function setup(validate = () => true) {
  const display = new AbortController()
  const calls = [], errors = []
  let native = event("0"), checked, encodings = 0
  const draft = formDraft({ value: native.text, flag: false }, {
    signal: new AbortController().signal, current: () => true, confirm: () => true, changed() {},
    numbers: { value: {
      field, Decimal,
      encodeDecimal(...args) { encodings++; return encodeDecimal(...args) },
      read(editor) { assert.equal(editor, input); return native }
    } },
    invalid(name, reason) { errors.push([name, reason]) },
    validate(values) { checked = values; return validate() },
    dispatch(values, finish) {
      assert(Object.isFrozen(values))
      assert.equal(values, checked)
      assert.equal(values.flag, false)
      calls.push(values.value.toString())
      finish("notSent")
    }
  })
  const input = draft.editor("value", display.signal, native)
  return { draft, input, calls, errors, display, encodings: () => encodings,
    edit(text) { native = event(text); assert(input.update(input.current(), native)) },
    pending(text, state) { native = event(text, state) }
  }
}

test("表单按字段精度核同一份提交，非法原文保留选区且不沿用旧值", async () => {
  const { draft, input, edit, calls, errors, encodings } = setup()
  assert(await draft.submit())
  edit("1.200")
  assert(await input.enter(input.current(), false))
  assert.equal(encodings(), 2)
  assert.deepEqual(input.current(), event("1.200"))
  for (const [text, reason] of [["1.", "incomplete"], ["", "required"], ["1.201", "field"], ["100", "field"]]) {
    edit(text)
    assert(!await draft.submit())
    assert.deepEqual(input.current(), event(text))
    assert.deepEqual(errors.pop(), ["value", reason])
  }
  assert.deepEqual(calls, ["0", "1.2"])
})

test("校验前后均须原编辑器确认，迟到事件、修订往返或撤展均不交付", async () => {
  for (const change of [
    s => s.pending("1."), s => s.pending("0", "unknown"),
    s => { s.edit("1."); s.edit("0") }, s => s.display.abort()
  ]) {
    const gate = Promise.withResolvers(), started = Promise.withResolvers()
    const s = setup(() => { started.resolve(); return gate.promise })
    s.pending("1.")
    assert(!await s.draft.submit())
    assert.equal(s.encodings(), 0)
    s.pending("0")
    const result = s.draft.submit()
    await started.promise
    change(s)
    gate.resolve(true)
    assert(!await result)
    assert.equal(s.encodings(), 1)
    assert.deepEqual(s.calls, [])
  }
})
