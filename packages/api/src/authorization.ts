import type { candidate } from "./candidate.js"

export type Context = Readonly<ReturnType<typeof candidate>["context"]>
export type Ticket<C = Context> = Readonly<{ context: C, operationId: string }>
export type Authorize<C = Context> = (ticket: Ticket<C>) => {
  ticket: Ticket<C>, signal: AbortSignal, current: () => boolean
}

// 每次调用创建独立票据。身份和代次由宿主核准，旧票据不能借用重授后的资格。
export function authorizeCall<C>(context: C, operationId: string, authorize: Authorize<C>) {
  const ticket = Object.freeze({ context, operationId })
  try {
    const grant = authorize(ticket)
    if (grant.ticket !== ticket) return
    const { signal, current } = grant
    if (!(signal instanceof AbortSignal) || typeof current !== "function") return
    let valid = true
    function active() {
      try {
        valid = valid && !signal.aborted && current() === true && !signal.aborted
      } catch {
        valid = false
      }
      return valid
    }
    if (active()) return { ticket, signal, active }
  } catch {
    // 宿主的内部错误不能交给调用者。
    return
  }
}

// 即使传输尚未返回，撤权也要结束本次等待。丢弃迟到的响应和宿主错误。
export function waitForHost<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject()
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
    Promise.resolve(pending).then(
      value => { signal.removeEventListener("abort", stop); resolve(value) },
      () => { signal.removeEventListener("abort", stop); reject() }
    )
  })
}
