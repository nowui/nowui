import { attemptReader, type AttemptScope, type BindAttempt } from "./attempt.js"
import type { Authentication } from "./authentication.js"

export type LoginSessionScope = AttemptScope & { purpose: "adopt" | "validate" | "renew" | "logout" }
type Ticket = Readonly<LoginSessionScope & { intent: "loginWithPassword" | "loginWithSms" }>

const stages = {
  original: ["committed", "rejected", "pending"],
  transaction: ["committed", "rolledBack", "read"],
  refusal: ["denied"],
  delivery: ["returned", "withheld"],
  device: ["applied", "stale"],
} as const

type Bind = BindAttempt<Ticket, typeof stages>
type Host = NonNullable<ReturnType<Bind>> & {
  /** 独立核对本次实际返回在设备上的处理结果，确认时原样返回本次票据。 */
  confirmDevice?(ticket: Ticket, state: "applied" | "stale"): Ticket | undefined
}

/** 一次绑定只核同一原登录下的一次会话操作。confirmDecision 同时核原裁决与本次服务事务。 */
export type BindLoginSession = (ticket: Ticket) => Host | undefined

export function loginSessionReader(scope: LoginSessionScope, applicationId: string, buildId: string,
  auth: Authentication | undefined, bind: BindLoginSession) {
  const { purpose, operationId, domain, environment } = scope
  if (purpose !== "adopt" && purpose !== "validate" && purpose !== "renew" && purpose !== "logout") return
  const intent = auth?.origin.intent
  if (!auth || intent !== "loginWithPassword" && intent !== "loginWithSms") return
  const ticket: Ticket = Object.freeze({ applicationId: scope.applicationId, buildId: scope.buildId,
    operationId, domain, environment, intent, purpose })
  let host: Host | undefined
  // 保存已独立核实的结论仅用于发现冲突。后一次缺证时不能沿用之前的结果。
  const known = new Map<string, string>()
  return attemptReader(ticket, applicationId, buildId, auth, stages, t => {
    host = bind(t)
    return host
  }, (result, verified, request, active) => {
    const { original, transaction, delivery, device, refusal } = result
    const success = transaction === "committed" || transaction === "read"
    if (success && original !== "committed") return false
    if (transaction === "read" && purpose !== "validate" || transaction === "committed" && purpose === "validate") return false
    if (purpose === "logout" && (delivery !== "unknown" || device !== "unknown" || success && refusal === "denied")) return false
    if (delivery !== "unknown" && !success || delivery === "returned" && refusal === "denied") return false
    if (device !== "unknown" && (purpose === "validate" || delivery !== "returned")) return false

    // 提交后仍可能拒交。拒绝、断线或原登录成功都不能单独证明本次事务的结果。
    if ((original !== "unknown" || transaction !== "unknown") && !verified()) {
      result.original = result.transaction = result.device = result.delivery = "unknown"
    }
    if (result.device !== "unknown") {
      // 服务事务的核对期间可能已经退出。失权后不能再向宿主取设备证明。
      if (!active()) return false
      if (host?.confirmDevice?.(request, result.device) !== request) result.device = "unknown"
    }
    for (const [stage, value] of Object.entries(result)) {
      if (value === "unknown") continue
      const prior = known.get(stage)
      if (prior && prior !== value) throw new Error("同一会话操作的观察冲突")
      if (value !== "pending") known.set(stage, value)
    }
    if (known.has("refusal") && (known.get("delivery") === "returned" ||
      purpose === "logout" && known.get("transaction") === "committed")) throw new Error("会话操作结论冲突")
    return true
  })
}
