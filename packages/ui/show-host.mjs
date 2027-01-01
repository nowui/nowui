import { pageWindow } from "./pages.mjs"
import { showRead } from "./show-read.mjs"

// 同一物理节点跨宿主独占。未能同步遮蔽时保留占用，不能把旧内容交给下一次挂载。
const owners = new WeakMap()

// approved 必须按实际安装、原查询与物理目标核准，含独立遮蔽和视图确认能力。
// query 由同次受检原件独立绑定。传输宿主还须在发送前逐字核实实际编码。
// 生成端负责在途写入及合并，回调只通知复核。
export function showHost(buildId, query, host) {
  return function attach(build, owner, paint) {
    if (!owner || typeof owner !== "object" || owners.has(owner) ||
        typeof build !== "string" || !build || build !== buildId || typeof paint !== "function" ||
        !query || query.kind !== "query" || !Object.isFrozen(query) || host?.query !== query ||
        [host.approved, host.capture, host.confirm, host.cover, host.mask, host.adopt, host.report]
          .some(fn => typeof fn !== "function") ||
        host.approved(owner, build, query) !== true || owners.has(owner)) return

    const { operation, body, project } = query
    if (!operation || typeof operation !== "object" || !Object.isFrozen(operation) ||
        typeof body !== "string" || !body || typeof project !== "function") return
    const window = pageWindow(host.report)
    const instance = window.mount({ onShow: () => reader.onShow(apply) })
    const reader = showRead(window, instance, query, {
      query,
      capture(origin, page) {
        const scope = host.capture(owner, origin, page, query)
        if (!scope || !Object.isFrozen(scope) || typeof scope.request !== "function") return
        return Object.freeze({
          ...scope,
          async read(signal) {
            const result = await scope.request(operation, body, signal)
            signal.throwIfAborted()
            if (scope.current() === true && !signal.aborted) return project(result)
          }
        })
      },
      confirm: (token, empty, signal) => host.confirm(owner, token, empty, signal),
      mask
    })
    let frame, blocked = false
    function release() {
      if (instance.aborted && !frame && !blocked && owners.get(owner) === instance) owners.delete(owner)
    }
    function mask(token) {
      if (frame?.token !== token || owners.get(owner) !== instance) return
      const { writing } = frame
      frame = undefined
      blocked = true
      // 卸载时生成端已停止绘制，只有宿主同步确认原目标已撤下才可移交。
      // 即使遮蔽失联也尝试清空，但清空不能代替遮蔽证明。
      const detached = instance.aborted
      let masked = false
      try {
        masked = host.mask(owner, token, detached) === token
      } catch { /* 仍须尝试清空原帧 */ }
      if (writing && !(detached && masked)) {
        try {
          if (paint("") === false) masked = false
        } catch {
          masked = false
        }
      }
      if (!masked) return host.report("mask", new Error("未确认遮蔽"))
      blocked = false
      release()
    }

    function apply(text, token, current, clear) {
      const next = { token, writing: false }
      frame = next
      if (host.cover(owner, token) !== token || !current() || frame !== next) return false
      function status() {
        if (frame !== next) return
        const kind = reader.visible()
        if (frame === next) return kind
      }
      let observed = false
      function confirmed() {
        if (observed) return
        observed = true
        // 同步回调也要等 apply 返回并完成本地提交。失效时仅撤下这一帧。
        queueMicrotask(() => {
          const kind = status()
          if (!kind) return
          try {
            if (host.adopt(owner, token, text, kind) === token && status() === kind) return
          } catch {
            clear()
            return host.report("adopt", new Error("未确认视图"))
          }
          clear()
        })
      }
      next.writing = true
      return paint(text, confirmed, () => !!status()) === true
    }

    owners.set(owner, instance)
    return Object.freeze({
      show: () => !blocked && window.show(window.current(), instance),
      hide: () => window.show(window.current(), undefined),
      dispose() {
        window.stop()
        release()
      }
    })
  }
}
