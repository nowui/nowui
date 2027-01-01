import { dialogWindow } from "../ui/dialog.mjs"

// 每个文档窗口一份。宿主按本次入口实例和权限核准，换绑要更换入口节点。
// 标题、正文及页脚由宿主按已提交的视图挂载，只有实际按钮才绑定对应动作。
export function webDialogWindow(document, current) {
  const { HTMLButtonElement, HTMLDialogElement } = document.defaultView
  let active, stopped = false
  function authorized(button) {
    try {
      return !stopped && current(button) === true && !stopped && button.isConnected &&
        button.ownerDocument === document
    } catch {
      return false
    }
  }
  const allowed = button => authorized(button) && !button.disabled
  const dialogs = dialogWindow({
    current: allowed,
    location: () => "mounted",
    focus(button, signal, ready) {
      if (!ready()) return false
      if (document.activeElement !== button) button.focus({ preventScroll: true })
      return document.activeElement === button
    }
  })

  function open(trigger, { box, confirm, cancel }, props) {
    if (active || stopped || props.open !== true || !(trigger instanceof HTMLButtonElement) ||
        !(box instanceof HTMLDialogElement) || box.ownerDocument !== document || !box.isConnected ||
        box.open || box.contains(trigger) || confirm === cancel) return
    const matches = (button, action) => button === undefined ? action === undefined :
      button instanceof HTMLButtonElement && box.contains(button) && typeof action === "function"
    const bound = next => matches(confirm, next.onConfirm) && matches(cancel, next.onCancel)
    if (!bound(props)) return
    const ticket = dialogs.open(trigger, {
      onConfirm: confirm && (() => props.onConfirm()),
      onCancel: cancel && (() => props.onCancel())
    })
    if (!ticket) return
    // showModal 会记住实际聚焦的节点。不能替另一个控件取得回焦资格。
    const origin = document.activeElement
    if (origin && origin !== trigger && origin !== document.body) {
      dialogs.focusChanged()
      void ticket.closed()
      return
    }

    const listeners = new AbortController()
    const { signal } = listeners
    function close(restore) {
      if (signal.aborted) return
      listeners.abort()
      // close() 可能在返回前就把焦点送回原入口。迟到的 close 事件不参与结算。
      const moved = active.moved
      if (!restore || moved) trigger.disabled = true
      if (box.open) box.close()
      if (moved && restore && authorized(trigger)) trigger.disabled = false
      active = undefined
      const focused = document.activeElement
      if (focused && focused !== trigger && focused !== document.body) dialogs.focusChanged()
      return ticket.closed()
    }

    function update(next) {
      if (signal.aborted) return
      const show = next.open === true && bound(next)
      const restore = allowed(trigger)
      if (!restore || !show) return close(restore)
      props = next
    }

    function bind(node, event, button, decide) {
      node.addEventListener(event, e => {
        e.preventDefault()
        if (box.open && button && !button.disabled && box.contains(button)) decide()
      }, { signal })
    }
    if (confirm) bind(confirm, "click", confirm, ticket.confirm)
    if (cancel) bind(cancel, "click", cancel, ticket.cancel)
    bind(box, "cancel", cancel, ticket.cancel)
    active = { close }
    try {
      box.showModal()
    } catch (error) {
      dialogs.focusChanged()
      close(allowed(trigger))
      throw error
    }
    if (box.open && allowed(trigger) && !signal.aborted) return Object.freeze({ update })
    close(false)
  }

  return Object.freeze({
    open,
    focusChanged() {
      if (active) active.moved = true
      dialogs.focusChanged()
    },
    stop() {
      stopped = true
      dialogs.stop()
      active?.close(false)
    }
  })
}
