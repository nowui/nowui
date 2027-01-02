import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as drain } from "node:timers/promises"
import { mountSwitchForm, mountTextForm } from "./form.mjs"

// 内存中逐个调用原监听。可信标记、默认激活及其顺序均为测试输入。
class Target {
  isConnected = true
  listeners = new Map()
  addEventListener(type, fn, { signal, capture }) {
    this.listeners.set(type, { fn, capture })
    signal.addEventListener("abort", () => this.listeners.delete(type), { once: true })
  }
  fire(type, props) {
    const event = { type, target: this, isTrusted: true, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true }, ...props }
    const listener = this.listeners.get(type)
    if (listener && (type !== "blur" || event.target === this || listener.capture)) listener.fn(event)
    return event
  }
}
class Input extends Target {}
class Button extends Target {}
function setup(t, initial = "原文", explicit = false) {
  const owner = new AbortController(), calls = []
  t.after(() => owner.abort())
  const win = Object.assign(new Target(), { HTMLInputElement: Input, HTMLButtonElement: Button })
  const doc = { defaultView: win, hasFocus: () => true }
  const form = Object.assign(new Target(), { ownerDocument: doc })
  const toggle = typeof initial === "boolean"
  const node = Object.assign(new Input(), { ownerDocument: doc, form }, toggle ?
    { type: "checkbox", checked: !initial, disabled: true } :
    { type: "text", value: initial, selectionStart: 0, selectionEnd: 0 })
  const button = Object.assign(new Button(), { ownerDocument: doc, form, type: "submit", hidden: !explicit, disabled: true })
  form.elements = [node, button]
  doc.activeElement = node
  const mount = toggle ? mountSwitchForm : mountTextForm
  const current = mount(node, button, owner.signal, "title", initial, values => calls.push(values), explicit)
  const key = { key: "Enter", code: "Enter", repeat: false, isComposing: false }
  const down = props => node.fire("keydown", { ...key, ...props })
  const up = props => node.fire("keyup", { ...key, ...props })
  const click = props => assert(button.fire("click", { detail: 0, button: 0, ...props }).defaultPrevented)
  function enter() { down(); click(); up() }
  function confirm() { node.fire("input", { isComposing: false }) }
  return { owner, calls, current, form, button, node, down, up, click, enter, confirm }
}

function switchClick({ node, form }, props) {
  const before = node.checked
  node.checked = !before
  const activation = form.fire("click", { target: node, ...props })
  if (activation.defaultPrevented) node.checked = before
  else node.fire("input")
}

test("开关只改布尔草稿，显式提交才交付当前值一次", async t => {
  for (const initial of [false, true]) {
    const s = setup(t, initial, true)
    assert.equal(s.node.checked, initial)
    assert(!s.node.disabled && !s.button.disabled)
    switchClick(s, { isTrusted: false })
    switchClick(s, { defaultPrevented: true })
    assert.equal(s.node.checked, initial)
    s.click({ detail: 1, isTrusted: false })
    s.click({ detail: 1, defaultPrevented: true })
    assert(s.form.fire("submit", { submitter: s.button }).defaultPrevented)
    await drain()
    assert.deepEqual(s.calls, [])
    s.click({ detail: 1 })
    s.click({ detail: 1 })
    await drain()
    switchClick(s)
    await drain()
    assert.deepEqual(s.calls, [{ title: initial }])
    s.node.ownerDocument.activeElement = s.button
    s.click()
    await drain()
    assert.deepEqual(s.calls, [{ title: initial }, { title: !initial }])
    assert(s.calls.every(Object.isFrozen))
    s.owner.abort()
    assert(s.node.disabled && s.button.disabled)
  }
})

test("开关的旧提交不能越过改回原值、缺少原点击、换表单或撤展", async t => {
  for (const change of [
    s => { switchClick(s); switchClick(s) },
    s => { s.node.checked = true; s.node.fire("input") },
    s => { s.node.form = {} },
    s => s.node.ownerDocument.defaultView.fire("blur"),
    s => { s.node.disabled = true },
    s => { s.node.indeterminate = true },
    s => s.owner.abort()
  ]) {
    const s = setup(t, false, true)
    s.click({ detail: 1 })
    change(s)
    await drain()
    assert.deepEqual(s.calls, [])
  }
})

test("开关转焦不拆散原点击和输入，提交后转焦再返回只接受下一次激活", async t => {
  const { node, form, button, click, calls } = setup(t, false, true)
  const doc = node.ownerDocument
  function focus(next) {
    doc.defaultView.fire("blur", { target: doc.activeElement, relatedTarget: next })
    doc.activeElement = next
  }
  node.checked = true
  form.fire("click", { target: node })
  focus(button)
  node.fire("input")
  click()
  focus(new Button())
  focus(button)
  await drain()
  assert.deepEqual(calls, [])
  click()
  await drain()
  assert.deepEqual(calls, [{ title: true }])
})

