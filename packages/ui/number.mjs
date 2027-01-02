import { sourceEditor } from "./editor.mjs"

// 只读本次编辑原文。独立控件没有字段精度，不从显示值或上一次合法值补全。
export function readNumber(Decimal, snapshot, binding) {
  if (snapshot?.composition !== "confirmed" || typeof snapshot.text !== "string") {
    return { ok: false, reason: "unconfirmed" }
  }
  return parseNumber(Decimal, snapshot.text, binding)
}

function parseNumber(Decimal, text, binding) {
  if (text === "") {
    if (binding && !binding.field.nullable) return { ok: false, reason: "required" }
    return { ok: true, value: null }
  }
  const parsed = Decimal.parse(text)
  if (!parsed.ok) {
    if (parsed.reason === "format" && /^-?[0-9]+\.$/.test(text)) return { ok: false, reason: "incomplete" }
    return parsed
  }
  if (!binding) return parsed

  // 同次安装的编码器按原投影判断能否无损表达。提交仍交 Decimal。
  const { field, encodeDecimal } = binding
  try {
    if (typeof encodeDecimal(field, parsed.value, field.name) === "string") return parsed
  } catch {
    // 不把编码异常或输入内容交给提示层。
  }
  return { ok: false, reason: "field" }
}

// 宿主按已核的原投影绑定。read 只同步回读原生文字和组字状态，不得重入或触发事件。
export function bindNumber(name, source, { field, Decimal, encodeDecimal, read }) {
  if (typeof source?.value !== "string" || field?.kind !== "decimal" || field.name !== name ||
      typeof field.nullable !== "boolean" || !Number.isSafeInteger(field.precision) ||
      !Number.isSafeInteger(field.scale) || typeof Decimal?.parse !== "function" ||
      typeof encodeDecimal !== "function" || typeof read !== "function") {
    throw new TypeError("数值输入须绑定原字段和编码器")
  }
  const binding = { field: Object.freeze({ ...field }), encodeDecimal }
  // 从未挂载时，只信初值和按原修订确认的回填。直接编辑不能自行证明有效。
  source.suppliedRevision = source.revision
  function current() {
    if (!source.editor) return source.suppliedRevision === source.revision
    const snapshot = source.editor.current()
    return snapshot?.composition === "confirmed" && snapshot.text === source.value
  }
  function matches() {
    if (!source.editor) return true
    const native = read(source.editor)
    return native?.composition === "confirmed" && native.text === source.value
  }
  return { name, source, current, matches, parse: () => parseNumber(Decimal, source.value, binding) }
}

function same(left, right) {
  return left === right || (left !== null && right !== null && left.compare(right) === 0)
}

// 一个独立控件对应一份展示信号。换记录须中止原信号，只绑定已提交的属性。
export function numberInput(Decimal, signal) {
  let active, source

  function mount(value, selection) {
    const lifetime = new AbortController()
    const owner = AbortSignal.any([signal, lifetime.signal])
    const field = { value: value?.toString() ?? "", revision: Symbol() }
    function edit(text) {
      if (text !== undefined) field.value = text
      return true
    }
    const editor = sourceEditor(field, owner, selection, {
      active: () => source?.field === field,
      edit,
      compose: unchanged => unchanged() ? edit : undefined
    })
    if (!editor) return
    field.editor = editor
    return { lifetime, field, editor, value }
  }

  return function bind(props, selection) {
    const token = Symbol()
    active = token
    if (signal.aborted) return
    const { value, onChange, accessibilityLabel, disabled = false, readOnly = false } = props
    if (active !== token || signal.aborted) return
    if ((value !== null && !(value instanceof Decimal)) || typeof onChange !== "function" ||
        typeof accessibilityLabel !== "string" || !accessibilityLabel.isWellFormed() ||
        !/[^\s\u0085]/u.test(accessibilityLabel) ||
        typeof disabled !== "boolean" || typeof readOnly !== "boolean" ||
        "field" in props || "defaultValue" in props || "checked" in props) {
      source?.lifetime.abort()
      source = undefined
      return
    }
    // 同值回声沿用原文和选区。只读或禁用时不能把未确认的组字带入新绑定。
    if (!source || !same(source.value, value) || ((readOnly || disabled) && !source.editor.canReparent())) {
      source?.lifetime.abort()
      source = undefined
      const next = mount(value, selection)
      if (active !== token || signal.aborted) {
        next?.lifetime.abort()
        return
      }
      if (!next) return
      source = next
    }
    const { field, editor } = source
    const current = () => active === token ? editor.current() : undefined
    function update(previous, event) {
      if (disabled || !previous || current() !== previous) return false
      const { text, composition, unit, anchor, focus } = event
      if (active !== token) return false
      if (readOnly && (text !== previous.text || previous.composition !== "confirmed" ||
          composition !== "confirmed")) return false
      const before = field.value
      if (!editor.update(previous, { text, composition, unit, anchor, focus })) return false
      if (field.value === before) return true
      const parsed = readNumber(Decimal, current())
      source.problem = parsed.ok ? undefined : parsed.reason
      if (parsed.ok && !same(source.value, parsed.value)) {
        source.value = parsed.value
        onChange(parsed.value)
      }
      return true
    }
    const problem = () => current()?.composition === "confirmed" ? source.problem : undefined
    return Object.freeze({ current, update, problem })
  }
}
