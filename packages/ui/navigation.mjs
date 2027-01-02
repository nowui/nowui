// 同一窗口只允许一次打开在途。无结果调用不建立返回等待。
export function navigationSlot(current, enter, host, binding) {
  let pending

  function begin(scope, source, action, destination, result) {
    if (pending || !host || !scope?.record || scope !== current() ||
        !source || !action || !destination) return false
    const { signal, open, authorized, displayed } = host
    if (!(signal instanceof AbortSignal) || typeof open !== "function" ||
        typeof authorized !== "function" || typeof displayed !== "function") return false
    const lifetime = AbortSignal.any([scope.record, result?.signal ?? signal])
    if (lifetime.aborted) return false
    const ticket = Object.freeze({ scope, source, action, destination, signal: lifetime })
    const live = () => pending === ticket && current() === scope && !lifetime.aborted

    function release() {
      lifetime.removeEventListener("abort", release)
      if (pending === ticket) pending = undefined
    }

    function approved(instance) {
      try {
        return authorized(ticket) === true && live() &&
          (instance === undefined || (displayed(ticket, instance) === true && live()))
      } catch {
        return false
      }
    }

    let deciding = false
    function observe(proof) {
      if (deciding || !live() || proof?.ticket !== ticket || proof.destination !== destination) return false
      if (proof.outcome === "cancelled" || proof.outcome === "rejected") {
        release()
        result?.failed(ticket)
        return true
      }
      const instance = proof.instance
      if (proof.outcome !== "displayed" || !instance) return false
      deciding = true
      try {
        if (!approved(instance)) return false
        // 只为本票已核准的离开保留等待。正常离开仍撤销旧展示及打开票。
        if (result && !result.display(ticket, instance)) return false
        return !!enter(scope, instance)
      } finally {
        deciding = false
      }
    }

    pending = ticket
    lifetime.addEventListener("abort", release, { once: true })
    if (!approved()) {
      release()
      return false
    }
    try {
      // 只有 observe 收到最终事实才能结算，调用返回或异常均不能证明平台结果。
      const opening = result ? open(ticket, observe, result.back) : open(ticket, observe)
      Promise.resolve(opening).catch(() => {})
    } catch {
      // 交接中断也可能已经打开，仍待原票核实。
    }
    return true
  }

  // 由原动作 wait 传入任务信号。打开票在目标展示时失效，此后仅作原调用的身份。
  // 宿主须用 returned 独立核实实际退栈、来源重新挂载、会话和结果。
  function waitNavigation(scope, source, action, destination, task) {
    if (!scope?.record || current() !== scope || !(task instanceof AbortSignal) ||
        !(host?.signal instanceof AbortSignal) || typeof host.returned !== "function") return
    const owner = binding(scope.instance)
    if (!owner) return
    const signal = AbortSignal.any([owner, host.signal, task])
    if (signal.aborted) return
    const { promise, resolve } = Promise.withResolvers()
    let receipt, target
    let returning = false
    let watch = scope.record

    function close(take) {
      watch.removeEventListener("abort", stop)
      signal.removeEventListener("abort", stop)
      receipt = undefined
      resolve(take)
    }

    function stop() { close() }

    function display(ticket, instance) {
      const live = binding(instance)
      if (!live || instance === scope.instance || signal.aborted) return false
      // 在目标同步钩子之前登记。目标再打开下一页时只结束展示，不结束本次访问。
      watch.removeEventListener("abort", stop)
      watch = live
      watch.addEventListener("abort", stop, { once: true })
      receipt = ticket
      target = instance
      return true
    }

    // 先移除登记。等待恢复到原动作时，再核当次来源和独立授权。
    function settle(view, decision, valid) {
      const currentView = () => !signal.aborted && current() === view
      if (!view || !currentView()) return stop()
      let used = false
      close(() => {
        if (used || !currentView()) return
        used = true
        try {
          if (valid() && currentView()) return decision
        } catch {
          // 失去独立核实依据时也已消费，不能再试。
        }
      })
    }

    function back(proof) {
      const from = current()
      if (returning || !receipt || signal.aborted || watch.aborted || from?.instance !== target) return false
      returning = true
      try {
        const ticket = receipt
        const outcome = proof?.outcome
        if (outcome !== "confirmed" && outcome !== "cancelled") return false
        const decision = Object.freeze(outcome === "confirmed" ? { outcome, value: proof.value } : { outcome })
        const matches = () => proof.ticket === ticket && proof.instance === target && proof.source === source &&
          proof.outcome === outcome && (outcome !== "confirmed" || Object.is(proof.value, decision.value))
        const valid = () => matches() && host.returned(ticket, proof, current()) === true && matches()
        try {
          if (!valid()) return false
        } catch {
          return false
        }
        if (receipt !== ticket || current() !== from || signal.aborted || watch.aborted) return false
        watch.removeEventListener("abort", stop)
        const view = enter(from, scope.instance)
        settle(view, decision, valid)
        return !!view
      } finally {
        returning = false
      }
    }

    watch.addEventListener("abort", stop, { once: true })
    signal.addEventListener("abort", stop, { once: true })
    if (!begin(scope, source, action, destination, {
      signal, back, display,
      failed(ticket) {
        settle(scope, Object.freeze({ outcome: "failed" }), () => host.authorized(ticket) === true)
      }
    })) stop()
    return promise
  }

  return {
    beginNavigation: (scope, source, action, destination) => begin(scope, source, action, destination),
    waitNavigation
  }
}
