// 一个协调器对应一个窗口代次。触发者由宿主按实例和代次提供，不能只比较行键。
// current 核实归属及当前权限。只有实际关闭才恢复焦点，动作本身不改变 open。
export function dialogWindow(host) {
  let active
  let recovery
  let stopped = false

  function focusChanged() {
    const pending = recovery
    recovery = undefined
    pending?.abort()
  }

  function open(trigger, { onConfirm, onCancel }) {
    if (stopped || active || host.current(trigger) !== true) return
    if (typeof onConfirm !== "function" && typeof onCancel !== "function") return
    const controller = new AbortController()
    const { signal } = controller
    let decided = false

    function decide(action) {
      if (active !== dialog || decided || typeof action !== "function" || host.current(trigger) !== true) return false
      decided = true
      action()
      return true
    }

    async function closed() {
      if (active !== dialog) return "stale"
      active = undefined
      const valid = () => !signal.aborted && host.current(trigger) === true
      // 关停不等待平台返回。适配器仍须在执行前复核，迟到结果不能证明聚焦。
      const cancelled = new Promise(resolve => {
        if (signal.aborted) resolve(false)
        else signal.addEventListener("abort", () => resolve(false), { once: true })
      })
      try {
        if (!valid()) return "stale"
        const target = host.location(trigger) === "unloaded" ? host.entry(trigger) : trigger
        if (!target || host.current(target) !== true) return "stale"
        if (host.location(target) === "offscreen") {
          const mounted = await Promise.race([cancelled, host.mount(target, signal)])
          if (!valid()) return "stale"
          if (mounted !== true) return "unavailable"
        }
        // 异步平台须在实际聚焦前调用此检查，并在撤销时停止尚未执行的动作。
        const ready = () => valid() && host.current(target) === true && host.location(target) === "mounted" &&
          (target === trigger || (host.location(trigger) === "unloaded" && host.entry(trigger) === target))
        if (!ready()) return "stale"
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
      confirm: () => decide(onConfirm),
      cancel: () => decide(onCancel),
      closed
    })
    const previous = recovery
    recovery = controller
    active = dialog
    previous?.abort()
    return dialog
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
