function validLabel(label) {
  return typeof label === "string" && label.isWellFormed() && /[^\s\u0085]/u.test(label)
}

// 只接受宿主已核准的完整本地候选，按原键比较，不以标签或位置代替键。
function candidateKeys(options) {
  if (!Array.isArray(options)) return
  const keys = new Set()
  for (const option of options) {
    const key = option?.key
    if (typeof key !== "string" || !key || keys.has(key) || !validLabel(option.label)) return
    keys.add(key)
  }
  return keys
}

function selection(keys, value, multiple) {
  const items = multiple ? value : [value]
  if (!Array.isArray(items) || items.length > keys.size) return
  const selected = new Set()
  for (const key of items) {
    if (!keys.has(key) || selected.has(key)) return
    selected.add(key)
  }
  return selected
}

// 每个控件实例独立绑定。初始化与回填只替换绑定，不触发用户变更。
export function choiceGroup(multiple, signal) {
  let current
  return function bind(props) {
    const token = Symbol()
    current = token
    if (signal.aborted || "field" in props || "defaultValue" in props || "checked" in props) return
    const { options, value, accessibilityLabel, disabled = false, onChange } = props
    if (!validLabel(accessibilityLabel) || typeof disabled !== "boolean" || typeof onChange !== "function") return
    const keys = candidateKeys(options)
    if (!keys) return
    const before = selection(keys, value, multiple)
    if (!before) return

    return function change(value) {
      if (signal.aborted || current !== token || disabled) return false
      const next = selection(keys, value, multiple)
      if (!next || signal.aborted || current !== token) return false
      if (next.size === before.size && [...next].every(key => before.has(key))) return false
      // 整批通过才交付，回调重入或迟到事件不能再次消费原绑定。
      current = undefined
      onChange(multiple ? Object.freeze([...next]) : value)
      return true
    }
  }
}
