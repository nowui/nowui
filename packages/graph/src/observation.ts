export type Observation<T> = Readonly<{ ticket: T; trace: string }>
export interface Observer<T> {
  ticket: T
  signal: AbortSignal
  current(): boolean
  observe(ticket: T): Observation<T> | undefined
}

const bound = new WeakSet<object>()

/** 票据只绑定一次宿主，每次取证使用独立对象。撤销或换代后旧读取永久停止。 */
export function observeBound<T extends object, H extends Observer<T>, R>(ticket: T,
  bind: (ticket: T) => H | undefined, inspect: (copy: Observation<T>, host: H) => R) {
  try {
    const host = bind(ticket)
    if (!host || bound.has(host) || host.ticket !== ticket) return
    bound.add(host)
    const { signal } = host
    if (!(signal instanceof AbortSignal)) return
    let valid = true
    const sameBinding = () => host.ticket === ticket && host.signal === signal && !signal.aborted
    const current = () => {
      if (!valid || !sameBinding() || host.current() !== true || !sameBinding()) valid = false
      return valid
    }
    if (!current()) return
    return () => {
      try {
        if (!current()) return
        const request: T = Object.freeze({ ...ticket })
        const observation = host.observe(request)
        if (!observation || observation.ticket !== request || !current()) return
        const copy = Object.freeze({ ticket: request, trace: observation.trace })
        const result = inspect(copy, host)
        if (current()) return result
      } catch {
        valid = false
      }
    }
  } catch {
    return
  }
}
