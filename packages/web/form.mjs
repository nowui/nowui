import { formDraft } from "../ui/form.mjs"

// 同一个默认提交按钮供回车和显式激活共用。提交仅同步回显，不发保存命令。
export function mountTextForm(node, submitter, signal, name, initial, onSubmit, explicit = false) {
  const form = node.form, doc = node.ownerDocument, win = doc.defaultView
  if (!form || !win || !(node instanceof win.HTMLInputElement) ||
      !(submitter instanceof win.HTMLButtonElement) || !submitter.disabled ||
      typeof initial !== "string" || /[\r\n]/.test(initial) ||
      typeof name !== "string" || !name || name === "__proto__" || typeof onSubmit !== "function") return

  function mounted() {
    return !signal.aborted && form.isConnected && form.ownerDocument === doc && form.elements.length === 2 &&
      node.isConnected && node.ownerDocument === doc && node.form === form &&
      node.type === "text" && !node.readOnly && !node.disabled &&
      submitter.isConnected && submitter.ownerDocument === doc && submitter.form === form &&
      submitter.type === "submit" && submitter.hidden === !explicit
  }
  if (!mounted()) return

  let press, pending, afterComposition = false
  const matches = values => eligible(pending) && values[name] === pending.snapshot.text
  const draft = formDraft({ [name]: initial }, {
    signal, current: mounted, changed() {},
    confirm: () => eligible(pending),
    validate: matches,
    dispatch(values, finish) {
      try {
        // 核对和校验均会让出执行权。交付前再读原键、原修订及节点的实时文字和选区。
        if (matches(values)) onSubmit(values)
      } finally {
        finish("notSent")
      }
    }
  })
  // 非法选区可能被编辑器拒绝，原生组字仍须等到结束，不能沿用上一次确认。
  let composition = "unknown"
  const editor = draft.editor(name, signal, { unit: "utf16", anchor: 0, focus: 0, composition })
  function cancel() { press = undefined }
  function read() {
    const text = node.value, start = node.selectionStart, end = node.selectionEnd
    return node.selectionDirection === "backward" ? { text, anchor: end, focus: start } :
      { text, anchor: start, focus: end }
  }
  function capture(event) {
    if (event && (event.target !== node || event.isTrusted !== true)) return cancel()
    const before = editor.current()
    if (!before) return
    const type = event?.type, composing = composition === "composing"
    const { text, anchor, focus } = read()
    if (type === "compositionstart") composition = "composing"
    else if (type === "compositionend") {
      afterComposition = true
      if (!composing) return cancel()
      composition = "confirmed"
    } else if (type === "input") {
      composition = composing || event.isComposing === true ? "composing" :
        event.isComposing === false ? "confirmed" : "unknown"
    } else {
      // 接管和选区通知不确认新文字。同文 input 仍按独立事件产生修订。
      if (before.text === text && before.anchor === anchor && before.focus === focus &&
          before.composition === composition) return true
      if (!composing && before.text !== text) composition = "unknown"
    }
    cancel()
    const accepted = editor.update(before, { text, anchor, focus, unit: "utf16", composition })
    if (!accepted && composition === "confirmed") composition = "unknown"
    if (type === "input" && composition === "confirmed" &&
        (event.inputType === "insertFromPaste" || event.inputType === "insertFromDrop")) afterComposition = false
    return accepted
  }
  if (!editor || !capture()) {
    draft.close()
    return
  }

  function sameEdit(snapshot, activeElement = node) {
    if (composition !== "confirmed" || snapshot?.composition !== "confirmed") return false
    const { text, anchor, focus } = read()
    return snapshot.text === text && snapshot.anchor === anchor && snapshot.focus === focus &&
      !submitter.disabled && doc.activeElement === activeElement && doc.hasFocus() && editor.current() === snapshot
  }
  function ordinary(event) {
    return event.target === node && event.isTrusted === true && event.key === "Enter" &&
      (event.code === "Enter" || event.code === "NumpadEnter") && event.isComposing === false &&
      event.keyCode !== 229 && event.repeat === false && !event.defaultPrevented &&
      !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
  }
  function eligible(p) {
    if (p?.activation) {
      return p === press && p.activation.defaultPrevented && sameEdit(p.snapshot, p.activeElement)
    }
    return !!p && !afterComposition && ordinary(p.down) && ordinary(p.up) &&
      p.down.code === p.up.code && p.down.location === p.up.location &&
      p.click?.isTrusted === true && p.click.target === submitter && p.click.defaultPrevented &&
      sameEdit(p.snapshot) && p === press
  }
  function keydown(down) {
    if (pending) return
    cancel()
    if (afterComposition || !ordinary(down)) return
    const snapshot = editor.current()
    if (sameEdit(snapshot)) press = { down, snapshot }
  }
  function click(event) {
    const cancelled = event.defaultPrevented
    event.preventDefault()
    if (pending) return
    // 明确激活发生在原按钮上。不能把点击留给稍后的 requestSubmit 当凭据。
    if (explicit && !cancelled && event.defaultPrevented && event.isTrusted === true &&
        event.target === submitter && event.button === 0 &&
        (event.detail > 0 || doc.activeElement === submitter)) {
      const snapshot = editor.current(), activeElement = doc.activeElement
      if (!sameEdit(snapshot, activeElement)) return cancel()
      press = { activation: event, snapshot, activeElement }
      submit(press)
      return
    }
    const p = press
    if (!p || p.click || cancelled || !event.defaultPrevented || !ordinary(p.down) ||
        event.target !== submitter || event.isTrusted !== true || event.detail !== 0 ||
        event.button !== 0 || !sameEdit(p.snapshot)) return cancel()
    p.click = event
  }
  function keyup(up) {
    // 选词键可能晚于 compositionend。空格或新字符的释放也能划清边界，尾随 input 不能。
    if (up.target === node && up.isTrusted === true &&
        (up.key === "Enter" || (up.key?.length === 1 && up.isComposing === false && up.keyCode !== 229))) {
      afterComposition = false
    }
    if (pending || !press) return
    press.up = up
    if (!eligible(press)) return cancel()
    submit(press)
  }
  async function submit(action) {
    pending = action
    try {
      if (action.activation) await draft.submit()
      else await editor.enter(action.snapshot, false)
    } catch (error) {
      win.reportError(error)
    } finally {
      pending = undefined
      cancel()
    }
  }

  // requestSubmit 也可引发 submit。只拦导航，绝不用它补足默认激活。
  const listen = (target, type, fn) => target.addEventListener(type, fn, { signal, capture: true })
  listen(form, "submit", event => event.preventDefault())
  listen(form, "invalid", cancel)
  submitter.addEventListener("click", click, { signal })
  for (const type of ["input", "selectionchange", "compositionstart", "compositionend"]) listen(node, type, capture)
  listen(node, "keydown", keydown)
  listen(node, "keyup", keyup)
  listen(node, "blur", cancel)
  listen(win, "blur", cancel)
  signal.addEventListener("abort", () => {
    cancel()
    submitter.disabled = true
  }, { once: true })
  submitter.disabled = false
  return editor.current
}
