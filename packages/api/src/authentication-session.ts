import { waitForHost } from "./authorization.js"

// 不透明引用由宿主按安装、设备和会话代次持有。同一代次须返回同一冻结对象。
// 旧代次失效时中止其信号，业务侧拿不到引用或持有证明。
type Session = Readonly<{ signal: AbortSignal }>
export type SessionHost = Readonly<{
  currentSession: () => Session | undefined
  session: (original: Session) => Promise<boolean>
  // 由宿主以原证明核对来源、当前绑定和有效期，原子消费并安装唯一后继。
  renew: (original: Session) => Promise<Session>
  // 按独立权威依据复核原代次、同一登录族、后继与实际接管的对应关系。
  successor: (original: Session, next: Session) => boolean
  // 同步停止本装配的在途接管。无原引用时只停本地，不能退出后来登录的会话。
  // 只有确认原登录及其后继已撤销才返回 true。
  logout: (original: Session | undefined) => Promise<boolean>
}>

export function sessions(host: SessionHost, live: () => boolean, signal: AbortSignal, stop: () => void) {
  function current() {
    try {
      if (!live()) return
      const ref = host.currentSession()
      if (ref && Object.isFrozen(ref) && ref.signal instanceof AbortSignal && !ref.signal.aborted && live()) return ref
    } catch {
      return
    }
  }

  async function verify(original: Session) {
    try {
      if (current() !== original) return false
      const valid = AbortSignal.any([signal, original.signal])
      return await waitForHost(host.session(original), valid) === true && current() === original
    } catch {
      return false
    }
  }

  function session() {
    const original = current()
    return original ? verify(original) : Promise.resolve(false)
  }

  type Renewal = "renewed" | "unknown" | "denied"
  // 先占位再进入宿主。失联后保留本代尝试，不能自动重用原证明。
  const attempts = new WeakMap<Session, Promise<Renewal>>()
  async function rotate(original: Session): Promise<Renewal> {
    if (current() !== original) return "denied"
    try {
      // 正常换代也会中止原会话信号，此处只等待安装与退出信号。
      const next = await waitForHost(host.renew(original), signal)
      if (!next || next === original || !original.signal.aborted || current() !== next ||
          host.successor(original, next) !== true) return "unknown"
      if (!(await verify(next)) || current() !== next || host.successor(original, next) !== true ||
          current() !== next) return "unknown"
      return "renewed"
    } catch {
      return "unknown"
    }
  }

  function renew(): Promise<Renewal> {
    const original = current()
    if (!original) return Promise.resolve("denied")
    let pending = attempts.get(original)
    if (!pending) {
      pending = Promise.resolve().then(() => rotate(original))
      attempts.set(original, pending)
    }
    return pending
  }

  type Exit = "confirmed" | "unknown"
  async function end(original: Session | undefined): Promise<Exit> {
    try {
      const confirmed = await host.logout(original)
      if (original && confirmed === true) return "confirmed"
    } catch {
      // 只停止了本地调用，不能据此确认服务端已经退出。
    }
    return "unknown"
  }

  let exit: Promise<Exit> | undefined
  function logout(): Promise<Exit> {
    if (exit) return exit
    const done = Promise.withResolvers<Exit>()
    exit = done.promise
    const original = current()
    const allowed = live()
    stop()
    done.resolve(allowed ? end(original) : "unknown")
    return exit
  }
  // 受信宿主与本装配共用同一信号。退出时即使不能调用远端，也会同步停止本地展示。
  return { session, renew, logout, lifetime: signal }
}
