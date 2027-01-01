import { count, list, only, record, text } from "./evidence.js"
import type { model, operation } from "./operation.js"
import { protection } from "./protection.js"
import { original } from "./receipt-candidate.js"
import { execution, measured } from "./trace.js"

export interface PageScope {
  applicationId: string
  environment: string
  domain: string
  buildId: string
  operationId: string
  targetDigest: string
}
type Ticket = Readonly<PageScope & {
  moduleId: string
  modelId: string
  read: readonly string[]
  filter: readonly string[]
  order: readonly string[]
}>
type Observation = Readonly<{ ticket: Ticket; trace: string }>
type Presence = "omitted" | "null" | "present"
type Evidence = {
  observation: Observation
  report?: string
  /** 仅限宿主按本次原请求核实的存在性，顺序同 filter。 */
  inputs?: readonly Presence[]
  /** 每条路径须独立覆盖全部本次用途。只保留完整路径数及合并去重后的行范围大小。 */
  authorization?: "denied" | { pathCount: number; allowedKeyCount: number }
  revokedWhileWaiting?: true
  delivery?: "delivered" | "withheld"
  /** 只取同次交付原件中的总数。 */
  total?: string
}

/** 受信宿主须按独立批准核对整个票据并绑定一次调用。每次重新核准观察资格，撤销即中止。 */
export type BindPageObservation = (ticket: Ticket) => {
  ticket: Ticket
  signal: AbortSignal
  current(): boolean
  observe(ticket: Ticket): Observation | undefined
  /** 只接受与原轨迹同次的独立证据。离线预判、相同计数或事后快照均不足以证明当时范围。 */
  confirm?(observation: Observation): Evidence | undefined
} | undefined

type Page = ReturnType<typeof operation>
type Model = ReturnType<typeof model>
const bound = new WeakSet<object>()

