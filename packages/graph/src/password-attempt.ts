import { attemptReader, type AttemptScope, type BindAttempt } from "./attempt.js"
import type { Authentication } from "./authentication.js"

export type PasswordScope = AttemptScope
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

export type BindPasswordAttempt = BindAttempt<Ticket, typeof stages>

export function passwordReader(scope: PasswordScope, applicationId: string, buildId: string,
  auth: Authentication | undefined, bind: BindPasswordAttempt) {
  if (auth?.origin.intent !== "loginWithPassword") return
  const { operationId, domain, environment } = scope
  const ticket: Ticket = Object.freeze({ applicationId: scope.applicationId, environment, domain,
    buildId: scope.buildId, operationId, intent: auth.origin.intent })
  let terminal: "committed" | "rejected" | undefined
  let sessionObserved = false
  return attemptReader(ticket, applicationId, buildId, auth, stages, bind, (result, verified) => {
    if (result.admission === "denied" && result.decision !== "unknown") return false
    const session = result.adoption === "granted" || result.takeover === "confirmed" ||
      result.renewal === "renewed" || result.logout === "revoked"
    if (session && (result.decision === "pending" || result.decision === "rejected" ||
      result.admission === "denied")) return false
    if (result.adoption === "denied" && result.takeover === "confirmed") return false
    if (result.decision === "committed" || result.decision === "rejected") {
      if (!verified()) result.decision = "unknown"
      else if (terminal && terminal !== result.decision) throw new Error("认证尝试终态冲突")
      else terminal = result.decision
    } else if (terminal && result.decision === "pending") throw new Error("已终结的尝试不能重新受理")
    // 同一原尝试的两份证据可能分开到达。只用于查冲突，不补本次缺失的阶段。
    sessionObserved ||= session
    if (terminal === "rejected" && sessionObserved) throw new Error("已拒绝的尝试与会话证据冲突")
    return true
  })
}
