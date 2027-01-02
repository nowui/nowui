import assert from "node:assert/strict"
import test from "node:test"
import * as core from "../core/dist/index.js"
import { webDialogWindow } from "./dialog.mjs"
import { bindPicker } from "./picker.mjs"

// 只模拟原节点监听器，目标捕获先于非捕获。可信标记和输入顺序均为对照输入。
function fixture(date = false) {
  const doc = { body: {} }
  class Element {
    ownerDocument = doc
    isConnected = true
    disabled = false
    listeners = []
    addEventListener(type, fn, { capture = false, signal } = {}) {
      this.listeners.push({ type, fn, capture, signal })
    }
    fire(type = "click", extra) {
      const e = { target: this, isTrusted: true, detail: 0, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true }, ...extra }
      for (const capture of [true, false]) {
        for (const l of this.listeners.slice()) {
          if (l.capture === capture && l.type === type && !l.signal?.aborted) l.fn(e)
        }
      }
    }
    edit(text, extra) {
      this.value = text
      this.fire("input", extra)
    }
    focus() { if (!this.disabled) doc.activeElement = this }
  }
  class Button extends Element {}
  class Box extends Element {
    open = false
    shows = 0
    closes = 0
    contains(node) { return [field, exact, confirm, cancel].includes(node) }
    showModal() { this.shows++; this.open = true; cancel.focus() }
    close() { this.closes++; this.open = false; doc.activeElement = doc.body }
  }
  doc.defaultView = { HTMLButtonElement: Button, HTMLDialogElement: Box }
  const trigger = new Button(), confirm = new Button(), cancel = new Button(), box = new Box()
  const field = Object.assign(new Element(), { type: date ? "date" : "time", step: "60" })
  const exact = date ? undefined : Object.assign(new Element(), { type: "text" })
  const nodes = { trigger, box, field, exact, confirm, cancel }
  const owner = new AbortController(), writes = []
  const source = Object.freeze(date
    ? { kind: "DatePicker", value: core.DateOnly.parse("2000-02-29").value }
    : { kind: "TimePicker", value: core.TimeOnly.parse("23:59:58.123456").value })
  const live = { source }
  const allowed = t => t === trigger && !owner.signal.aborted
  const dialogs = webDialogWindow(doc, allowed)
  trigger.disabled = true
  const bind = () => bindPicker(core, dialogs, nodes, source, owner.signal, {
    current(t) {
      const action = live.check
      live.check = undefined
      action?.()
      if (allowed(t)) return Object.freeze({ source: live.source })
    },
    commit(t, before, value) {
      assert(allowed(t) && before === live.source && value instanceof source.value.constructor)
      writes.push(String(value))
      confirm.fire()
      return true
    }
  })
  return { ...nodes, doc, live, bind, writes, owner }
}

test("接管前禁用，初次核权重入只开一层，取消后回焦，迟到确认无效", () => {
  const { field, trigger, box, confirm, cancel, doc, live, bind, writes, owner } = fixture()
  field.step = "1"
  assert.equal(bind(), undefined)
  field.step = "60"
  assert.equal(bind(), true)
  trigger.fire()
  assert(!box.open)
  trigger.disabled = false
  trigger.fire("click", { isTrusted: false })
  assert(!box.open)
  live.check = () => trigger.fire()
  trigger.fire()
  assert(box.open && !field.disabled && box.shows === 1)
  field.edit("00:01")
  cancel.fire()
  confirm.fire()
  assert(!box.open && box.closes === 1 && doc.activeElement === trigger)
  owner.abort()
  assert.equal(bind(), undefined)
  assert.deepEqual(writes, [])
})

test("日期无效和确认被取消可继续编辑，原节点核权与提交重入只交一次", () => {
  const { trigger, box, field, confirm, bind, live, writes } = fixture(true)
  let block = true
  confirm.addEventListener("click", e => { if (block) e.preventDefault() })
  assert(bind())
  trigger.disabled = false
  trigger.fire()
  field.edit("1900-02-29")
  assert(confirm.disabled)
  field.edit("2024-02-29")
  confirm.fire()
  assert(box.open && !confirm.disabled)
  block = false
  field.value = "2024-03-01"
  confirm.fire()
  assert(box.open)
  field.edit("2024-03-01")
  live.check = () => confirm.fire()
  confirm.fire()
  assert.deepEqual(writes, ["2024-03-01"])
  assert.equal(box.closes, 1)
})

test("原生进场失败不遗留上次确认的捕获监听", () => {
  const { trigger, box, field, confirm, bind, writes, doc } = fixture(true)
  assert(bind())
  trigger.disabled = false
  const open = box.showModal
  box.showModal = () => { throw new Error("进场失败") }
  assert.throws(() => trigger.fire(), /进场失败/)
  box.showModal = open
  trigger.fire()
  field.edit("2024-02-29")
  confirm.fire()
  assert.deepEqual(writes, ["2024-02-29"])
  assert(!box.open && doc.activeElement === trigger)
})

test("原生改时分保留尾数，全文必须交足六位，组字和同值不写入", () => {
  const { trigger, box, field, exact, confirm, bind, writes } = fixture()
  assert(bind())
  trigger.disabled = false
  trigger.fire()
  field.edit("23:59")
  confirm.fire()
  assert.deepEqual(writes, [])
  trigger.fire()
  field.edit("00:01")
  assert.equal(exact.value, "00:01:58.123456")
  exact.fire("compositionstart")
  exact.edit("12:33:01.123457", { isComposing: true })
  exact.fire("compositionend")
  confirm.fire()
  assert(box.open && confirm.disabled)
  exact.edit("12:33:01.000", { isComposing: false })
  assert(confirm.disabled)
  exact.edit("12:33:01.000000", { isComposing: false })
  assert.equal(field.value, "12:33")
  field.edit("02:00")
  assert.deepEqual(writes, [])
  confirm.fire()
  assert.deepEqual(writes, ["02:00:01.000000"])
})

test("撤展或同值回填均撤销原确认，原生取消丢弃草稿", () => {
  const { trigger, box, field, confirm, owner, live, bind, writes } = fixture()
  assert(bind())
  trigger.disabled = false
  trigger.fire()
  field.edit("03:45")
  box.fire("cancel")
  trigger.fire()
  assert.equal(field.value, "23:59")
  field.edit("01:23")
  live.source = Object.freeze({ ...live.source })
  confirm.fire()
  assert(box.open)
  owner.abort()
  confirm.fire()
  assert(!box.open)
  assert.deepEqual(writes, [])
})
