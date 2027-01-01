import { showHost } from "../ui/show-host.mjs"
import { initialRead } from "./initial-read.mjs"

// 同一受信装配按已接管的会话代次绑定一次。authenticationCalls 的 lifetime 同时覆盖本地退出与装配撤销。
// 原查询、任职、页面和任务仍逐次核权。换代须中止原会话信号，不能借后继继续展示。
export function sessionReads(lifetime, session, currentSession) {
  if (!(lifetime instanceof AbortSignal) || !session || !Object.isFrozen(session) ||
      !(session.signal instanceof AbortSignal) || typeof currentSession !== "function") {
    throw new TypeError("缺少原会话作用域")
  }
  const lost = new AbortController()
  const signal = AbortSignal.any([lifetime, session.signal, lost.signal])

  function live() {
    if (signal.aborted) return false
    try {
      if (currentSession() === session && !signal.aborted) return true
    } catch { /* 不再接受原代 */ }
    lost.abort()
    return false
  }
  if (!live()) throw new TypeError("会话已失效")

  function initial(current) {
    if (typeof current !== "function") throw new TypeError("缺少首显任务核验")
    const slot = initialRead(() => live() && current())
    function keep(task) {
      // 先由原入口登记任务并接住拒绝，再核登记期间是否退出。
      if (!slot.keep(task)) return false
      signal.addEventListener("abort", slot.discard, { once: true, signal: task.stop.signal })
      if (live() && !task.stop.signal.aborted) return true
      slot.discard()
      return false
    }
    return Object.freeze({ ...slot, keep })
  }

  function display(build, query, host) {
    const attach = showHost(build, query, host)
    return (...args) => {
      if (!live()) return
      const view = attach(...args)
      if (!view) return
      if (!live()) return view.dispose()
      // 模板仍在，先按原帧遮蔽并清空，再结束实例。正常卸载由模板自己清空。
      function stop() {
        try { view.hide() } finally { view.dispose() }
      }
      signal.addEventListener("abort", stop, { once: true })
      return Object.freeze({
        show: () => live() && view.show(),
        hide: view.hide,
        dispose() {
          signal.removeEventListener("abort", stop)
          view.dispose()
        }
      })
    }
  }
  return Object.freeze({ initialRead: initial, showHost: display })
}
