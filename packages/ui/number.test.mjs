import assert from "node:assert/strict"
import test from "node:test"
import { Decimal } from "../core/dist/index.js"
import { encodeDecimal } from "../api/dist/decimal.js"
import { createDraft } from "./draft.mjs"
import { formDraft } from "./form.mjs"
import { numberInput, readNumber } from "./number.mjs"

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

test("独立输入只交确认后的语义变化，同值回声保留未完成原文和选区", () => {
  const bind = numberInput(Decimal, new AbortController().signal)
  const changes = []
  const props = { accessibilityLabel: "数值", value: null, onChange(value) {
    changes.push(value)
    props.value = value
    input = bind(props, event(""))
  } }
  let input = bind(props, event(""))
  const edit = (text, phase) => assert(input.update(input.current(), event(text, phase)))
  edit("-0.00")
  assert.deepEqual(input.current(), event("-0.00"))
  edit("1.")
  input = bind(props, event(""))
  assert.deepEqual(input.current(), event("1."))
  assert.equal(readNumber(Decimal, input.current()).reason, "incomplete")
  edit("1.2", "composing")
  edit("1.2", "unknown")
  assert.equal(changes.length, 1)
  edit("1.2")
  edit("01.200")
  edit("9".repeat(1001))
  assert.equal(readNumber(Decimal, input.current()).reason, "limit")
  edit("9007199254740993.01")
  edit("")
  assert.deepEqual(changes.map(v => v?.toString() ?? null), ["0", "1.2", "9007199254740993.01", null])
})

test("独立输入的动态名称须为完整的非空白文字，失效后旧绑定不能继续编辑", () => {
  const bind = numberInput(Decimal, new AbortController().signal)
  const props = { value: null, onChange: assert.fail }
  for (const accessibilityLabel of ["", "\u0085", "\ufeff\u3000", "\ud800"]) {
    const old = bind({ ...props, accessibilityLabel: "数值" }, event(""))
    const before = old.current()
    assert(!bind({ ...props, accessibilityLabel }, event("")))
    assert(!old.update(before, event("1")))
  }
})

test("独立输入回填和撤展使旧事件失效，只读允许选择，禁用不激活", () => {
  const owner = new AbortController()
  const bind = numberInput(Decimal, owner.signal)
  const props = { accessibilityLabel: "数值", value: Decimal.fromInteger(1), onChange: assert.fail }
  const first = bind(props, event("1"))
  assert(first.update(first.current(), event("12", "composing")))
  const pending = first.current()
  const locked = bind({ ...props, readOnly: true }, event("1"))
  assert(!first.update(pending, event("12")))
  assert(!locked.update(locked.current(), event("12")))
  assert(locked.update(locked.current(), { ...event("1"), anchor: 0, focus: 1 }))
  const disabled = bind({ ...props, disabled: true }, event("1"))
  assert(!disabled.update(disabled.current(), event("1")))
  const next = bind({ ...props, value: Decimal.fromInteger(3) }, event("3"))
  const before = next.current()
  assert.equal(before.text, "3")
  const late = { ...event("4"), get text() { owner.abort(); return "4" } }
  assert(!next.update(before, late))
  assert(!next.current())
})

const field = { kind: "decimal", name: "value", precision: 4, scale: 2, nullable: false, optional: true }

test("未接数值绑定器的草稿不能把数值字段按普通文本接收", () => {
  const host = {
    signal: new AbortController().signal,
    numbers: { value: { field, Decimal, encodeDecimal, read: () => event("1.20") } }
  }
  assert.throws(() => createDraft({ value: "1.20" }, host), TypeError)
})

function setup({ validate = () => true, confirm = () => true, mounted = true } = {}) {
  const display = new AbortController()
  const calls = [], errors = []
  let native = event("0"), checked, encodings = 0
  const draft = formDraft({ value: native.text, flag: false }, {
    signal: new AbortController().signal, current: () => true, confirm, changed() {},
    numbers: { value: {
      field, Decimal,
      encodeDecimal(...args) { encodings++; return encodeDecimal(...args) },
      read(editor) { assert(input); assert.equal(editor, input); return native }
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
  let input
  function mount() { input = draft.editor("value", display.signal, native) }
  if (mounted) mount()
  return { draft, get input() { return input }, mount, calls, errors, display, encodings: () => encodings,
    edit(text) { native = event(text); assert(input.update(input.current(), native)) },
    pending(text, state) { native = event(text, state) }
  }
}

test("未挂载的数值字段只按初值或已确认回填校验，错误仍定位原字段", async () => {
  const { draft, calls, errors } = setup({ mounted: false })
  const fill = text => assert(draft.watch(["value"]).fill("value", text))
  assert(await draft.submit())
  for (const [text, reason] of [["1.", "incomplete"], ["", "required"], ["100", "field"]]) {
    fill(text)
    assert(!await draft.submit())
    assert.deepEqual(errors.pop(), ["value", reason])
  }
  assert(draft.edit("value", "2"))
  assert(!await draft.submit())
  fill("2")
  assert(await draft.submit())
  assert.deepEqual(calls, ["0", "2"])
})

test("等待中首次挂载阻断原提交，撤展后不能退回未挂载的初值", async () => {
  for (const step of ["confirm", "validate"]) {
    const started = Promise.withResolvers(), gate = Promise.withResolvers()
    const s = setup({ mounted: false, [step]() { started.resolve(); return gate.promise } })
    const pending = s.draft.submit()
    await Promise.race([started.promise, pending.then(() => assert.fail("未进入等待"))])
    s.mount()
    gate.resolve(true)
    assert(!await pending)
    assert(await s.draft.submit())
    s.display.abort()
    assert(s.draft.watch(["value"]).fill("value", "3"))
    assert(!await s.draft.submit())
    assert.deepEqual(s.calls, ["0"])
  }
})

test("多字段核权可能改变其他控件的原生文字，整批须在最后一次核权后回读", async () => {
  const display = new AbortController()
  const native = { first: event("1"), second: event("2") }
  let reading = false, changed = false
  const draft = formDraft({ first: "1", second: "2" }, {
    signal: display.signal, confirm: () => true,
    current() {
      assert(!reading, "回读期间不能再触发核权回调")
      if (changed) native.first = event("1.")
      return true
    },
    numbers: Object.fromEntries(Object.keys(native).map(name => [name, {
      Decimal, encodeDecimal, field: { ...field, name },
      read() { reading = true; return native[name] }
    }])),
    validate() { reading = false; changed = true; return true },
    dispatch: assert.fail
  })
  for (const name of Object.keys(native)) draft.editor(name, display.signal, native[name])
  assert(!await draft.submit())
  assert(changed && reading)
})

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
    const s = setup({ validate() { started.resolve(); return gate.promise } })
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
