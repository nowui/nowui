// 每窗一个无结果导航槽。来源条目、动作绑定和目标条目均由宿主按实际安装提供。
// 返回 true 只表示已交给宿主。受理、失联及未知都保留原票，禁止自动重发。
export function navigationSlot(current, show, host) {
  let pending
  return function begin(scope, source, action, destination) {
    if (pending || !host || !scope?.record || scope !== current() ||
        !source || !action || !destination) return false
    const { signal, open, authorized, displayed } = host
    if (!(signal instanceof AbortSignal) || typeof open !== "function" ||
        typeof authorized !== "function" || typeof displayed !== "function") return false
    const lifetime = AbortSignal.any([scope.record, signal])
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
        return true
      }
      const instance = proof.instance
      if (proof.outcome !== "displayed" || !instance) return false
      deciding = true
      try {
        // 必须由平台独立确认该条目与实际挂载实例，不能仅凭同名路由切换。
        if (!approved(instance)) return false
        return show(scope, instance)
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
      Promise.resolve(open(ticket, observe)).catch(() => {})
    } catch {
      // 交接中断也可能已经打开，仍待原票核实。
    }
    return true
  }
}
