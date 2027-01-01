import type { AttemptScope } from "./attempt.js"
import { count, list, only, record } from "./evidence.js"
import { observeBound, type Observation, type Observer } from "./observation.js"
import type { operation } from "./operation.js"
import { original } from "./receipt-candidate.js"
import { cachedExecution } from "./trace.js"

const maxAllowedKeys = 4096

export type CacheScope = AttemptScope & { traceId: string; targetDigest: string }
type Ticket = Readonly<CacheScope & {
  moduleId: string
  modelId: string
  read: readonly string[]
  filter: string
  order: string
}>
type Source = "excluded" | "hit" | "negativeHit" | "shared" | "loaded"
type Evidence = {
  observation: Observation<Ticket>
  /** 宿主核对本次完整行列资格和作用域，计数为授权全键数。 */
  allowedKeyCount?: number
  versionChecked?: true
  /** 每个不同键仅保留原项下标。不得传入键、键摘要或共享工作的持久标识。 */
  keys?: readonly { source: Source; inputIndexes: readonly number[] }[]
  sharingChecked?: true
  delivery?: "delivered" | "withheld"
}

export type BindCacheObservation = (ticket: Ticket) => Observer<Ticket> & {
  confirm?(observation: Observation<Ticket>): Evidence | undefined
} | undefined

function counters(raw: unknown) {
  const data = record(raw)
  only(data, ["distinct", "eligible", "hits", "negativeHits", "shared", "loaded", "filled", "loadedRows"])
  const distinct = count(data.distinct), eligible = count(data.eligible)
  const hits = count(data.hits), negativeHits = count(data.negativeHits), shared = count(data.shared)
  const loaded = count(data.loaded), filled = count(data.filled), loadedRows = count(data.loadedRows)
  if (eligible > distinct || negativeHits > hits || hits + shared + loaded !== eligible ||
    filled > loaded || loadedRows > loaded) return
  return { distinct, eligible, hits, negativeHits, shared, loaded, filled, loadedRows }
}

function positions(keys: NonNullable<Evidence["keys"]>, inputCount: number, cache: NonNullable<ReturnType<typeof counters>>) {
  if (list(keys).length !== cache.distinct) return false
  const remaining = { excluded: cache.distinct - cache.eligible, hit: cache.hits - cache.negativeHits,
    negativeHit: cache.negativeHits, shared: cache.shared, loaded: cache.loaded }
  const seen = new Set<number>()
  for (const key of keys) {
    only(record(key), ["source", "inputIndexes"])
    const { source, inputIndexes } = key
    if (typeof source !== "string" || !Object.hasOwn(remaining, source) || remaining[source] === 0 ||
      !Array.isArray(inputIndexes) || !inputIndexes.length || inputIndexes.length > inputCount) return false
    remaining[source]--
    for (const index of inputIndexes) {
      if (count(index) >= inputCount || seen.has(index)) return false
      seen.add(index)
    }
  }
  return seen.size === inputCount
}

type Query = ReturnType<typeof operation>

