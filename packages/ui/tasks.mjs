// 每个所有者的同一刷新动作持有一个槽。已发命令的登记和核对独立于窗口。
export function taskSlot(owner) {
  let active

  return function start(action) {
    if (owner.aborted) return
    const cancel = new AbortController()
    const signal = AbortSignal.any([owner, cancel.signal])
    const prior = active
    active = cancel
    prior?.abort()

    const current = () => active === cancel && !signal.aborted
    const drained = Promise.withResolvers()
    // 动作和每次实际调用分别持有一份，取消等待不释放底层调用。
    let pending = 1
    function release() {
      if (--pending === 0) drained.resolve()
    }

    async function wait(invoke) {
      if (!current()) throw signal.reason ?? new Error("动作已结束")
      const result = Promise.withResolvers()
      const stop = () => result.reject(signal.reason)
      signal.addEventListener("abort", stop, { once: true })
      pending++
      try {
        Promise.resolve(invoke(signal)).then(result.resolve, result.reject).then(release)
      } catch (error) {
        release()
        result.reject(error)
      }
      try {
        const value = await result.promise
        signal.throwIfAborted()
        return value
      } finally {
        signal.removeEventListener("abort", stop)
      }
    }

    function publish(effect) {
      if (!current()) return false
      effect()
      return true
    }

    async function run() {
      try {
        // 旧动作的中止监听器可能已同步启动下一轮。
        if (!current()) return "cancelled"
        await action(Object.freeze({ wait, publish }))
        return current() ? "completed" : "cancelled"
      } catch (error) {
        if (signal.aborted && error === signal.reason) return "cancelled"
        throw error
      } finally {
        if (active === cancel) active = undefined
        release()
      }
    }

    return Object.freeze({
      done: run(),
      drained: drained.promise,
      cancel: () => cancel.abort()
    })
  }
}
