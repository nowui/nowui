import { taskSlot } from "../ui/tasks.mjs"

// 每个纵向滚动区域独立持有。平台提供实际所有者和起点，负责判定手势是否成立。
export function refreshControl(display) {
  let binding
  return function bind(owner, atStart, refresh) {
    const before = binding
    const lifetime = new AbortController()
    binding = lifetime
    before?.abort()
    if (display.aborted || lifetime.signal.aborted || !owner ||
        typeof atStart !== "function" || typeof refresh !== "function") return

    const signal = AbortSignal.any([display, lifetime.signal])
    const start = taskSlot(signal)
    let pending, busy = false, checking = false

    function eligible(source) {
      if (checking || source !== owner || signal.aborted) return false
      checking = true
      try {
        return atStart(owner) === true && !signal.aborted
      } finally {
        checking = false
      }
    }

    return function pull(source) {
      if (busy || pending || !eligible(source)) return
      function finish(current, confirmed) {
        if (pending !== finish) return
        pending = undefined
        if (confirmed !== true || !eligible(current)) return
        busy = true
        const task = start(refresh)
        // 失效只结束本次等待。实际调用未结算时，同一绑定不再次受理。
        task.drained.then(() => { busy = false })
        return task
      }
      pending = finish
      return finish
    }
  }
}
