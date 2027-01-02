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
  let dispatchAllowed = false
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
      // 申请与待发记录同事务。资格可能过期，但同一笔回滚的申请不可能曾获准派发。
      dispatchAllowed ||= dispatch === "allowed"
      if (terminal === "rolledBack" && dispatchAllowed) throw new Error("已回滚的申请与派发依据冲突")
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

export type SmsDeliveryScope = AttemptScope & { purpose: "dispatch" | "receipt" | "inspect" }
type DeliveryTicket = Readonly<SmsDeliveryScope & { intent: "sendLoginCode" }>
const deliveryStages = {
  handoff: ["withheld", "awaitingReceipt"],
  event: ["recorded", "duplicate", "conflict"],
  reported: ["accepted", "delivered", "failed"],
  status: ["notAttempted", "unconfirmed", "accepted", "delivered", "failed"],
} as const

/**
 * 宿主核原申请、环境、用途、渠道绑定及模板，分别核发送、固定回执和历史查阅权及有效期。
 * 每次绑定只查同一原投递。回执另核来源、原尝试和事件，reported 为该事件报告，
 * status 为核对后的持久状态。原文、摘要和所有定位材料留在宿主。
 */
export type BindSmsDelivery = BindAttempt<DeliveryTicket, typeof deliveryStages>

export function deliveryReader(scope: SmsDeliveryScope, applicationId: string, buildId: string,
  auth: Authentication | undefined, bind: BindSmsDelivery) {
  const { purpose, operationId, domain, environment } = scope
  if (auth?.origin.intent !== "sendLoginCode" ||
    purpose !== "dispatch" && purpose !== "receipt" && purpose !== "inspect") return
  const ticket: DeliveryTicket = Object.freeze({ applicationId: scope.applicationId, buildId: scope.buildId,
    operationId, environment, domain, intent: "sendLoginCode", purpose })
  let previous: typeof deliveryStages.status[number] | undefined
  return attemptReader(ticket, applicationId, buildId, auth, deliveryStages, bind, (result, verified) => {
    const { handoff, event, reported, status } = result
    if (purpose !== "dispatch" && handoff !== "unknown") return false
    if (purpose !== "receipt" && (event !== "unknown" || reported !== "unknown")) return false
    if (purpose === "dispatch" && status !== "unknown") return false
    if (purpose === "receipt") {
      if (status === "notAttempted" || status === "unconfirmed") return false
      if (event === "conflict" && (reported !== "unknown" || status !== "unknown")) return false
      // 迟到的接受回执可与既有终态共存。两种终态不能互换。
      if ((reported === "delivered" || reported === "failed") && status !== "unknown" && status !== reported) return false
    }
    if (!verified()) {
      result.handoff = "unknown"
      result.event = "unknown"
      result.reported = "unknown"
      result.status = "unknown"
    } else if (status !== "unknown") {
      if (previous && previous !== status && (previous === "delivered" || previous === "failed" ||
        status === "notAttempted" || previous === "accepted" && status === "unconfirmed")) {
        throw new Error("同一投递的状态回退或终态冲突")
      }
      previous = status
    }
    return true
  })
}
