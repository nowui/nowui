import { showHost } from "../ui/show-host.mjs"
import { restoreDraft } from "../ui/restore.mjs"
import { initialRead } from "./initial-read.mjs"

// 同一受信装配按已接管的会话代次绑定一次。authenticationCalls 的 lifetime 同时覆盖本地退出与装配撤销。
// 原查询、任职、页面和任务仍逐次核权。换代须中止原会话信号，不能借后继继续展示。
export function sessionReads(lifetime, session, currentSession) {
  if (!(lifetime instanceof AbortSignal) || !session || !Object.isFrozen(session) ||
      !(session.signal instanceof AbortSignal) || typeof currentSession !== "function") {
    throw new TypeError("缺少原会话作用域")
  }
  const owner = binding(lifetime, session, currentSession)
  function appointment(origin, current) {
    const keys = ["application", "domain", "account", "appointment"]
    if (!origin || !Object.isFrozen(origin) ||
        ![...keys, "session", "signal"].every(k => Object.hasOwn(Object.getOwnPropertyDescriptor(origin, k) ?? {}, "value")) ||
        origin.session !== session || !(origin.signal instanceof AbortSignal) || typeof current !== "function" ||
        !keys.every(k => (k === "appointment" && origin[k] === null) ||
          (typeof origin[k] === "string" && origin[k].length > 0))) throw new TypeError("缺少原任职作用域")
    const { signal, live } = binding(owner.signal, origin, () => owner.live() && current(origin))

    // 切换仅撤本次展示，任职信号同时覆盖所有展示、恢复和独立用途。
    function display(stop) {
      const active = AbortSignal.any([signal, stop])
      return readers(active, () => !active.aborted && live() && !active.aborted, origin)
    }
    function restore(host) {
      if (!(host?.signal instanceof AbortSignal) || typeof host.current !== "function" ||
          typeof host.read !== "function") return Promise.resolve()
      const { manifest } = host
      return restoreDraft({
        manifest, signal: AbortSignal.any([signal, host.signal]),
        get Instant() { return host.Instant },
        current: ref => keys.every(k => ref.partition[k] === origin[k]) &&
          live() && host.current(ref, origin) === true,
        read: (ref, stop) => host.read(ref, stop)
      })
    }
    // 文件和可见流仍由各自宿主按原票核准用途、来源和范围。
    function authorize(check) {
      return ticket => {
        if (!live()) return
        const grant = check(ticket, origin)
        if (grant?.origin !== origin || grant.ticket !== ticket || !(grant.signal instanceof AbortSignal) ||
            typeof grant.current !== "function") return
        const active = AbortSignal.any([signal, grant.signal])
        return Object.freeze({
          ticket, signal: active,
          current: () => !active.aborted && live() && !active.aborted && grant.current() === true && !active.aborted
        })
      }
    }
    return Object.freeze({ display, restoreDraft: restore, authorize })
  }
  return Object.freeze({ ...readers(owner.signal, owner.live), appointment })
}

function binding(lifetime, source, current) {
  const lost = new AbortController()
  const signal = AbortSignal.any([lifetime, source.signal, lost.signal])

  function live() {
    if (signal.aborted) return false
    try {
      if (current() === source && !signal.aborted) return true
    } catch { /* 不再接受原代 */ }
    lost.abort()
    return false
  }
  if (!live()) throw new TypeError("读取作用域已失效")
  return { signal, live }
}

function readers(signal, live, origin) {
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
    const attach = showHost(build, query, host, origin && { origin, signal, live })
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
