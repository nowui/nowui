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
  /** 须与独立批准及原根声明同时存在并一致，缺省不填。 */
  access?: "public" | "authenticated"
}
type Ticket = Readonly<PageScope & {
  moduleId: string
  modelId: string
  read: readonly string[]
  filter: readonly string[]
  order: readonly string[]
}>
type Relation = Readonly<{ foreignKeyId: string; parentModelId: string; parentKeyId: string; nullable: boolean }>
type Observation<T extends Ticket> = Readonly<{ ticket: T; trace: string }>
type DirectScope = { pathCount: number; allowedKeyCount: number }
// 由宿主逐条核对完整用途和同一路径的两端范围。只给出路径数及去重后的主行范围大小。
type PairedScope = { pairedPathCount: number; allowedKeyCount: number }
type Presence = "omitted" | "null" | "present"
type Evidence<T extends Ticket, A> = {
  observation: Observation<T>
  report?: string
  /** 仅限宿主按本次原请求核实的存在性，顺序同 filter。 */
  inputs?: readonly Presence[]
  /** 每条路径须独立覆盖全部本次用途。只保留完整路径数及合并去重后的行范围大小。 */
  authorization?: "denied" | A
  revokedWhileWaiting?: true
  pairingChangedWhileWaiting?: T extends Ticket & Relation ? true : never
  delivery?: "delivered" | "withheld"
  /** 只取同次交付原件中的总数。 */
  total?: string
}

/** 受信宿主须按独立批准核对整个票据并绑定一次调用。每次重新核准观察资格，撤销即中止。 */
type Bind<T extends Ticket, A> = (ticket: T) => {
  ticket: T
  signal: AbortSignal
  current(): boolean
  observe(ticket: T): Observation<T> | undefined
  /** 只接受与原轨迹同次的独立证据。离线预判、相同计数或事后快照均不足以证明当时范围。 */
  confirm?(observation: Observation<T>): Evidence<T, A> | undefined
} | undefined

export type BindPageObservation = Bind<Ticket, DirectScope>
export type BindRelatedPageObservation = Bind<Ticket & Relation, PairedScope>

type Page = ReturnType<typeof operation>
type Model = ReturnType<typeof model>
const bound = new WeakSet<object>()

function inspect<T extends Ticket>(page: Page, models: readonly Model[], authIds: readonly string[],
  observation: Observation<T>, proof?: Evidence<T, DirectScope | PairedScope>) {
  const related = Object.hasOwn(observation.ticket, "foreignKeyId")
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
    only(record(proof), ["observation", "report", "inputs", "authorization", "revokedWhileWaiting", "delivery", "total",
      ...(related ? ["pairingChangedWhileWaiting"] : [])])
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
  const { authorization, delivery, revokedWhileWaiting, pairingChangedWhileWaiting, total } = proof ?? {}
  let scope: "unknown" | "denied" | DirectScope | PairedScope = "unknown"
  if (authorization === "denied") {
    if (sqlCount || outcome !== "rejected" || verificationStatus === "checked" || revokedWhileWaiting) return
    scope = authorization
  } else if (authorization !== undefined) {
    const key = related ? "pairedPathCount" : "pathCount"
    const range = record(authorization)
    only(range, [key, "allowedKeyCount"])
    const pathCount = count(range[key])
    const allowedKeyCount = count(authorization.allowedKeyCount)
    if (!pathCount || allowedKeyCount > 4096 || (resultCount ?? 0) > allowedKeyCount ||
      rows !== null && rows > Math.max(1, allowedKeyCount)) return
    // 同时有输入、条件和语句时才交叉核对。按路径配对需额外两组编号，不能反推实际路径。
    if (related && indexes && inputs && statement?.parameterCount !== undefined) {
      const parameters = ticket.read.length + 2 + inputs.filter(input => input === "present").length
      if (count(statement.parameterCount) !== parameters + (pathCount > 1 ? 4 : 2)) return
    }
    scope = related ? { pairedPathCount: pathCount, allowedKeyCount } : { pathCount, allowedKeyCount }
  }
  if (revokedWhileWaiting !== undefined && (revokedWhileWaiting !== true || outcome === "read" || delivery === "delivered")) return
  if (pairingChangedWhileWaiting !== undefined && (pairingChangedWhileWaiting !== true ||
    outcome !== "failed" || !sqlCount || delivery === "delivered" || revokedWhileWaiting)) return
  if (delivery !== undefined && delivery !== "withheld" && !(delivery === "delivered" && outcome === "read")) return
  if (total !== undefined && (delivery !== "delivered" || typeof total !== "string" || !/^(0|[1-9]\d{0,18})$/.test(total) ||
    BigInt(total) > 9223372036854775807n || BigInt(total) < BigInt(resultCount ?? 0) ||
    typeof scope === "object" && BigInt(total) > BigInt(scope.allowedKeyCount))) return
  return { outcome, sqlCount, rows, resultCount, admission, filters, authorization: scope,
    ...(related && { pairingChangedWhileWaiting: pairingChangedWhileWaiting ?? "unknown" }),
    revokedWhileWaiting: revokedWhileWaiting ?? "unknown", delivery: delivery ?? "unknown", total: total ?? "unknown" } as const
}

type PageResult<A> = Omit<NonNullable<ReturnType<typeof inspect>>, "authorization" | "pairingChangedWhileWaiting"> &
  { readonly authorization: "unknown" | "denied" | A } &
  (A extends PairedScope ? { readonly pairingChangedWhileWaiting: true | "unknown" } : {})
type Reader<A> = (() => PageResult<A> | undefined) | undefined

export function pageReader(scope: PageScope, applicationId: string, buildId: string, page: Page,
  models: readonly Model[], authIds: readonly string[], relation: Relation, bind: BindRelatedPageObservation): Reader<PairedScope>
export function pageReader(scope: PageScope, applicationId: string, buildId: string, page: Page,
  models: readonly Model[], authIds: readonly string[], relation: Record<string, never>, bind: BindPageObservation): Reader<DirectScope>
export function pageReader<R extends object>(scope: PageScope, applicationId: string, buildId: string, page: Page,
  models: readonly Model[], authIds: readonly string[], relation: R,
  bind: Bind<Ticket & R, R extends Relation ? PairedScope : DirectScope>) {
  const { operationId, domain, environment, targetDigest } = scope
  const { model, access } = page.origin
  if (Object.hasOwn(scope, "access") !== !!access || scope.access !== access?.mode) return
  if (scope.applicationId !== applicationId || scope.buildId !== buildId || operationId !== page.origin.id ||
    ![domain, environment, targetDigest].every(s => typeof s === "string" && s.trim())) return
  const ids = (role: "read" | "filter" | "order") => Object.freeze(page.uses.filter(u => u.role === role).map(u => u.field.id))
  const base: Ticket = { ...(access && { access: access.mode }), applicationId, environment, domain, buildId, operationId, targetDigest,
    moduleId: model.moduleId, modelId: model.id, read: ids("read"), filter: ids("filter"), order: ids("order") }
  const ticket: Ticket & R = Object.freeze({ ...base, ...relation })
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
        const request: Ticket & R = Object.freeze({ ...ticket })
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
