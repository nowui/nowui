import { pageWindow } from "../ui/pages.mjs"
import { viewQueue } from "./view.mjs"

// target 必须是所有迟到写入实际共用的物理目标，不能用每次挂载的新包装替代。
const targets = new WeakMap()

// 固定文本页的宿主在就绪时通知 ready，原写可独立核销时通知 retire。
// 时限、撤权及就绪失效由宿主中止 signal。关闭只取消本次等待，不能核销旧票。
export function mountRows(target, rows, budget, signal, host, projection) {
  if (!target || typeof target.setData !== "function" || !(signal instanceof AbortSignal) ||
      signal.aborted || !host || [host.ack, host.drained, host.cover, host.bind, host.report]
        .some(fn => typeof fn !== "function")) return
  const fixed = projection === "text"
  if (fixed && typeof host.ready !== "function") return
  const window = pageWindow(host.report)
  const page = window.mount({})
  const queue = viewQueue(page, window.current, rows, budget, {
    send, bind, fence, waitForPage: fixed ? waitForPage : undefined
  }, projection)
  const sink = targets.get(target) ?? {}
  if (sink.owner || sink.busy || signal.aborted) return
  targets.set(target, sink)
  sink.owner = page
  let confirmed, retired

  const active = () => sink.owner === page && !signal.aborted && !page.aborted

  // 宿主可同步重入。交接返回前不允许另一挂载占用目标。
  function call(effect) {
    const busy = sink.busy
    sink.busy = true
    try {
      return effect()
    } finally {
      sink.busy = busy
    }
  }

  function cover() {
    confirmed = undefined
    try {
      if (host.cover(page) === page) return true
    } catch { /* 未确认时保留占用 */ }
    sink.owner = page
    signal.removeEventListener("abort", close)
    window.stop()
    host.report("cover", new Error("未确认行窗口遮蔽"))
    return false
  }

  function close() {
    if (sink.owner !== page || page.aborted) return
    signal.removeEventListener("abort", close)
    window.stop()
    if (cover()) sink.owner = undefined
  }

  function proof(method, ticket) {
    try {
      return call(() => host[method](ticket)) === ticket
    } catch {
      host.report(method, new Error("未确认行窗口写入状态"))
      return false
    }
  }

  // 只保留当前任务的唤醒点。无论哪个事件先到，都按当前挂载重核就绪。
  function waitForPage(stop) {
    const { promise, resolve } = Promise.withResolvers()
    function finish() {
      if (sink.wake === wake) sink.wake = undefined
      stop.removeEventListener("abort", finish)
      resolve()
    }
    function wake() {
      if (sink.wake === wake && !sink.busy && !sink.pending && active() && proof("ready", page)) finish()
    }
    sink.wake = wake
    stop.addEventListener("abort", finish, { once: true })
    wake()
    return promise
  }

  function send(ticket) {
    if (!active() || sink.pending || ticket.frame.scope !== window.current()) return
    const { promise, resolve } = Promise.withResolvers()
    // 旧票始终交原宿主核实。新挂载可请求排空，不接收旧行或旧票。
    const block = {
      page,
      retire: () => proof("drained", ticket) && finish(false)
    }
    function finish(applied) {
      if (sink.pending !== block) return false
      sink.pending = undefined
      retired = ticket
      resolve(applied && active() && ticket.frame.scope === window.current() ? ticket : undefined)
      if (sink.wake) queueMicrotask(sink.wake)
      return true
    }
    sink.pending = block
    let called = false
    function observe() {
      if (called || sink.pending !== block) return
      called = true
      if (proof("ack", ticket)) finish(true)
    }
    try {
      call(() => target.setData(ticket.patch, observe))
    } catch {
      // 抛错也可能已发出，仍须原票确认或独立证明不会再落地。
      host.report("setData", new Error("行窗口写入未确认"))
    }
    return promise
  }

  function fence(ticket) {
    if (!sink.pending && retired === ticket) return ticket
  }

  function bind(frame) {
    if (!active() || sink.pending || frame.scope !== window.current() || frame.base !== queue.confirmed()) return
    return call(() => {
      try {
        if (host.bind(frame) === frame && active() && frame.scope === window.current()) {
          confirmed = frame
          return frame
        }
      } finally {
        if (!active()) cover()
      }
    })
  }

  signal.addEventListener("abort", close, { once: true })
  if (!call(cover) || !active()) return
  window.show(window.current(), page)
  return Object.freeze({
    close,
    revision: queue.confirmed,
    ready() {
      if (active()) sink.wake?.()
    },
    retire() {
      const block = sink.pending
      return active() && !sink.busy && !!block && block.retire()
    },
    sync() {
      if (active() && !sink.busy && (fixed || !sink.pending || sink.pending.page === page)) {
        return queue.sync(window.current())
      }
    },
    rebind() {
      return active() && !sink.busy && call(() => window.rebind(window.current()) && active() && cover() && active())
    },
    action(...bindings) {
      const frame = confirmed
      return () => active() && !!frame && frame === confirmed && frame.revision === queue.confirmed() &&
        bindings.length > 0 && queue.interactive(frame.scope, bindings)
    }
  })
}