test("接管不确认原文。独立回车松键后回显原修订一次，撤展恢复禁用", async t => {
  for (const text of ["", "中e\u0301😀文"]) {
    const s = setup(t, text)
    assert(!s.button.disabled)
    assert.equal(s.current().composition, "unknown")
    s.enter()
    await drain()
    assert.deepEqual(s.calls, [])
    s.confirm()
    const before = s.current()
    s.down()
    s.node.fire("selectionchange")
    assert.equal(s.current(), before)
    s.click()
    await drain()
    assert.deepEqual(s.calls, [])
    s.up()
    await drain()
    assert.deepEqual(s.calls, [{ title: text }])
    assert(Object.isFrozen(s.calls[0]))
    s.owner.abort()
    assert(s.button.disabled)
    assert.equal(s.current(), undefined)
  }
})

test("显式按钮与回车共用本次提交权，按钮获得焦点后可用键盘确认", async t => {
  for (const first of ["键盘", "指针", "回车"]) {
    const s = setup(t, "新文", true)
    s.confirm()
    if (first === "键盘") {
      s.node.fire("blur")
      s.node.ownerDocument.activeElement = s.button
      s.click()
    } else if (first === "指针") s.click({ detail: 1 })
    else s.enter()
    s.enter()
    s.click({ detail: 1 })
    await drain()
    assert.deepEqual(s.calls, [{ title: "新文" }])
  }
})

test("取消、组字、接管未确认和失效的点击不能交付，后续 submit 也不能借用", async t => {
  for (const attempt of [
    s => s.click({ detail: 1, defaultPrevented: true }),
    s => s.click({ detail: 1, isTrusted: false }),
    s => s.click(),
    s => { s.node.fire("compositionstart"); s.click({ detail: 1 }) },
    s => { s.click({ detail: 1 }); s.confirm() },
    s => { s.click({ detail: 1 }); s.button.disabled = true }
  ]) {
    const s = setup(t, "", true)
    s.click({ detail: 1 })
    await drain()
    s.confirm()
    attempt(s)
    await drain()
    s.button.disabled = false
    assert(s.form.fire("submit", { submitter: s.button }).defaultPrevented)
    await drain()
    assert.deepEqual(s.calls, [])
  }
})

test("同按钮 requestSubmit、脚本点击、组字键和不配对的键均不提交", async t => {
  for (const attempt of [
    s => { s.down(); assert(s.form.fire("submit", { submitter: s.button }).defaultPrevented); s.up() },
    s => { s.down(); s.click({ isTrusted: false }); s.up() },
    s => { s.down({ keyCode: 229 }); s.click(); s.up() },
    s => { s.down(); s.click(); s.up({ code: "NumpadEnter" }) }
  ]) {
    const s = setup(t)
    s.confirm()
    attempt(s)
    await drain()
    assert.deepEqual(s.calls, [])
  }
})

test("组字结束后拒绝同次选词回车，空格释放及独立回车分开处理", async t => {
  for (const key of ["Enter", " "]) {
    const s = setup(t)
    s.node.fire("compositionstart")
    s.node.value = "新文"
    s.node.fire("compositionend")
    s.confirm()
    if (key === "Enter") s.enter()
    else s.up({ key, code: "Space" })
    await drain()
    assert.deepEqual(s.calls, [])
    s.enter()
    await drain()
    assert.deepEqual(s.calls, [{ title: "新文" }])
  }
})

test("组字起点的选区切断代理对，恢复选区也不能复用旧确认", async t => {
  const s = setup(t, "😀")
  s.confirm()
  s.node.selectionStart = s.node.selectionEnd = 1
  s.node.fire("compositionstart")
  s.node.selectionStart = s.node.selectionEnd = 0
  s.confirm()
  s.enter()
  await drain()
  assert.deepEqual(s.calls, [])
})

test("交付前复核原文、修订、选区和挂载，拒绝等待中的失效事件", async t => {
  for (const change of [s => { s.node.value = "已改" }, s => s.confirm(), s => { s.node.selectionEnd = 1 },
    s => { s.node.isConnected = false }, s => s.node.fire("blur"), s => s.owner.abort()]) {
    const s = setup(t)
    s.confirm()
    s.enter()
    await Promise.resolve()
    await Promise.resolve()
    change(s)
    await drain()
    assert.deepEqual(s.calls, [])
  }
})
