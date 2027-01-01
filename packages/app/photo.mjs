import { taskSlot } from "../ui/tasks.mjs"

// 同一引用只移交一次。旧票和其他窗口的回调也不能代原持有者归还。
const transferred = new WeakSet()

// 原件和释放线程留在宿主。结束出借后仍须逐份归还，取消等待不能代替归还。
function readers(reference, signal, authorized, release) {
  let closed = false, count = 0
  function current() {
    return !closed && authorized(reference)
  }
  function close() {
    if (closed) return
    closed = true
    signal.removeEventListener("abort", close)
    if (!count) release(reference)
  }
  signal.addEventListener("abort", close, { once: true })

  function borrow() {
    if (!current()) return
    let held = reference
    count++
    return Object.freeze({
      // 核权可能同步归还本次借用，返回时只取仍持有的引用。
      current: () => held && current() ? held : undefined,
      release() {
        if (!held) return false
        held = undefined
        if (--count === 0 && closed) release(reference)
        return true
      }
    })
  }
  return { current, borrow, close }
}

// 宿主登记后才申请设备权限。展示、回前台和取消请求的回执均不结算选择。
// 每次交接独占一个冻结的空标识，宿主另核其来源、资源变体与解码预算。
async function request(ticket, host, adopt) {
  const { signal, installation } = ticket
  // 迟到引用也交还原分配方，由宿主转回资源所属线程释放。
  const release = host.release.bind(host)
  let valid = true, settled = false
  const attached = () => host.installation === installation && !signal.aborted
  function authorized(reference) {
    if (!valid) return false
    try {
      // 只撤销资格，外层回调成功也不能覆盖嵌套检查的失效。
      if (!attached() || host.current(ticket, reference) !== true || !attached()) valid = false
    } catch {
      valid = false
    }
    return valid
  }
  if (!authorized()) return false
  const terminal = Promise.withResolvers()
  let pending
  function drop() {
    const held = pending
    pending = undefined
    if (held) release(held)
  }
  function finish(reply, outcome, reference) {
    const fresh = reference !== null && typeof reference === "object" && !transferred.has(reference)
    if (fresh) transferred.add(reference)
    if (reply !== ticket || settled || !["selected", "cancelled", "denied", "failed"].includes(outcome)) {
      if (fresh) release(reference)
      return false
    }
    // 原票终态仍可排空本次等待，重复引用没有新的使用权。
    settled = true
    const selected = outcome === "selected" && fresh && Object.isFrozen(reference) &&
      Object.getPrototypeOf(reference) === Object.prototype && !Reflect.ownKeys(reference).length &&
      authorized(reference)
    if (selected) pending = reference
    else if (fresh) release(reference)
    terminal.resolve()
    return true
  }

  // 终态可同步先到。未确认为 true 时不能交付，也不能把受理当成已选中。
  let accepted
  signal.addEventListener("abort", drop, { once: true })
  try {
    const result = host.selectPhoto(ticket, finish)
    accepted = (typeof result === "boolean" ? result : await result) === true
  } catch {
    accepted = false
  }
  // 受理后即使调用者取消，也等原票终态才排空。拒绝没有票，不等回调。
  if (accepted) await terminal.promise
  settled = true
  signal.removeEventListener("abort", drop)
  const reference = pending
  if (!reference) return false
  if (!accepted || !authorized(reference)) {
    drop()
    return false
  }
  pending = undefined
  adopt(readers(reference, signal, authorized, release))
  return true
}

// 每个实际来源独立绑定。旧调用未归还前不重开系统选择器。
export function photoPicker(installation, scope, host) {
  if (!installation || !Object.isFrozen(installation) || installation.method !== "selectPhoto" ||
      installation.target !== "app" || !Number.isSafeInteger(installation.version) || installation.version < 1 ||
      !(scope?.record instanceof AbortSignal) || !(host?.signal instanceof AbortSignal) ||
      typeof host.selectPhoto !== "function" || typeof host.current !== "function" ||
      typeof host.release !== "function") return
  const start = taskSlot(AbortSignal.any([scope.record, host.signal]))
  let busy = false
  return function selectPhoto(input, consume) {
    if (!input || typeof consume !== "function" ||
        Object.getOwnPropertyDescriptor(input, "source")?.value !== "library" ||
        Reflect.ownKeys(input).length !== 1 || busy) return
    busy = true
    const task = start(async ({ wait, publish }) => {
      let photo
      try {
        // 在等待恢复前接管引用，保证就绪与撤权相遇时仍有释放方。
        const selected = await wait(signal => request(
          Object.freeze({ scope, installation, signal, source: "library" }), host, value => { photo = value }
        ))
        if (selected && photo.current()) await consume(photo.borrow, {
          wait: invoke => wait(signal => {
            if (!photo.current()) throw new Error("选图资格已失效")
            return invoke(signal)
          }),
          publish: effect => photo.current() && publish(effect)
        })
      } finally {
        photo?.close()
      }
    })
    task?.drained.then(() => { busy = false })
    return task
  }
}
