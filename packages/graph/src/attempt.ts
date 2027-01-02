import type { Authentication } from "./authentication.js"

// 只在受信宿主内核实范围。一次绑定只关联宿主已独立核实的一个原尝试。
export interface AttemptScope {
  applicationId: string
  environment: string
  domain: string
  buildId: string
  operationId: string
}
type Choices = Record<string, readonly string[]>
export type States<S extends Choices> = { -readonly [K in keyof S]: S[K][number] | "unknown" }
type Observation<T, S extends Choices> = Readonly<Partial<States<S>> & { ticket: T }>

/** 宿主须先独立核准票据内的完整范围与原尝试，不能直接转交调用者自报的状态。 */
export type BindAttempt<Ticket, S extends Choices> = (ticket: Ticket) => {
  ticket: Ticket
  signal: AbortSignal
  /** 每次由宿主重核当前资格、原动作和代次，撤销时须立即中止 signal。 */
  current(): boolean
  /** 每次读取须返回本次票据，不接受旧响应或普通命令轨迹。 */
  observe(ticket: Ticket): Observation<Ticket, S> | undefined
  /** 独立查验原尝试的持久终态。内存裁决、响应和设备状态均不能替代。 */
  confirmDecision?(observation: Observation<Ticket, S>): Observation<Ticket, S> | undefined
} | undefined

function snapshot<T, S extends Choices>(value: Observation<T, S>, ticket: T, stages: S): States<S> | undefined {
  if (Reflect.ownKeys(value).some(k => k !== "ticket" && !Object.hasOwn(stages, k)) ||
    Object.getOwnPropertyDescriptor(value, "ticket")?.value !== ticket) return
  const result = {} as States<S>
  for (const name of Object.keys(stages) as (keyof S)[]) {
    const property = Object.getOwnPropertyDescriptor(value, name)
    const state = property ? property.value : "unknown"
    if (state !== "unknown" && !(stages[name] as readonly string[]).includes(state)) return
    result[name] = state
  }
  return result
}

// 同一宿主对象不能改绑另一次读取。弱引用不延长宿主生命周期。
const bound = new WeakSet<object>()

/** 受信宿主保存关联依据，读取端仅见阶段。每次读取的票据与绑定票据分开。 */
export function attemptReader<S extends Choices, T extends AttemptScope>(
  ticket: T, applicationId: string, buildId: string, auth: Authentication, stages: S,
  bind: BindAttempt<T, S>,
  check: (result: States<S>, verified: () => boolean, request: T, active: () => boolean) => boolean) {
  const { operationId, domain, environment } = ticket
  if (ticket.applicationId !== applicationId || ticket.buildId !== buildId || operationId !== auth.origin.id ||
    typeof domain !== "string" || !domain.trim() || typeof environment !== "string" || !environment.trim()) return
  try {
    const host = bind(ticket)
    if (!host || bound.has(host) || host.ticket !== ticket) return
    const { signal } = host
    if (!(signal instanceof AbortSignal)) return
    bound.add(host)
    let valid = true
    const boundHere = () => host.ticket === ticket && host.signal === signal && !signal.aborted
    const active = () => {
      if (!valid || !boundHere() || host.current() !== true || !boundHere()) valid = false
      return valid
    }
    if (!active()) return
    return (): States<S> | undefined => {
      try {
        if (!active()) return
        const request = Object.freeze({ ...ticket })
        const value = host.observe(request)
        if (!active() || !value) return
        const result = snapshot(value, request, stages)
        if (!result) return
        const verified = () => {
          const proof = Object.freeze({ ticket: request, ...result })
          return host.confirmDecision?.(proof) === proof
        }
        if (!check(result, verified, request, active)) return
        if (active()) return result
      } catch {
        valid = false
        return
      }
    }
  } catch {
    return
  }
}
