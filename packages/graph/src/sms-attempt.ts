import { attemptReader, type AttemptScope, type BindAttempt } from "./attempt.js"
import type { Authentication } from "./authentication.js"

export type SmsScope = AttemptScope & { purpose: "issue" | "confirm" | "inspect" }
type Ticket = Readonly<SmsScope & { intent: "sendLoginCode" | "loginWithSms" }>

const stages = {
  issue: ["committed", "rolledBack", "denied"],
  dispatch: ["allowed", "denied"],
  admission: ["accepted", "denied"],
  finalization: ["denied", "rolledBack"],
  decision: ["pending", "committed", "rejected"],
  inspection: ["checked", "absent", "denied", "notChecked"],
} as const

/** 申请与待发同事务，成功消费与内部会话同事务。独立核对只查原尝试，不触发提交或接管。 */
export type BindSmsAttempt = BindAttempt<Ticket, typeof stages>

export function smsReader(scope: SmsScope, applicationId: string, buildId: string,
  auth: Authentication | undefined, bind: BindSmsAttempt) {
  const { purpose, operationId, environment, domain } = scope
  if (purpose !== "issue" && purpose !== "confirm" && purpose !== "inspect") return
  const intent = purpose === "issue" ? "sendLoginCode" : "loginWithSms"
  if (auth?.origin.intent !== intent) return
  const ticket: Ticket = Object.freeze({ applicationId: scope.applicationId, buildId: scope.buildId,
    operationId, environment, domain, intent, purpose })
  let terminal: "committed" | "rejected" | "rolledBack" | undefined
  return attemptReader(ticket, applicationId, buildId, auth, stages, bind, (result, verified) => {
    const { issue, dispatch, admission, finalization, decision, inspection } = result
    if (purpose === "issue") {
      if (admission !== "unknown" || finalization !== "unknown" || decision !== "unknown" || inspection !== "unknown" ||
        (issue === "denied" || issue === "rolledBack") && dispatch !== "unknown") return false
      // 派发前资格不证明提供方接受或送达。
      if (issue === "committed" || issue === "rolledBack") {
        if (!verified()) result.issue = "unknown"
        else if (terminal && terminal !== issue) throw new Error("短信申请事务终态冲突")
        else terminal = issue
      }
      return true
    }
    if (issue !== "unknown" || dispatch !== "unknown") return false
    if (purpose === "inspect") {
      if (admission !== "unknown" || finalization !== "unknown" ||
        inspection !== "checked" && decision !== "unknown") return false
    } else {
      if (inspection !== "unknown" || admission === "denied" && (finalization !== "unknown" || decision !== "unknown") ||
        finalization !== "unknown" && (decision === "committed" || decision === "rejected")) return false
    }
    // 受理后的拒绝或回滚可能留下待裁决尝试。仅独立核实的持久记录能证明已计错或已提交。
    if (decision !== "unknown" || finalization === "rolledBack") {
      if (!verified()) {
        result.decision = "unknown"
        if (finalization === "rolledBack") result.finalization = "unknown"
      } else if (terminal && terminal !== decision) throw new Error("短信尝试终态冲突")
      else if (decision === "committed" || decision === "rejected") terminal = decision
    }
    return true
  })
}
