// 一个协调器对应一个窗口代次。触发者由宿主按实例和代次提供，不能只比较行键。
// current 核实归属及当前权限。只有实际关闭才恢复焦点，动作本身不改变 open。
export function dialogWindow(host) {
  let active
  let recovery
  let stopped = false
  let checking = false

  // 核权可以同步关窗或再次触发动作。打开时应仍为空，决定时应仍是原弹层。
  function allowed(trigger, expected) {
    if (checking || stopped || active !== expected) return false
    checking = true
    try {
      return host.current(trigger) === true && !stopped && active === expected
    } finally {
      checking = false
    }
  }

  function focusChanged() {
    const pending = recovery
    recovery = undefined
    pending?.abort()
  }

  function open(trigger, { onConfirm, onCancel }) {
    if (typeof onConfirm !== "function" && typeof onCancel !== "function") return
    if (!allowed(trigger)) return
    const controller = new AbortController()
    const { signal } = controller
    let decided = false

    function decide(action) {
      if (decided || typeof action !== "function" || !allowed(trigger, dialog)) return false
      decided = true
      action()
      return true
    }

    async function closed() {
      if (active !== dialog) return "stale"
      active = undefined
      const current = target => !signal.aborted && host.current(trigger) === true &&
        (target === trigger || host.current(target) === true) && !signal.aborted
      // 关停不等待平台返回。适配器仍须在执行前复核，迟到结果不能证明聚焦。
      const cancelled = new Promise(resolve => {
        if (signal.aborted) resolve(false)
        else signal.addEventListener("abort", () => resolve(false), { once: true })
      })
      try {
        if (!current(trigger)) return "stale"
        const target = host.location(trigger) === "unloaded" ? host.entry(trigger) : trigger
        if (!target) return "stale"
        // 定位和查找入口都可能同步换绑。读取后再核原触发者与实际目标。
        function location() {
          if (!current(target)) return
          const position = host.location(target)
          if (target !== trigger && (host.location(trigger) !== "unloaded" || host.entry(trigger) !== target)) return
          if (current(target)) return position
        }
        let position = location()
        if (position === "offscreen") {
          const mounted = await Promise.race([cancelled, host.mount(target, signal)])
          if (mounted !== true) return current(target) ? "unavailable" : "stale"
          position = location()
        }
        if (position !== "mounted") return "stale"
        // 异步平台须在实际聚焦前调用此检查，并在撤销时停止尚未执行的动作。
        const ready = () => location() === "mounted"
        const applied = await Promise.race([cancelled, host.focus(target, signal, ready)])
        if (!ready()) return "stale"
        if (applied !== true) return "unavailable"
        return target === trigger ? "trigger" : "entry"
      } catch {
        return signal.aborted ? "stale" : "unavailable"
      } finally {
        if (recovery === controller) recovery = undefined
        controller.abort()
      }
    }

    const dialog = Object.freeze({
      // 决定回调读取受控字段时可能同步关窗。只认原弹层，不能借用新一轮的触发者。
      get active() { return active === dialog },
      confirm: () => decide(onConfirm),
      cancel: () => decide(onCancel),
      closed
    })
    const previous = recovery
    recovery = controller
    active = dialog
    previous?.abort()
    if (active === dialog) return dialog
  }

  return Object.freeze({
    open,
    focusChanged,
    stop() {
      stopped = true
      active = undefined
      focusChanged()
    }
  })
}