function inspect(page: Page, models: readonly Model[], authIds: readonly string[], observation: Observation, proof?: Evidence) {
  const { ticket, trace } = observation
  const raw = original(trace)
  const event = execution(page, ticket.buildId, raw)
  if (event.kind !== "execution" || !page.paging) return
  const { outcome, sqlCount, driverCallCount, resultCount, verificationStatus, verificationId, verificationAllowed } = event
  if (outcome !== "read" && outcome !== "rejected" && outcome !== "failed") return
  if (event.inputCount !== 1 && !(event.inputCount === 0 && outcome === "rejected" && !sqlCount)) return
  if (driverCallCount !== null && driverCallCount !== sqlCount || event.groupCount !== null || event.protectionCheckCount ||
    outcome === "read" && sqlCount !== 1 || outcome !== "read" && resultCount !== null ||
    resultCount !== null && resultCount > page.paging.maxPageSize) return
  let admission = verificationStatus === "notReached" || verificationStatus === "unavailable" ? verificationStatus : "unknown"
  if (proof) {
    only(record(proof), ["observation", "report", "inputs", "authorization", "revokedWhileWaiting", "delivery", "total"])
    if (proof.observation !== observation) return
    if (proof.report !== undefined) {
      if (!verificationId || verificationStatus !== "checked") return
      const report = original(proof.report)
      const blocked = list(report.blockedOperations).map(text)
      if (new Set(blocked).size !== blocked.length || authIds.some(id => !blocked.includes(id)) ||
        blocked.some(id => id !== ticket.operationId && !authIds.includes(id))) return
      const result = protection(ticket.buildId, ticket.targetDigest, verificationId, report, models,
        { operationId: ticket.operationId, sqlCount, verificationAllowed })
      if (!("admission" in result)) return
      admission = result.admission
    }
  }
  const statement = sqlCount ? record(list(raw.statements)[0]) : undefined
  if (raw.connection !== undefined) only(record(raw.connection), ["waitMicros", "heldMicros", "disposition"])
  if (statement) only(statement, ["kind", "columns", "conditionIndexes", "inputIndexes", "matchedIndexes",
    "parameterCount", "bindingElementCount", "rowCount"])
  const rows = measured(statement?.rowCount)
  if (rows !== null && (rows < 1 || rows > page.paging.maxPageSize ||
    resultCount !== null && rows !== Math.max(1, resultCount))) return
  const indexes = statement?.conditionIndexes === undefined ? undefined : list(statement.conditionIndexes).map(count)
  if (indexes?.some((n, i) => n >= ticket.filter.length || i > 0 && n <= indexes[i - 1]!)) return
  const inputs = proof?.inputs
  if (inputs !== undefined && (!Array.isArray(inputs) || inputs.length !== ticket.filter.length)) return
  const filters: { index: number; input: Presence | "unknown"; use: "applied" | "skipped" | "notExecuted" | "unknown" }[] = []
  for (const use of page.uses) {
    if (use.role !== "filter") continue
    const index = filters.length
    const input = inputs ? inputs[index] : "unknown"
    if (inputs && !(input === "present" || input === "null" && use.input?.whenNull === "isNull" ||
      input === "omitted" && use.input?.optional)) return
    const used = indexes?.includes(index)
    if (used === false && !use.input?.optional || inputs && used !== undefined && used !== (input !== "omitted")) return
    filters.push({ index, input,
      use: !sqlCount ? "notExecuted" : used === undefined ? "unknown" : used ? "applied" : "skipped" })
  }
  const { authorization, delivery, revokedWhileWaiting, total } = proof ?? {}
  let scope: "unknown" | "denied" | { pathCount: number; allowedKeyCount: number } = "unknown"
  if (authorization === "denied") {
    if (sqlCount || outcome !== "rejected" || verificationStatus === "checked" || revokedWhileWaiting) return
    scope = authorization
  } else if (authorization !== undefined) {
    only(record(authorization), ["pathCount", "allowedKeyCount"])
    const pathCount = count(authorization.pathCount)
    const allowedKeyCount = count(authorization.allowedKeyCount)
    if (!pathCount || allowedKeyCount > 4096 || (resultCount ?? 0) > allowedKeyCount ||
      rows !== null && rows > Math.max(1, allowedKeyCount)) return
    scope = { pathCount, allowedKeyCount }
  }
  if (revokedWhileWaiting !== undefined && (revokedWhileWaiting !== true || outcome === "read" || delivery === "delivered")) return
  if (delivery !== undefined && delivery !== "withheld" && !(delivery === "delivered" && outcome === "read")) return
  if (total !== undefined && (delivery !== "delivered" || typeof total !== "string" || !/^(0|[1-9]\d{0,18})$/.test(total) ||
    BigInt(total) > 9223372036854775807n || BigInt(total) < BigInt(resultCount ?? 0) ||
    typeof scope === "object" && BigInt(total) > BigInt(scope.allowedKeyCount))) return
  return { outcome, sqlCount, rows, resultCount, admission, filters, authorization: scope,
    revokedWhileWaiting: revokedWhileWaiting ?? "unknown", delivery: delivery ?? "unknown", total: total ?? "unknown" } as const
}

export function pageReader(scope: PageScope, applicationId: string, buildId: string, page: Page,
  models: readonly Model[], authIds: readonly string[], bind: BindPageObservation) {
  const { operationId, domain, environment, targetDigest } = scope
  const { model } = page.origin
  if (scope.applicationId !== applicationId || scope.buildId !== buildId || operationId !== page.origin.id ||
    ![domain, environment, targetDigest].every(s => typeof s === "string" && s.trim())) return
  const ids = (role: "read" | "filter" | "order") => Object.freeze(page.uses.filter(u => u.role === role).map(u => u.field.id))
  const ticket = Object.freeze({ applicationId, environment, domain, buildId, operationId, targetDigest,
    moduleId: model.moduleId, modelId: model.id, read: ids("read"), filter: ids("filter"), order: ids("order") })
  if (ticket.read.length > 32 || ticket.filter.length > 62) return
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
        const request = Object.freeze({ ...ticket })
        const observation = host.observe(request)
        if (!observation || observation.ticket !== request || !current()) return
        const copy = Object.freeze({ ticket: request, trace: observation.trace })
        const result = inspect(page, models, authIds, copy, host.confirm?.(copy))
        if (current()) return result
      } catch {
        valid = false
      }
    }
  } catch {
    return
  }
}
