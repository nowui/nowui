import assert from "node:assert/strict"
import test from "node:test"
import { webDialogWindow } from "./dialog.mjs"

// 仅模拟原生监听器收到的标记。键盘激活也可以没有鼠标点击次数。
class Activation extends Event {
  get isTrusted() { return true }
  detail = 0
}

// 复现浏览器 close() 同步回焦、close 事件另行到达的顺序。
function fixture(check) {
  const focused = []
  const document = { body: {} }
  class Button extends EventTarget {
    ownerDocument = document
    isConnected = true
    disabled = false
    focus() {
      if (this.isConnected && !this.disabled) {
        document.activeElement = this
        focused.push(this)
      }
    }
    activate() { this.dispatchEvent(new Activation("click", { cancelable: true })) }
  }
  class Box extends EventTarget {
    ownerDocument = document
    isConnected = true
    open = false
    contains(button) { return button === confirm || button === cancel }
    showModal() {
      this.open = true
      this.origin = document.activeElement
      document.activeElement = cancel
    }
    close() {
      this.open = false
      if (this.contains(document.activeElement)) document.activeElement = document.body
      this.origin.focus()
    }
  }
  document.defaultView = { HTMLButtonElement: Button, HTMLDialogElement: Box }
  const box = new Box(), confirm = new Button(), cancel = new Button()
  const trigger = new Button()
  document.activeElement = trigger
  const window = webDialogWindow(document, button => {
    check?.(box)
    return document.current === button
  })
  document.current = trigger
  return { window, document, trigger, focused, box, confirm, cancel, Button }
}

test("已取消和脚本派发的按钮激活或原生取消不占决定权", async () => {
  for (const kind of ["confirm", "cancel", "escape"]) {
    const { window, trigger, box, confirm, cancel } = fixture()
    const actions = []
    const view = window.open(trigger, { box, confirm, cancel }, {
      open: true, onConfirm: () => actions.push("yes"), onCancel: () => actions.push("no")
    })
    const target = { confirm, cancel, escape: box }[kind]
    const type = target === box ? "cancel" : "click"
    const prevented = new Activation(type, { cancelable: true })
    prevented.preventDefault()
    target.dispatchEvent(prevented)
    assert(!target.dispatchEvent(new Event(type, { cancelable: true })))
    assert.deepEqual(actions, [])
    assert(!target.dispatchEvent(new Activation(type, { cancelable: true })))
    assert.deepEqual(actions, [kind === "confirm" ? "yes" : "no"])
    assert(box.open)
    assert.equal(await view.update({ open: false }), "trigger")
  }
})

test("原生取消只走取消，实际关闭前不重复决定，重开不受旧关闭影响", async () => {
  const { window, trigger, focused, box, confirm, cancel } = fixture()
  const actions = []
  const nodes = { box, confirm, cancel }
  const props = { open: true, onConfirm: () => actions.push("yes"), onCancel: () => actions.push("no") }
  const first = window.open(trigger, nodes, props)
  const escape = () => assert(!box.dispatchEvent(new Activation("cancel", { cancelable: true })))
  escape()
  first.update(props)
  confirm.activate()
  cancel.activate()
  assert(box.open)
  assert.deepEqual(actions, ["no"])
  assert.deepEqual(focused, [])
  assert.equal(await first.update({ open: false }), "trigger")
  assert.deepEqual(focused, [trigger])

  const next = window.open(trigger, { box, confirm }, { open: true, onConfirm: assert.fail })
  first.update({ open: false })
  box.dispatchEvent(new Event("close"))
  escape()
  assert(box.open)
  next.update({ open: true, onConfirm: props.onConfirm })
  confirm.activate()
  confirm.activate()
  assert.deepEqual(actions, ["no", "yes"])
  assert.equal(await next.update({ open: false }), "trigger")
})

