import type { AttemptScope } from "./attempt.js"
import { observeBound, type Observation, type Observer } from "./observation.js"
import type { operation } from "./operation.js"
import { original } from "./receipt-candidate.js"
import { controlledUpdate, execution } from "./trace.js"

export type AuditScope = AttemptScope & { traceId: string; targetDigest: string }
type Ticket = Readonly<AuditScope & { moduleId: string; modelId: string }>
type Sample = Observation<Ticket>

// 引用只用于本次观察内的归属核对。宿主在受信端核实原始身份、事务和每个原项的实际依据。
type Attempt = { observation: Sample }
type Transaction = { attempt: Attempt; outcome: "committed" | "rolledBack" }
type Registration =
  | { transaction: Transaction; state: "registered"; inputIndexes: readonly number[] }
  | { transaction: Transaction; state: "failed" }
type Evidence = {
  observation: Sample
  mandatory?: boolean
  acceptance?: "accepted" | "rejected"
  attempt?: Attempt
  transaction?: Transaction
  registration?: Registration
  exported?: { registration: Registration }
  delivery?: "delivered" | "withheld"
}

/** 每次按当前授权独立取证。普通回执、调用结果和可见的日志都不能代替同事务审计。 */
export type BindAuditObservation = (ticket: Ticket) => Observer<Ticket> & {
  confirm?(observation: Sample): Evidence | undefined
} | undefined

type Update = ReturnType<typeof operation>

function fields(value: object, names: string[]) {
  return Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).every(key =>
    typeof key === "string" && names.includes(key) && "value" in Object.getOwnPropertyDescriptor(value, key)!)
}

function inspect(update: Update, observation: Sample, host: NonNullable<ReturnType<BindAuditObservation>>) {
  const trace = original(observation.trace)
  const { buildId, traceId } = observation.ticket
  if (trace.traceId !== traceId || trace.receiptLookup !== undefined) return
  const event = execution(update, buildId, trace)
  if (event.kind !== "execution" || "receiptLookup" in event) return
  if (event.sqlCount && event.statements[0]?.kind !== "updateLock") return
  const proof = host.confirm?.(observation)
  if (proof !== undefined) {
    if (!fields(proof, ["observation", "mandatory", "acceptance", "attempt", "transaction",
      "registration", "exported", "delivery"])) return
    if (proof.observation !== observation) return
  }
  const { mandatory, acceptance, attempt, transaction, registration, exported, delivery } = proof ?? {}
  if (mandatory !== undefined && typeof mandatory !== "boolean" ||
    acceptance !== undefined && acceptance !== "accepted" && acceptance !== "rejected" ||
    delivery !== undefined && delivery !== "delivered" && delivery !== "withheld") return
  if (acceptance || attempt) {
    if (event.capacity && event.capacity.decision !== "admitted" ||
      event.verificationStatus !== "checked" || !event.verificationAllowed) return
    if (acceptance === "rejected" && (attempt || event.sqlCount || event.outcome !== "rejected")) return
  }
  if (attempt !== undefined) {
    if (!fields(attempt, ["observation"])) return
    if (attempt.observation !== observation || event.outcome === "rejected") return
  }
  if (transaction !== undefined) {
    if (!fields(transaction, ["attempt", "outcome"])) return
    if (!attempt || transaction.attempt !== attempt ||
      transaction.outcome !== "committed" && transaction.outcome !== "rolledBack" ||
      transaction.outcome !== event.outcome) return
  }
  if (registration !== undefined) {
    if (!fields(registration, ["transaction", "state", "inputIndexes"])) return
    if (registration.state === "failed" && "inputIndexes" in registration) return
    if (!mandatory || !transaction || registration.transaction !== transaction ||
      registration.state !== (transaction.outcome === "committed" ? "registered" : "failed")) return
    // 先核锁定，再按实际更新组核原项。回滚、命中或锁定本身均不能证明审计失败。
    const [lock, ...writes] = event.statements
    const size = event.inputCount
    if (!size || lock?.kind !== "updateLock" || lock.rowCount !== size ||
      lock.matchedIndexes.length !== size || event.groupCount !== writes.length) return
    // 失败时没有已登记的下标，不能用预期原项伪造一份完整登记。
    if (registration.state === "registered") {
      const indexes = registration.inputIndexes
      if (!Array.isArray(indexes) || indexes.length !== size || !lock.inputIndexes.every(i => indexes[i] === i)) return
    }
    const remaining = new Set(lock.inputIndexes)
    for (const row of writes) {
      if (row.kind !== "update" || row.rowCount !== row.inputIndexes.length ||
        row.matchedIndexes.length !== row.inputIndexes.length ||
        !row.inputIndexes.every((n, i) => n === row.matchedIndexes[i] && remaining.delete(n))) return
    }
    if (remaining.size) return
  }
  if (exported !== undefined) {
    if (!fields(exported, ["registration"])) return
    if (registration?.state !== "registered" || exported.registration !== registration) return
  }
  return {
    outcome: event.outcome, mandatory: mandatory ?? "unknown", acceptance: acceptance ?? "unknown",
    attempt: attempt ? "started" : "unknown", transaction: transaction?.outcome ?? "unknown",
    registration: registration?.state ?? "unknown", export: exported ? "exported" : "unknown",
    delivery: delivery ?? "unknown",
  } as const
}

export function auditReader(scope: AuditScope, applicationId: string, buildId: string, update: Update,
  bind: BindAuditObservation) {
  const { operationId, traceId, targetDigest, domain, environment } = scope
  if (scope.applicationId !== applicationId || scope.buildId !== buildId || update.origin.id !== operationId ||
    ![domain, environment, targetDigest, traceId].every(s => typeof s === "string" && s.trim()) ||
    update.batch?.recovery !== "receipt" || !controlledUpdate(update)) return
  const model = update.origin.model
  const ticket = Object.freeze({ applicationId, buildId, operationId, traceId, targetDigest, domain, environment,
    moduleId: model.moduleId, modelId: model.id })
  return observeBound(ticket, bind, (copy, host) => inspect(update, copy, host))
}
