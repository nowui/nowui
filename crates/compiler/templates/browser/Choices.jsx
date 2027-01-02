import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { choiceGroup } from "./ui/selection.mjs"

function available(event) {
  return event.isTrusted && !event.defaultPrevented && !event.nativeEvent.defaultPrevented &&
    event.currentTarget.isConnected && !event.currentTarget.disabled
}

// 方向键只请求移焦。由实际收到焦点的原生控件更新唯一的 Tab 入口。
function move(event) {
  const node = event.currentTarget
  if (!available(event) || node.ownerDocument.activeElement !== node ||
      event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return
  const key = event.key
  const horizontal = key === "ArrowLeft" || key === "ArrowRight"
  if (!horizontal && key !== "ArrowUp" && key !== "ArrowDown") return
  event.preventDefault()
  const rtl = horizontal && node.ownerDocument.defaultView.getComputedStyle(node).direction === "rtl"
  const next = (key === "ArrowDown" || key === "ArrowRight") !== rtl
  const item = next ? node.parentElement.nextElementSibling : node.parentElement.previousElementSibling
  item?.querySelector("input")?.focus()
}

export default function Choices(props) {
  const { type, options, accessibilityLabel, value } = props
  const multiple = type === "checkbox"
  const [ready, setReady] = useState(false)
  const [anchor, setAnchor] = useState(multiple ? options[0]?.key : value)
  const disabled = !ready || props.disabled === true
  const current = useRef(null)
  useEffect(() => { setReady(true) }, [])
  useLayoutEffect(() => {
    if (disabled) return
    const owner = new AbortController()
    const change = choiceGroup(multiple, owner.signal)(props)
    current.current = { props, change }
    return () => { owner.abort(); current.current = null }
  }, [disabled, multiple, props])

  const selected = new Set(multiple ? value : [value])
  function change(event, key) {
    const live = current.current
    if (disabled || !available(event) || live?.props !== props || !live.change) return
    const checked = event.currentTarget.checked
    if (checked === selected.has(key) || !multiple && !checked) return
    live.change(multiple ? (checked ? [...value, key] : value.filter(k => k !== key)) : key)
  }
  return <div role={multiple ? "group" : "radiogroup"} aria-label={accessibilityLabel} aria-disabled={disabled}>
    {options.map(({key, label}) => <label key={key}>
      <input type={type} disabled={disabled} checked={selected.has(key)}
        tabIndex={!disabled && key === anchor ? 0 : -1}
        onFocus={event => {
          const node = event.currentTarget
          if (!disabled && !node.disabled && current.current?.props === props &&
              node.ownerDocument.activeElement === node) setAnchor(key)
        }}
        onKeyDown={event => { if (!disabled && current.current?.props === props) move(event) }}
        onChange={event => change(event, key)} />
      <span className="leaf">{label}</span>
    </label>)}
  </div>
}
