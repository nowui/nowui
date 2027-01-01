// anchor 和 focus 保留原方向。这里只核 UTF-16 标量边界，字素和命中由原生编辑器负责。
function boundary(text, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return false
  const code = text.charCodeAt(offset)
  return !(code >= 0xdc00 && code <= 0xdfff)
}

// 仅接收源编辑器事件。快照本身标识本次修订，回声和重排不写回原生文字或选区。
export function sourceEditor(field, signal, selection, form) {
  let snapshot, revision, finish

  function bound() {
    return field.editor === editor && revision === field.revision && !signal.aborted
  }

  function current() {
    // 核权期间可能回填同一字段，甚至已经换了编辑器。
    if (bound() && form.active() && bound()) return snapshot
  }

  function cancel() {
    snapshot = undefined
    finish()
    finish = undefined
  }

  function receive({ text, unit, anchor, focus, composition }, previous) {
    // 读取原生事件字段时可能同步回填文字或移动选区。
    if (previous && (snapshot !== previous || !bound())) return false
    if (signal.aborted || unit !== "utf16" || typeof text !== "string" || !text.isWellFormed() ||
        !boundary(text, anchor) || !boundary(text, focus) ||
        !["confirmed", "composing", "unknown"].includes(composition)) return false

    if (composition !== "confirmed") {
      if (!finish) {
        finish = form.compose()
        if (!finish) return false
        signal.addEventListener("abort", cancel, { once: true })
      }
    } else if (finish || field.value !== text) {
      // 先撤下原修订，用户变更回调不能重入消费旧事件。
      snapshot = undefined
      const commit = finish ?? form.edit
      signal.removeEventListener("abort", cancel)
      finish = undefined
      if (!commit(text) || signal.aborted || field.editor !== editor || field.value !== text) return false
    }
    revision = field.revision
    snapshot = Object.freeze({ text, unit, anchor, focus, composition })
    return true
  }

  const editor = Object.freeze({
    current,
    update: (previous, next) => !!previous && current() === previous && receive(next, previous),
    canReparent: () => current()?.composition === "confirmed",
    // 同一次选词回车可能在确认之后才到达，必须按原按键的修订与处理结果核对。
    enter(previous, consumed) {
      if (consumed !== false || previous?.composition !== "confirmed" || current() !== previous) return false
      return form.submit()
    }
  })
  if (receive({ ...selection, text: field.value })) return editor
}
