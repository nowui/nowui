// 只读本次编辑原文。独立控件没有字段精度，不从显示值或上一次合法值补全。
export function readNumber(Decimal, snapshot, binding) {
  if (snapshot?.composition !== "confirmed" || typeof snapshot.text !== "string") {
    return { ok: false, reason: "unconfirmed" }
  }
  const { text } = snapshot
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

// 宿主按已核的原投影绑定。read 必须从该编辑器同步回读原生文字和组字状态。
export function bindNumber(name, source, { field, Decimal, encodeDecimal, read }) {
  if (typeof source?.value !== "string" || field?.kind !== "decimal" || field.name !== name ||
      typeof field.nullable !== "boolean" || !Number.isSafeInteger(field.precision) ||
      !Number.isSafeInteger(field.scale) || typeof Decimal?.parse !== "function" ||
      typeof encodeDecimal !== "function" || typeof read !== "function") {
    throw new TypeError("数值输入须绑定原字段和编码器")
  }
  const binding = { field: Object.freeze({ ...field }), encodeDecimal }
  function current() {
    const editor = source.editor
    const snapshot = editor.current()
    if (snapshot?.composition !== "confirmed" || snapshot.text !== source.value) return
    const native = read(editor)
    if (native?.composition === "confirmed" && native.text === snapshot.text) return snapshot
  }
  return { name, source, current, parse: () => readNumber(Decimal, current(), binding) }
}
