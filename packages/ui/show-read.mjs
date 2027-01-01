import { taskSlot } from "./tasks.mjs"

// 每个页面实例持有一次。仅由已提交的 onShow 调用，展示期由 pageWindow 管理。
// query 是同一实装中独立获准的原查询引用，不用名称查找。宿主投影只交字符串或 null。
export function showRead(window, instance, query, host) {
  if (!query || query !== host.query || query.kind !== "query" || !Object.isFrozen(query) ||
      [host.capture, host.confirm, host.mask].some(fn => typeof fn !== "function")) {
    throw new TypeError("缺少已核准的展示查询")
  }
  let frame

  function visible() {
    const view = frame
    if (view && !view.current()) view.clear()
    return frame?.kind
  }

  function onShow(apply) {
    const page = window.current()
    if (!page?.record || page.instance !== instance || page.record.aborted) return
    const scope = host.capture(window, page)
    if (scope?.query !== query || scope.page !== page || scope.window !== window ||
        !(scope.signal instanceof AbortSignal) || !Object.isFrozen(scope) ||
        typeof scope.read !== "function" || typeof scope.current !== "function") throw new Error("展示读取作用域无效")
    const signal = AbortSignal.any([page.record, scope.signal])
    function current() {
      try {
        return !signal.aborted && scope.current() === true && window.current() === page && !signal.aborted
      } catch {
        return false
      }
    }
    const start = taskSlot(signal)
    return start(async ({ wait, publish }) => {
      // 先核捕获的原作用域。read 经原查询授权取票，之后 current 须核回同一张票。
      if (!current()) return
      const value = await wait(scope.read)
      if (!current()) return
      if (value !== null && typeof value !== "string") throw new TypeError("展示值不符合合同")
      const token = Object.freeze({})
      const proof = await wait(stop => host.confirm(token, value === null, stop))
      if (proof !== token || !current()) return
      publish(() => {
        // apply 可能只写了一部分就同步离开。先登记遮蔽，成功前不开放读取。
        const view = { current, clear }
        function clear() {
          if (frame !== view) return
          frame = undefined
          signal.removeEventListener("abort", clear)
          host.mask(token)
        }
        frame = view
        signal.addEventListener("abort", clear, { once: true })
        try {
          if (apply(value ?? "", token, current, clear) === true && current() && frame === view) {
            view.kind = value === null ? "empty" : "value"
          }
        } finally {
          if (!view.kind) clear()
        }
      })
    })?.done
  }

  return Object.freeze({ onShow, visible })
}
