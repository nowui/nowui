import type { Authentication } from "./authentication.js"

// 只在受信宿主内核实范围。一次绑定只关联宿主已独立核实的一个原尝试。
export interface PasswordScope {
  applicationId: string
  environment: string
  domain: string
  buildId: string
  operationId: string
}
type Ticket = Readonly<PasswordScope & { intent: "loginWithPassword" }>

const stages = {
  admission: ["accepted", "denied"],
  decision: ["pending", "committed", "rejected"],
  delivery: ["received", "stale"],
  inspection: ["notChecked", "denied", "checked"],
  adoption: ["granted", "denied"],
  takeover: ["confirmed", "failed", "stale"],
  renewal: ["renewed", "denied", "stale"],
  logout: ["revoked", "denied"],
} as const

type Stages = { -readonly [K in keyof typeof stages]: typeof stages[K][number] | "unknown" }
type Observation = Readonly<Partial<Stages> & { ticket: Ticket }>

/** 宿主须先独立核准票据内的完整范围与原尝试，不能直接转交调用者自报的状态。 */
export type BindPasswordAttempt = (ticket: Ticket) => {
  ticket: Ticket
  signal: AbortSignal
  /** 每次由宿主重核当前资格、原动作和代次，撤销时须立即中止 signal。 */
  current(): boolean
  /** 每次读取须返回本次票据，不接受旧响应或普通命令轨迹。 */
  observe(ticket: Ticket): Observation | undefined
  /** 独立查验原尝试的持久终态。内存裁决、响应和设备状态均不能替代。 */
  confirmDecision?(observation: Observation): Observation | undefined
} | undefined

function snapshot(value: Observation, ticket: Ticket): Stages | undefined {
  if (Reflect.ownKeys(value).some(k => k !== "ticket" && !Object.hasOwn(stages, k)) ||
    Object.getOwnPropertyDescriptor(value, "ticket")?.value !== ticket) return
  const result = {} as Stages
  for (const name of Object.keys(stages) as (keyof Stages)[]) {
    const property = Object.getOwnPropertyDescriptor(value, name)
    const state = property ? property.value : "unknown"
    if (state !== "unknown" && !(stages[name] as readonly string[]).includes(state)) return
    result[name] = state
  }
  if (result.admission === "denied" && result.decision !== "unknown") return
  if ((result.decision === "pending" || result.decision === "rejected" || result.admission === "denied") &&
    (result.adoption === "granted" || result.takeover === "confirmed" || result.renewal === "renewed")) return
  if (result.adoption === "denied" && result.takeover === "confirmed") return
  return result
}

// 同一宿主对象不能改绑另一次读取。弱引用不延长宿主生命周期。
const bound = new WeakSet<object>()

/** 受信宿主保存关联依据，读取端仅见阶段。每次读取的票据与绑定票据分开。 */
export function passwordReader(scope: PasswordScope, applicationId: string, buildId: string,
  auth: Authentication | undefined, bind: BindPasswordAttempt) {
  if (auth?.origin.intent !== "loginWithPassword") return
  const { operationId, domain, environment } = scope
  if (scope.applicationId !== applicationId || scope.buildId !== buildId || operationId !== auth.origin.id ||
    typeof domain !== "string" || !domain.trim() || typeof environment !== "string" || !environment.trim()) return
  const ticket: Ticket = Object.freeze({ applicationId, environment, domain, buildId, operationId, intent: auth.origin.intent })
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
    let terminal: "committed" | "rejected" | undefined
    return (): Stages | undefined => {
      try {
        if (!active()) return
        const request = Object.freeze({ ...ticket })
        const value = host.observe(request)
        if (!active() || !value) return
        const result = snapshot(value, request)
        if (!result) return
        if (result.decision === "committed" || result.decision === "rejected") {
          const proof = Object.freeze({ ticket: request, ...result })
          if (host.confirmDecision?.(proof) !== proof) result.decision = "unknown"
          else if (terminal && terminal !== result.decision) valid = false
          else terminal = result.decision
        } else if (terminal && result.decision === "pending") valid = false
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
