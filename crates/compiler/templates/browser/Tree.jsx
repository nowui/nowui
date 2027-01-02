
// 每个父项都先于子项出现。整页只组装一次，各窗口分别保存交互状态。
const roots = []
const nodes = new Map()
for (const [id, parent, text] of rows) {
  const node = { id, text, children: [] }
  const siblings = parent === null ? roots : nodes.get(parent).children
  siblings.push(node)
  nodes.set(id, node)
}

// 折叠的子项不在 DOM 中。只在跨项移动时读取本树的可见顺序。
function move(item, key) {
  const visible = item.closest('[role="tree"]').querySelectorAll('[role="treeitem"]')
  if (key === "Home") return visible[0].focus()
  if (key === "End") return visible[visible.length - 1].focus()
  const index = Array.prototype.indexOf.call(visible, item)
  const step = key === "ArrowUp" ? -1 : 1
  visible[index + step]?.focus()
}

export default function Tree() {
  const [ready, setReady] = useState(false)
  const [active, setActive] = useState(roots[0]?.id)
  const [opened, setOpened] = useState(new Set())
  useEffect(() => { setReady(true) }, [])

  function toggle(id) {
    setOpened(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function key(event, node, expanded) {
    const item = event.currentTarget
    if (!ready || event.target !== item || event.nativeEvent.isComposing) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    switch (event.key) {
      case "ArrowUp":
      case "ArrowDown":
      case "Home":
      case "End":
        move(item, event.key)
        break
      case "ArrowRight":
      case "ArrowLeft": {
        const rtl = item.ownerDocument.defaultView.getComputedStyle(item).direction === "rtl"
        if ((event.key === "ArrowRight") !== rtl) {
          if (expanded) item.querySelector('[role="treeitem"]').focus()
          else if (node.children.length) toggle(node.id)
        } else if (expanded) toggle(node.id)
        else item.parentElement.closest('[role="treeitem"]')?.focus()
        break
      }
      case "Enter":
      case " ":
        if (node.children.length && !event.repeat) toggle(node.id)
        break
      default: return
    }
    event.stopPropagation()
    event.preventDefault()
  }

  function item(node) {
    const branch = node.children.length > 0
    const expanded = opened.has(node.id)
    return <li key={node.id} role="treeitem" aria-label={node.text}
      aria-expanded={branch ? expanded : undefined} tabIndex={ready && active === node.id ? 0 : -1}
      onFocus={event => { if (event.target === event.currentTarget) setActive(node.id) }}
      onKeyDown={event => key(event, node, expanded)}>
      <span className="leaf" onClick={event => {
        if (!ready) return
        event.currentTarget.parentElement.focus()
        if (branch) toggle(node.id)
      }}>{node.text}</span>
      {expanded && <ul role="group">{node.children.map(item)}</ul>}
    </li>
  }

  return <ul role="tree" aria-label={label} aria-disabled={!ready}>{roots.map(item)}</ul>
}
