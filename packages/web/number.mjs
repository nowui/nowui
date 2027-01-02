import { Decimal } from "../core/dist/decimal.js"
import { numberInput } from "../ui/number.mjs"

// 只接原生单行文本节点。该页唯一的值变化来自同一 useState 的直接 setter。
export function mountNumber(field, signal, { value, accessibilityLabel, onChange }, report) {
  const document = field.ownerDocument
  const live = () => !signal.aborted && field.isConnected && field.ownerDocument === document
  if (!live() || field.type !== "text" || field.getAttribute("aria-label") !== accessibilityLabel ||
      typeof onChange !== "function" || typeof report !== "function") return

  let composing = false
  let problem
  const editor = numberInput(Decimal, signal)({
    value, accessibilityLabel, onChange(next) {
      if (live()) onChange(next)
    }
  }, { unit: "utf16", anchor: 0, focus: 0, composition: "confirmed" })
  if (!editor) return

  const current = () => live() ? editor.current() : undefined
  function capture(phase) {
    const before = current()
    if (!before) return
    const text = field.value
    const start = field.selectionStart, end = field.selectionEnd
    const backward = field.selectionDirection === "backward"
    const anchor = backward ? end : start, focus = backward ? start : end
    // 选区独变只同步方向，不能用它确认尚未收到 input 的新文字。
    const composition = phase ?? (text === before.text ? before.composition : "unknown")
    if (before.text === text && before.anchor === anchor && before.focus === focus &&
        before.composition === composition) return
    if (!live() || !editor.update(before, { text, unit: "utf16", anchor, focus, composition })) return
    const after = current()
    if (!after || (text === before.text && composition === before.composition)) return
    if (after.text !== text || after.composition !== composition) return
    const next = editor.problem()
    if (next !== problem && after === current()) {
      problem = next
      report(next)
    }
  }

  // 接管时没有提前编辑的组字依据。原文和选区只读，不把接管当作用户改变。
  capture("unknown")
  const listen = (name, fn) => field.addEventListener(name, fn, { signal })
  listen("compositionstart", () => {
    composing = true
    capture("composing")
  })
  listen("input", ({ isComposing }) => {
    capture(composing || isComposing === true ? "composing" : isComposing === false ? "confirmed" : "unknown")
  })
  listen("compositionend", () => {
    // 同节点重挂后，前一展示期的结束事件仍可能抵达新监听。
    if (!composing && current()?.composition !== "composing") return
    composing = false
    capture("confirmed")
  })
  listen("selectionchange", () => capture())
  return current
}
