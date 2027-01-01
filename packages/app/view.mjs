import { taskSlot } from "../ui/tasks.mjs"

const encoder = new TextEncoder()
const path = (slot, field) => `rows[${slot}].${field}`

// 仅发独立展示叶子。每项计入转义后的路径、冒号和值，另计大括号和项间逗号。
// 先检查整轮能否分块，单个字段超限不能发出前半轮。
function blocks(fields, values, previous, dirty, budget) {
  const result = []
  let patch = {}, size = 2
  for (const [index, row] of values.entries()) {
    for (const field of fields) {
      const name = path(index, field)
      if (row[field] === previous?.[index][field] && !dirty.has(name)) continue
      const bytes = encoder.encode(JSON.stringify({ [name]: row[field] })).length
      if (bytes > budget) throw new RangeError("单项视图更新超过字节预算")
      if (size > 2 && size + bytes - 1 > budget) {
        result.push(Object.freeze(patch))
        patch = {}
        size = 2
      }
      size += bytes - (size === 2 ? 2 : 1)
      patch[name] = row[field]
    }
  }
  if (size > 2) result.push(Object.freeze(patch))
  return result
}

// 每个物理页面的固定行窗口一份。调用者只提供展示投影，行身份和修订不发往视图。
// 变更、重排与换绑均重新调度。组字仍由原编辑器持有。
export function viewQueue(page, current, rows, budget, host, projection) {
  const fields = projection === "text" ? ["text"] : projection === "text+checked" ? ["text", "checked"] : undefined
  if (!fields) throw new TypeError("未指定支持的行投影")
  if (!Number.isSafeInteger(budget) || budget < 1) throw new RangeError("视图更新预算无效")
  const capacity = rows.bindings().length
  const start = taskSlot(page)
  const dirty = new Set()
  let revision = 0, confirmed, pending

  function usable(scope) {
    return scope?.instance === page && !page.aborted && !scope.record.aborted && current() === scope
  }

  // 包括区域外提交按钮在内，按动作实际依赖的全部行绑定核对。
  function interactive(scope, dependencies) {
    if (!Array.isArray(dependencies) || !usable(scope)) return false
    if (!dependencies.length) return true
    if (confirmed?.scope !== scope) return false
    const list = rows.bindings()
    return dependencies.every(binding => {
      const i = confirmed.positions.get(binding)
      return i !== undefined && list[i] === binding &&
        !fields.some(field => dirty.has(path(i, field)))
    })
  }

  function sync(scope) {
    if (!usable(scope)) return
    const next = ++revision
    const task = start(async ({ wait, publish }) => {
      // 同步段内允许多次编辑和换序。发出前才从实际有序绑定定位路径。
      await wait(() => undefined)
      if (!usable(scope)) return
      scope.record.addEventListener("abort", task.cancel, { once: true })
      try {
        if (host.waitForPage) await wait(host.waitForPage)
        const list = Object.freeze(rows.bindings())
        const frame = Object.freeze({ scope, list, base: confirmed?.revision ?? 0, revision: next })
        function live() {
          if (revision !== next || !usable(scope) || list.length !== capacity) return false
          const now = rows.bindings()
          return now.length === capacity && list.every((binding, i) => binding === now[i])
        }
        if (!live()) return
        const values = list.map(binding => {
          const state = rows.read(binding)
          if (!state || typeof state !== "object" || Reflect.ownKeys(state).length !== fields.length) {
            throw new TypeError("展示字段不符")
          }
          const value = {}
          for (const field of fields) {
            const item = Object.getOwnPropertyDescriptor(state, field)?.value
            if (typeof item !== (field === "text" ? "string" : "boolean")) throw new TypeError("展示字段不符")
            value[field] = item
          }
          return value
        })
        const patches = blocks(fields, values, confirmed?.values, dirty, budget)
        // 等待取消后旧块仍可能落地。宿主须证明原票不再可能覆盖当前视图。
        // 即便值回到了上次确认的版本，所有已发未确认路径也须重新同步。
        if (pending && live()) {
          const old = pending
          if (await wait(() => host.fence(old)) !== old || pending !== old || !live()) return
          pending = undefined
        }
        for (const patch of patches) {
          if (!live()) return
          const ticket = Object.freeze({ frame, patch })
          for (const name of Object.keys(patch)) dirty.add(name)
          pending = ticket
          if (await wait(() => host.send(ticket)) !== ticket || pending !== ticket || !live()) return
          pending = undefined
        }
        // 只有全部数据和动作绑定都核准才推进，任务结束本身不算确认。
        if (live() && host.bind(frame) === frame && live()) publish(() => {
          const positions = new Map(list.map((binding, index) => [binding, index]))
          confirmed = { scope, revision: next, positions, values }
          dirty.clear()
        })
      } finally {
        scope.record.removeEventListener("abort", task.cancel)
      }
    })
    return task
  }

  return Object.freeze({ sync, interactive, confirmed: () => confirmed?.revision ?? 0 })
}