function inspect(query: Query, observation: Observation<Ticket>, host: NonNullable<ReturnType<BindCacheObservation>>) {
  const { ticket } = observation
  const { cache: data, ...trace } = original(observation.trace)
  if (trace.traceId !== ticket.traceId || trace.outcome !== "read") return
  const cache = counters(data)
  if (!cache) return
  const event = cachedExecution(query, ticket.buildId, trace, cache)
  if (event.kind !== "execution" || event.verificationStatus !== "checked" || !event.verificationAllowed ||
    event.protectionFailure || event.protectionCheckCount !== 0 || event.groupCount !== null ||
    event.driverCallCount !== event.sqlCount) return
  const { inputCount, resultCount, connection, capacity, sqlCount, driverCallCount } = event
  // 共享方可能返回空结果。只有本地正命中与本次回源行数能给出下界。
  const knownRows = cache.hits - cache.negativeHits + cache.loadedRows
  if (inputCount === null || cache.distinct > inputCount || cache.distinct === 0 && inputCount !== 0 ||
    resultCount === null || resultCount < knownRows || resultCount > knownRows + cache.shared) return
  if (trace.connection !== undefined) only(record(trace.connection), ["waitMicros", "heldMicros", "disposition"])
  const statement = sqlCount ? record(list(trace.statements)[0]) : undefined
  const columns = ticket.read.length
  if (statement) {
    only(statement, ["kind", "columns", "inputIndexes", "matchedIndexes", "conditionIndexes",
      "rowCount", "parameterCount", "bindingElementCount"])
    const indexes = list(statement.conditionIndexes)
    if (indexes.length !== 1 || indexes[0] !== 0 || statement.parameterCount !== columns + 2 ||
      statement.rowCount !== cache.loadedRows) return
    // 缺少独立授权时只排除不可能的绑定数，不从参数反推已授权范围。
    const elements = count(statement.bindingElementCount)
    if (elements < cache.loaded + cache.eligible + columns || elements > cache.loaded + maxAllowedKeys + columns) return
  }
  const proof = host.confirm?.(observation)
  if (proof !== undefined) {
    only(record(proof), ["observation", "allowedKeyCount", "versionChecked", "keys", "sharingChecked", "delivery"])
    if (proof.observation !== observation) return
  }
  const { allowedKeyCount, versionChecked, keys, sharingChecked, delivery } = proof ?? {}
  if (allowedKeyCount !== undefined && (count(allowedKeyCount) < cache.eligible || allowedKeyCount > maxAllowedKeys ||
    statement && statement.bindingElementCount !== cache.loaded + allowedKeyCount + columns)) return
  if (versionChecked !== undefined && versionChecked !== true ||
    sharingChecked !== undefined && (sharingChecked !== true || !cache.shared) ||
    delivery !== undefined && delivery !== "delivered" && delivery !== "withheld") return
  if (keys !== undefined && !positions(keys, inputCount, cache)) return
  return { inputCount, resultCount, cache, sqlCount, driverCallCount, connection, capacity,
    parameterCount: statement ? count(statement.parameterCount) : 0,
    bindingElementCount: statement ? count(statement.bindingElementCount) : 0,
    authorization: allowedKeyCount === undefined ? "unknown" : "checked",
    version: versionChecked ? "checked" : "unknown", positions: keys ? "checked" : "unknown",
    sharing: sharingChecked ? "checked" : "unknown", delivery: delivery ?? "unknown" } as const
}

export function cacheReader(scope: CacheScope, applicationId: string, buildId: string, query: Query, bind: BindCacheObservation) {
  const { operationId, traceId, environment, domain, targetDigest } = scope
  const { origin, bounded, uses } = query
  if (scope.applicationId !== applicationId || scope.buildId !== buildId || operationId !== origin.id ||
    ![domain, environment, targetDigest, traceId].every(s => typeof s === "string" && s.trim()) ||
    "serviceCalls" in query || bounded?.bound.kind !== "keySet" || bounded.onMissing) return
  const { bound, resultMaxItems } = bounded
  if (bound.minItems > bound.maxItems || !bound.maxItems || resultMaxItems === null ||
    resultMaxItems < bound.maxItems || resultMaxItems > 100) return
  const read = uses.filter(u => u.role === "read").map(u => u.field.id)
  const filter = uses.find(u => u.role === "filter")
  const order = uses.find(u => u.role === "order")
  const model = origin.model
  if (!read.length || read.length > 32 || uses.length !== read.length + 2 ||
    uses.some(u => u.join || u.field.modelId !== model.id) ||
    filter?.operator !== "includes" || filter.field.kind !== "primaryKey" ||
    order?.field !== filter.field || order.direction !== "asc") return
  const ticket = Object.freeze({ applicationId, buildId, operationId, traceId, environment, domain, targetDigest,
    moduleId: model.moduleId, modelId: model.id, read: Object.freeze(read), filter: filter.field.id, order: order.field.id })
  return observeBound(ticket, bind, (copy, host) => inspect(query, copy, host))
}