test("换绑或关停先阻断原生回焦，旧操作不转交新入口", async () => {
  for (const stop of [false, true]) {
    const { window, document, trigger, focused, box, cancel, Button } = fixture()
    const old = window.open(trigger, { box, cancel }, { open: true, onCancel: assert.fail })
    const other = new Button()
    if (stop) window.stop()
    else {
      document.current = other
      assert.equal(await old.update({ open: false }), "stale")
    }
    cancel.activate()
    assert(!box.open)
    assert(trigger.disabled)
    assert(!other.disabled)
    assert.deepEqual(focused, [])
  }
})

test("主动转焦后不抢回焦点，原按钮仍可独立激活", async () => {
  const { window, document, trigger, focused, box, cancel, Button } = fixture()
  let clicks = 0
  trigger.addEventListener("click", () => { clicks++ })
  const view = window.open(trigger, { box, cancel }, { open: true, onCancel: assert.fail })
  const other = new Button()
  other.focus()
  window.focusChanged()
  assert.equal(await view.update({ open: false }), "stale")
  assert.deepEqual(focused, [other])
  assert(!trigger.disabled)
  assert.equal(document.activeElement, other)
  assert.equal(clicks, 0)
  trigger.activate()
  assert.equal(clicks, 1)
})

test("进场被取消、脱离文档或同步退出，不占用弹层或停用有效入口", async () => {
  for (const mode of ["prevent", "disconnect", "sync-close"]) {
    const { window, trigger, box, confirm } = fixture()
    const show = box.showModal.bind(box)
    box.showModal = () => {
      if (mode === "prevent") return
      if (mode === "disconnect") { box.isConnected = false; return }
      show()
      box.close()
    }
    const open = () => window.open(trigger, { box, confirm }, { open: true, onConfirm: assert.fail })
    assert.equal(open(), undefined)
    assert(!trigger.disabled)
    box.isConnected = true
    box.showModal = show
    assert.equal(await open().update({ open: false }), "trigger")
  }
})

test("beforetoggle 关停后原生继续挂载也不留层、不交决定", () => {
  const { window, trigger, box, confirm, focused } = fixture()
  const show = box.showModal.bind(box)
  box.showModal = () => { window.stop(); show() }
  assert.equal(window.open(trigger, { box, confirm }, { open: true, onConfirm: assert.fail }), undefined)
  assert(!box.open)
  assert.deepEqual(focused, [])
})

test("已展示的弹层脱离文档后不消费决定或确认回焦", async () => {
  for (const duringCheck of [false, true]) {
    let remove = false, decisions = 0
    const { window, trigger, box, confirm, focused } = fixture(node => {
      if (remove) node.isConnected = false
    })
    const view = window.open(trigger, { box, confirm }, { open: true, onConfirm: () => decisions++ })
    if (duringCheck) remove = true
    else box.isConnected = false
    confirm.activate()
    assert.equal(decisions, 0)
    assert.equal(await view.update({ open: false }), "stale")
    assert(!box.open)
    assert(!trigger.disabled)
    assert.deepEqual(focused, [])
  }
})

test("进场或更新核权时移除底部按钮，撤下失去动作的弹窗，允许重新打开", async () => {
  for (const entering of [true, false]) {
    let removing = false
    const { window, trigger, box, cancel } = fixture(node => {
      if (removing) node.contains = () => false
    })
    const props = { open: true, onCancel: assert.fail }
    const open = () => window.open(trigger, { box, cancel }, props)
    const show = box.showModal.bind(box), contains = box.contains
    if (entering) box.showModal = () => { show(); box.contains = () => false }
    const view = open()
    if (entering) assert(!view)
    else { removing = true; await view.update(props) }
    assert(!box.open)
    removing = false
    box.showModal = show
    box.contains = contains
    assert.equal(await open().update({ open: false }), "trigger")
  }
})

test("核权中禁用确认按钮，仍可取消本次展示", () => {
  let checking = false
  const actions = []
  const { window, trigger, box, confirm, cancel } = fixture(() => {
    if (checking) confirm.disabled = true
  })
  window.open(trigger, { box, confirm, cancel }, {
    open: true, onConfirm: () => actions.push("confirm"), onCancel: () => actions.push("cancel")
  })
  checking = true
  confirm.activate()
  cancel.activate()
  assert.deepEqual(actions, ["cancel"])
  window.stop()
})
