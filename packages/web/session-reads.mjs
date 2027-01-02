import { sessionHost, sessionScope } from "../ui/session-reads.mjs"
import { initialRead } from "./initial-read.mjs"

export function sessionReads(lifetime, session, currentSession) {
  const owner = sessionScope(lifetime, session, currentSession, readers)
  return Object.freeze({ ...readers(owner), appointment: owner.appointment })
}

function readers(scope) {
  const { signal, live, origin } = scope
  function initial(current) {
    if (typeof current !== "function") throw new TypeError("缺少首显任务核验")
    const slot = initialRead(() => live() && current())
    function keep(task) {
      // 先由原入口登记任务并接住拒绝，再核登记期间是否退出。
      if (!slot.keep(task)) return false
      signal.addEventListener("abort", slot.discard, { once: true, signal: task.stop.signal })
      if ((!origin || task.scope.origin === origin) && live() && !task.stop.signal.aborted) return true
      slot.discard()
      return false
    }
    return Object.freeze({ ...slot, keep })
  }

  function display(build, query, host) {
    return sessionHost(scope, build, query, host)
  }
  return Object.freeze({ initialRead: initial, showHost: display })
}
