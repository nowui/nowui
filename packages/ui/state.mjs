// 每个页面或具名组件实例独立持有。编译器证明调用位置固定，宿主核对动作归属。
// 这里按调用顺序保存值，只有成功提交的求值才能发布回调。
export function stateSlots(signal) {
  let values
  let current
  let pending
  let busy = false

  function clear() {
    values = current = pending = undefined
  }
  if (!signal.aborted) signal.addEventListener("abort", clear, { once: true })

  function synchronous(value) {
    if (typeof value === "function" || typeof value?.then === "function") {
      throw new TypeError("需要同步的非函数状态值")
    }
    return value
  }

  function prepare(evaluate) {
    if (signal.aborted) return
    if (busy) throw new Error("不能在求值或前值更新中重入渲染")
    const token = Symbol()
    pending = token
    const initial = []
    let count = 0
    let rendering = true
    let committed = false

    function useState(seed) {
      if (!rendering || signal.aborted) throw new Error("状态只能在本次同步求值期间声明")
      const index = count++
      if (values && index >= values.length) throw new Error("状态调用次数变化")
      if (!values) initial.push(synchronous(seed))
      const captured = (values ?? initial)[index]

      function set(next) {
        if (signal.aborted) return
        if (busy) throw new Error("不能在求值或前值更新中写入状态")
        if (!committed) return
        busy = true
        try {
          const before = values[index]
          const after = synchronous(typeof next === "function" ? next(before) : next)
          if (!signal.aborted && !Object.is(before, after)) {
            values[index] = after
            pending = undefined
          }
        } finally {
          busy = false
        }
      }
      return [captured, set]
    }

    let view
    busy = true
    try {
      view = evaluate(useState)
      if (typeof view?.then === "function") throw new TypeError("页面求值必须同步")
      if (values && count !== values.length) throw new Error("状态调用次数变化")
    } finally {
      rendering = busy = false
    }
    return function commit() {
      if (pending !== token || busy || signal.aborted) return false
      pending = undefined
      values ??= initial
      current = view
      committed = true
      return true
    }
  }

  return Object.freeze({ prepare, current: () => current })
}
