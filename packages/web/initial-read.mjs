// 仅在受信导航内交接原 SDK 任务。宿主按实际安装、调用点、展示期、任职、
// 授权和数据修订返回同一冻结任务，换代须同步中止 scope.signal。
const tickets = new WeakSet()

function frozen(value, ...fields) {
  return value && typeof value === "object" && Object.isFrozen(value) &&
    fields.every(name => Object.hasOwn(Object.getOwnPropertyDescriptor(value, name) ?? {}, "value"))
}

export function initialRead(current) {
  if (typeof current !== "function") throw new TypeError("缺少首显任务核验")
  const lifetime = new AbortController()
  let registered = false, pending, consumer

  function discard() {
    pending = undefined
    lifetime.abort()
  }

  // body 取自原传输实际收到的编码，result 是同一次 request 返回的 Promise。
  function keep(task) {
    if (registered) return false
    registered = true
    const stop = task && Object.getOwnPropertyDescriptor(task, "stop")?.value
    if (!(stop instanceof AbortController)) return false
    if (lifetime.signal.aborted || !frozen(task, "query", "scope", "grant", "body", "result", "stop") ||
        !frozen(task.grant, "ticket", "signal", "current")) {
      stop.abort()
      return false
    }
    const { query, scope, grant, body, result } = task
    const { ticket } = grant
    if (tickets.has(ticket)) return false
    if (!frozen(query, "kind", "operation", "body") || query.kind !== "query" || !frozen(query.operation) ||
        typeof body !== "string" || !body || body !== query.body || !(result instanceof Promise) ||
        !frozen(scope, "context", "operationId", "signal") || !(scope.signal instanceof AbortSignal) ||
        !(grant.signal instanceof AbortSignal) || typeof grant.current !== "function" ||
        !frozen(ticket, "context", "operationId") ||
        !frozen(ticket.context, "target") || ticket.context.target !== "web" || ticket.context !== scope.context ||
        typeof ticket.operationId !== "string" || !ticket.operationId || ticket.operationId !== scope.operationId) {
      stop.abort()
      return false
    }
    tickets.add(ticket)
    // 领取前失败或已放弃时也要处理拒绝。领取者仍从原 Promise 取得结果或错误。
    void result.catch(() => {})
    const signal = AbortSignal.any([lifetime.signal, scope.signal, grant.signal, stop.signal])
    if (signal.aborted) {
      stop.abort()
      return false
    }
    signal.addEventListener("abort", () => {
      pending = undefined
      // 停底层任务也可能同步重入，先撤下接管的原帧。
      consumer?.abort()
      consumer = undefined
      stop.abort()
    }, { once: true })

    let checking = false
    function active() {
      if (!checking && !signal.aborted) {
        checking = true
        try {
          if (grant.current() === true && !signal.aborted && current() === task && !signal.aborted) return true
        } catch {
          // 失去证据后，即使宿主再次返回原引用也不得恢复。
        } finally {
          checking = false
        }
      }
      discard()
      return false
    }
    pending = { query, scope, body, result, signal, active }
    return true
  }

  // view 是本次调用独占的控制器，已接入展示作用域。核验失败不占用新视图。
  function claim(query, scope, body, view) {
    const item = pending
    pending = undefined
    if (!item) {
      if (!registered) discard()
      return
    }
    if (item.query !== query || item.scope !== scope || item.body !== body ||
        !(view instanceof AbortController) || view.signal.aborted || !item.active() || view.signal.aborted) return discard()
    consumer = view
    view.signal.addEventListener("abort", discard, { once: true, signal: item.signal })
    return Object.freeze({ result: item.result, current: item.active })
  }

  return Object.freeze({ keep, claim, discard })
}
