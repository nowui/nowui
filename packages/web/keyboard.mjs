// 一个复合控件只有一个键盘入口。宿主按可聚焦顺序提供稳定键，
// 只转交控件本身的导航和确认，行内独立动作留在原入口。
export function keyboardFocus(signal) {
  let active, anchor
  return function bind(keys, confirm) {
    active = undefined
    if (signal.aborted || !Array.isArray(keys) || typeof confirm !== "function") return
    const order = [...keys]
    const positions = new Map()
    for (const key of order) {
      if (typeof key !== "string" || !key || positions.has(key)) return
      positions.set(key, positions.size)
    }
    if (!positions.has(anchor)) anchor = undefined
    const current = () => !signal.aborted && active === binding
    let focused, pending, held

    function leave() {
      focused = pending = held = undefined
    }

    // 方向移动只提出定位。平台在执行前复核，成功反馈后才能确认选择。
    function locate(step = 0) {
      if (!current() || ![0, 1, -1].includes(step)) return
      if (step && focused === undefined) return
      const key = step ? order[positions.get(focused) + step] : anchor ?? order[0]
      if (key === undefined) return
      held = undefined
      const ready = () => current() && pending === ready
      pending = ready
      return Object.freeze({
        key, ready,
        applied(success) {
          if (!ready()) return false
          pending = undefined
          if (success !== true) return false
          anchor = focused = key
          return true
        }
      })
    }

    function press(key) {
      if (!current() || pending || held || focused === undefined || key !== focused) return
      function release() {
        if (!current() || held !== release) return false
        held = undefined
        return confirm(key)
      }
      held = release
      return release
    }

    const binding = Object.freeze({ locate, leave, press })
    active = binding
    return binding
  }
}
