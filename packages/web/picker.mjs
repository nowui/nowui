import { pickerDraft } from "../ui/time.mjs"

// 窗口共用 webDialogWindow。宿主绑定成功后才启用入口，回填或撤展时同步撤销原信号。
export function bindPicker(core, dialogs, nodes, source, signal, host) {
  const { trigger, box, field, exact, confirm, cancel } = nodes
  const clock = source?.kind === "TimePicker"
  const Type = clock ? core?.TimeOnly : source?.kind === "DatePicker" ? core?.DateOnly : undefined
  if (typeof Type !== "function" || !(source.value instanceof Type) || !Object.isFrozen(source)) return
  const win = trigger?.ownerDocument?.defaultView
  if (!win || signal.aborted) return
  const { HTMLButtonElement, HTMLDialogElement } = win
  if (!(trigger instanceof HTMLButtonElement) || !(box instanceof HTMLDialogElement) ||
      !(confirm instanceof HTMLButtonElement) || !(cancel instanceof HTMLButtonElement) ||
      confirm === cancel || !box.contains(confirm) || !box.contains(cancel) || box.contains(trigger)) return
  const inputs = clock ? [field, exact] : [field]
  const mounted = () => !signal.aborted && trigger.isConnected && box.isConnected &&
    box.ownerDocument === trigger.ownerDocument && inputs.every(n => n?.isConnected && box.contains(n) && !n.readOnly) &&
    (clock ? field.type === "time" && field.step === "60" && exact.type === "text" : field.type === "date" && !exact)
  if (!mounted()) return

  let opening = false
  trigger.addEventListener("click", event => {
    if (event.defaultPrevented) return
    event.preventDefault()
    if (event.isTrusted !== true || opening || box.open || trigger.disabled || !mounted()) return
    // 首次读取字段修订也可能同步触发同一入口。
    opening = true
    try { show() } finally { opening = false }
  }, { signal })
  return true

  function show() {
    let checking = false
    const draft = pickerDraft(core, source, {
      current() {
        checking = true
        try { return host.current(trigger) } finally { checking = false }
      },
      commit: (before, value) => same() && host.commit(trigger, before, value)
    })
    if (!draft || !mounted() || trigger.disabled || box.open) return
    const listeners = new AbortController()
    const options = { signal: listeners.signal }
    let latest = source.value.toString(), composing = false
    function same() {
      return latest !== undefined && !composing && !listeners.signal.aborted && box.open && mounted() &&
        !trigger.disabled && inputs.every(n => !n.disabled) && field.value === (clock ? latest.slice(0, 5) : latest) &&
        (!clock || exact.value === latest)
    }
    function close() {
      if (listeners.signal.aborted) return
      listeners.abort()
      return view.update({ open: false })
    }
    // 先在捕获阶段拦住无效确认。决定、取消与关闭回焦仍由同一弹窗处理。
    confirm.addEventListener("click", e => {
      if (e.defaultPrevented || e.isTrusted !== true) return
      if (checking || confirm.disabled || !same() || !draft.ready() || !same()) e.preventDefault()
    }, { ...options, capture: true })
    confirm.disabled = true
    for (const input of inputs) input.disabled = true
    field.value = clock ? latest.slice(0, 5) : latest
    if (clock) exact.value = latest
    let view
    try {
      view = dialogs.open(trigger, nodes, {
        open: true,
        onConfirm() {
          try { if (same() && !confirm.disabled) draft.confirm() } finally { close() }
        },
        onCancel: close
      })
    } finally {
      // 原生进场失败时不能把本次捕获监听留给下一份草稿。
      if (!view) listeners.abort()
    }
    if (!view) return
    signal.addEventListener("abort", close, options)
    for (const input of inputs) input.disabled = false
    if (!draft.ready() || !same()) return void close()
    confirm.disabled = false
    function invalidate() {
      confirm.disabled = true
      latest = undefined
    }
    for (const input of inputs) {
      input.addEventListener("compositionstart", () => { composing = true; invalidate() }, options)
      input.addEventListener("compositionend", () => { composing = false }, options)
      input.addEventListener("input", e => {
        invalidate()
        if (checking || e.target !== input || e.isTrusted !== true || e.defaultPrevented || input.disabled ||
            !mounted() || composing || e.isComposing || !box.open) return
        const text = input.value
        // 原生钟点只交时分。全文框必须明确交足六位小数，短串不能沿用尾数。
        if (clock && (input === exact ? text.length !== 15 || e.isComposing !== false : text.length !== 5)) return
        if (!draft.edit(text) || text !== input.value || listeners.signal.aborted) return
        latest = clock ? draft.clock : text
        if (clock && input === exact) field.value = latest.slice(0, 5)
        if (clock && input === field) exact.value = latest
        confirm.disabled = !same()
      }, options)
    }
  }
}
