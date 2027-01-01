import { taskSlot } from "./tasks.mjs"

// 每份冻结的编辑器绑定只接入一次，重复挂载不能另取一份提交权。
const bindings = new WeakSet()

// 同一表单目的的点击与回车共用此入口。宿主独占原编辑器，换方式、申请或资格时
// 同步中止本代。这里只接收状态和修订，不进普通草稿、校验快照或恢复流程。
export function protectedInput(window, page, host) {
  if (!(page?.record instanceof AbortSignal) || !(host?.signal instanceof AbortSignal) || !Object.isFrozen(host) ||
      [host.current, host.confirm, host.transfer, host.consumed, host.release].some(fn => typeof fn !== "function")) {
    throw new TypeError("缺少受保护输入宿主")
  }
  if (bindings.has(host)) throw new TypeError("受保护输入已绑定")
  bindings.add(host)
  const lifetime = new AbortController()
  const signal = AbortSignal.any([page.record, host.signal, lifetime.signal])
  let revision = 0, point, pending, spent = false, released

  function release() {
    if (released !== undefined) return
    released = false
    signal.removeEventListener("abort", release)
    point = undefined
    try {
      released = host.release() === true
    } catch {
      // 原生释放失败由宿主隔离并处理，不再开放此入口。
    }
  }

  function current() {
    if (signal.aborted) return false
    try {
      if (window.current() === page && host.current(window, page) === true && !signal.aborted) return true
    } catch {
      // 无法核准原绑定时永久停用。
    }
    lifetime.abort()
    return false
  }
  if (current()) signal.addEventListener("abort", release, { once: true })
  else release()

  function edit(next, state) {
    if (spent || signal.aborted) return
    const ordered = Number.isSafeInteger(next) && next > 0
    const known = ["confirmed", "empty", "composing"].includes(state)
    if (ordered && known && (next < revision || next === revision && point?.state === state)) return
    if (!ordered || next <= revision) {
      // 无法排序或同号冲突时保留最后的修订下限，不能用同号回声恢复确认。
      point = undefined
      pending?.abort()
      return
    }
    if (next !== revision + 1 || !known) state = "unknown"
    revision = next
    const snapshot = Object.freeze({ revision, state })
    point = snapshot
    pending?.abort()
    return snapshot
  }

  async function take(original) {
    if (spent) return "spent"
    if (signal.aborted || !original || original !== point) return "stale"
    if (pending) return "busy"
    if (original.state !== "confirmed") return original.state === "unknown" ? "uncertain" : original.state

    // 在任何宿主回调之前占用。新编辑只取消确认，不撤回已经转交的动作。
    pending = new AbortController()
    const start = taskSlot(AbortSignal.any([signal, pending.signal]))
    let result = "unconfirmed"
    const task = start(async ({ wait }) => {
      if (!current() || point !== original) return
      const confirmed = await wait(stop => host.confirm(original, stop))
      if (confirmed !== true || !current() || point !== original) return
      spent = true
      result = "unknown"
      // 宿主同步复核并原子取用，随即释放编辑器。异步回音不替代原消费证明，
      // 也不能证明服务提交或设备接管。失联后只允许独立核对原尝试。
      await wait(() => {
        try {
          return host.transfer(original)
        } finally {
          release()
        }
      })
      if (released && current() && host.consumed(original) === true && current()) result = "transferred"
    })
    try {
      await task.done
    } catch {
      // 不向调用方传递宿主错误或输入内容。
    } finally {
      pending = undefined
    }
    if (spent) return result
    if (signal.aborted) return "stale"
    return point === original ? result : "changed"
  }

  return Object.freeze({ edit, take, close: () => lifetime.abort() })
}
