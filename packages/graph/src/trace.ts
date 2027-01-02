import type { ApiUse, operation } from "./operation.js"
import { isPrecondition } from "./command.js"
import { saveStages } from "./collection-trace.js"
import { currencyCheck, requiresCurrencyCheck } from "./currency-trace.js"
import { count, list, record, text } from "./evidence.js"
import { groupSet } from "./keys.js"
import { lockStages, type LockStages } from "./lock-trace.js"
import { failureReason } from "./protection.js"
import { inputPaths, recordedBranch, writeColumns, writeItem } from "./write-trace.js"

/** 只保留本次要查的记录。重复投递只取一次，同一身份内容冲突则停止归因。 */
export function collectRecords(key: "traceId" | "verificationId" | "sampleId", ids: Set<string>, records: Iterable<unknown>) {
  const found = new Map<string, Record<string, unknown> | null>()
  const compare = key === "verificationId" ? groupSet : undefined
  if (!ids.size) return found
  for (const raw of records) {
    const trace = record(raw)
    const id = text(trace[key])
    if (!ids.has(id)) continue
    const previous = found.get(id)
    if (previous === undefined) found.set(id, trace)
    else if (previous && JSON.stringify(previous, compare) !== JSON.stringify(trace, compare)) found.set(id, null)
  }
  return found
}

function gap(reason: string) {
  return { kind: "gap" as const, reason }
}

// 只有实测的零才是零。流未读完时不能从命中下标或最终交付条数倒推返回行数。
export function measured(value: unknown) {
  return value == null ? null : count(value)
}

// 仅核对本次租用的业务连接。归还或丢弃不代表事务终态，也不能据此推算网络往返。
export function connectionUsage(value: unknown) {
  if (value === undefined) return null
  if (!value || typeof value !== "object" || Array.isArray(value)) return gap("invalid-connection")
  const { waitMicros, heldMicros, disposition } = record(value)
  if (typeof waitMicros !== "number" || !Number.isSafeInteger(waitMicros) || waitMicros < 0 ||
    typeof heldMicros !== "number" || !Number.isSafeInteger(heldMicros) || heldMicros < 0 ||
    disposition !== "returned" && disposition !== "discarded") return gap("invalid-connection")
  return { waitMicros, heldMicros, disposition } as const
}

// 旧记录可能只有核对标识。只保留记录明确陈述的状态，不能从请求结果补推。
function verification(trace: Record<string, unknown>, requiresAdmission: boolean) {
  const { verificationStatus, verificationId, verificationAllowed } = trace
  const hasId = typeof verificationId === "string" && verificationId.trim() !== ""
  if (verificationStatus === undefined && verificationAllowed === undefined) {
    if (verificationId === undefined || hasId) return { verificationId: verificationId ?? null }
  }
  if (verificationStatus === "notReached" || verificationStatus === "unavailable") {
    if (!requiresAdmission && verificationId === undefined && verificationAllowed === undefined) {
      return { verificationStatus, verificationId: null }
    }
  }
  if (verificationStatus === "checked" && hasId && typeof verificationAllowed === "boolean") {
    if (verificationAllowed || !requiresAdmission) return { verificationStatus, verificationId, verificationAllowed }
  }
  return null
}

function conditions(filters: ApiUse[], indexes: unknown) {
  if (indexes === undefined) return gap("conditions-unrecorded")
  if (!Array.isArray(indexes)) return gap("invalid-condition-index")
  const used = new Set<number>()
  for (const index of indexes) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= filters.length || used.has(index)) {
      return gap("invalid-condition-index")
    }
    used.add(index)
  }
  const applied = []
  const skipped = []
  const missing = []
  for (const [index, { path, span, input, exists }] of filters.entries()) {
    const item = { index, path, span, ...(exists && { exists }) }
    if (used.has(index)) applied.push(item)
    else if (input?.optional) skipped.push(item)
    else missing.push(item)
  }
  return { kind: "observed" as const, applied, skipped, missing, missingRequired: missing.length > 0 }
}

// 原币种核对和每个更新组各自绑定一次前置状态。槽数只用于核对，不能补作条件证据。
export function writeConditions(target: ReturnType<typeof operation>, observed: ReturnType<typeof statement>, indexes: unknown) {
  const state = target.uses.find(isPrecondition)
  if (observed.kind === "update") {
    // 主键、旧版本和逐列赋值各绑定一个原项数组，前置状态单独绑定一次。
    const arrays = 2 + observed.columns.length
    const extra = state ? 1 : 0
    const { parameterCount, bindingElementCount, inputIndexes } = observed
    if (parameterCount !== null && parameterCount !== arrays + extra ||
      bindingElementCount !== null && bindingElementCount !== arrays * inputIndexes.length + extra) {
      return gap("update-binding-mismatch")
    }
  }
  if (!state) return indexes === undefined ? {} : gap("unexpected-condition-index")
  const check = conditions([state], indexes)
  if (check.kind === "gap" && indexes !== undefined) return check
  if (check.kind === "observed" && check.missingRequired) return gap("precondition-mismatch")
  return { conditions: check }
}

export function statement(raw: Record<string, unknown>) {
  return {
    kind: text(raw.kind), columns: list(raw.columns).map(text),
    inputIndexes: list(raw.inputIndexes).map(count), matchedIndexes: list(raw.matchedIndexes).map(count),
    parameterCount: measured(raw.parameterCount), bindingElementCount: measured(raw.bindingElementCount),
    rowCount: measured(raw.rowCount),
  }
}

export function controlledUpdate(target: ReturnType<typeof operation>) {
  if (target.origin.kind !== "command" || "serviceCalls" in target || target.result ||
    target.uses.some(use => use.role === "write" && (use.field.kind === "currency" || use.field.decimal?.currency))) {
    return false
  }
  return target.batch?.recovery === null || target.batch?.recovery === "receipt" &&
    !!target.batch.recoverySpan && !target.uses.some(isPrecondition)
}

// 本地容量决定与数据库保护准入独立。未记录时不从结果或连接成本倒推。
function capacityDecision(trace: Record<string, unknown>, target: ReturnType<typeof operation>, hasAccessExceptions: boolean) {
  if (!Object.hasOwn(trace, "capacity")) return null
  const raw = trace.capacity
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
    Reflect.ownKeys(raw).length !== 2 || !Object.hasOwn(raw, "role") || !Object.hasOwn(raw, "decision")) {
    return gap("invalid-capacity")
  }
  const { role, decision } = record(raw)
  if (role !== "online" && role !== "recovery" || decision !== "admitted" && decision !== "full" &&
    decision !== "hot" && decision !== "duplicate" && decision !== "conflict") return gap("invalid-capacity")
  if ((role === "recovery") !== (trace.receiptLookup === true)) return gap("capacity-role-mismatch")
  if (decision !== "admitted") {
    if (trace.outcome !== (decision === "duplicate" ? "unknown" : "rejected") ||
      trace.verificationStatus !== "notReached" || trace.connection !== undefined ||
      trace.sqlCount !== 0 || trace.driverCallCount !== 0 || trace.protectionCheckCount !== 0 ||
      trace.groupCount !== undefined || trace.resultCount !== undefined || trace.resultCheck !== undefined ||
      trace.declaredError !== undefined || trace.receiptStatus !== undefined) return gap("capacity-stage-mismatch")
    if (decision === "full") {
      // 总额用尽时尚未解析输入，零只表示本次已处理的项数。
      if (trace.inputCount !== 0 || "inputPaths" in trace || "branchIndex" in trace ||
        "invalidInputIndex" in trace) return gap("capacity-stage-mismatch")
    } else {
      // 占行和同意图检查发生在解析整批之后，尚未取得数据库行锁。
      const { batch } = target
      const n = trace.inputCount
      if (role !== "online" || hasAccessExceptions || !controlledUpdate(target) || !batch ||
        decision !== "hot" && batch.recovery !== "receipt" ||
        typeof n !== "number" || !Number.isSafeInteger(n) || n < batch.minItems || n > batch.maxItems) {
        return gap("capacity-update-mismatch")
      }
    }
  }
  return { role, decision } as const
}

// 只接受直接创建根。结果合同已验证为原父项顺序、单列非空主键，读取用途独立于生成键。
function receiptCreate(target: ReturnType<typeof operation>) {
  if (target.origin.kind !== "create" || "serviceCalls" in target || !("creation" in target) ||
    target.creation.recovery !== "receipt" || !target.creation.recoverySpan || target.result?.order !== "parentInput") return false
  const key = target.uses.find(use => use.role === "generatedKey" && use.insert === "insertParent")
  return !!key && target.uses.some(use => use.role === "read" && use.permission === "read" && use.field === key.field)
}

function receiptStatus(value: unknown) {
  return value === "unknown" || value === "accepted" || value === "started" ||
    value === "committed" || value === "terminated" ? value : undefined
}

// 受控更新只锁定当前批次。返回的键按原下标核对，不代表授权仍有效或后续写入已命中。
export function checkUpdateLock(target: ReturnType<typeof operation>, raw: Record<string, unknown>, size: number, followed: boolean) {
  if (!controlledUpdate(target) || raw.currencyChecks !== undefined) return gap("unexpected-update-lock")
  const guards = target.uses.filter(use => use.role === "key" || use.role === "version" || isPrecondition(use))
  const step = statement(raw)
  const { columns, parameterCount, bindingElementCount, inputIndexes, matchedIndexes, rowCount } = step
  if (guards[0]?.role !== "key" || guards[1]?.role !== "version" || columns.length !== guards.length ||
    guards.some((use, i) => columns[i] !== use.field.name || use.permission !== "filter")) {
    return gap("update-lock-columns-mismatch")
  }
  if (parameterCount !== null && parameterCount !== guards.length ||
    bindingElementCount !== null && bindingElementCount !== 2 * size + guards.length - 2) {
    return gap("update-lock-binding-mismatch")
  }
  if (inputIndexes.length !== size || inputIndexes.some((index, i) => index !== i) ||
    matchedIndexes.some((index, i) => index >= size || i > 0 && index <= matchedIndexes[i - 1]!) ||
    rowCount !== null && (rowCount > size || rowCount < matchedIndexes.length)) {
    return gap("update-lock-rows-mismatch")
  }
  if (followed && (matchedIndexes.length !== size || rowCount !== size)) return gap("incomplete-update-lock")
  const conditions = writeConditions(target, step, raw.conditionIndexes)
  if ("kind" in conditions) return conditions
  return { ...step, ...conditions, paths: guards.map(use => use.path) }
}

/** HTTP 执行、独立采样及其准备读取都按同一份投影、阶段顺序与条件来源核对。 */
export function readSource(target: ReturnType<typeof operation>, index: number,
  observed: ReturnType<typeof statement>, indexes: unknown) {
  const grouped = "grouped" in target ? target.grouped : undefined
  const collection = "collection" in target ? target.collection : undefined
  const stage = grouped ? (["parentPage", "groupTotals", "groupPreview"] as const)[index] : undefined
  const single = target.origin.kind === "aggregateQuery" ? "aggregate"
    : target.origin.kind === "totalQuery" ? "total" : collection ? "collection" : target.bounded?.bound.kind ?? "page"
  const expected = grouped ? stage : single
  if (observed.kind !== expected || observed.inputIndexes.length || observed.matchedIndexes.length) {
    return gap("read-stage-mismatch")
  }
  const role = stage === "groupTotals" || expected === "aggregate" || expected === "total" ? "aggregate" : "read"
  // 集合版本在记录中用范围外键标识来源，不能把该外键列为对外交付的值。
  const selected = target.uses.filter(use => collection && use.role === "collectionVersion" ||
    use.role === role && (!stage || use.stages?.includes(stage)))
  const { columns } = observed
  if (columns.length !== selected.length || columns.some((name, i) => name !== selected[i]?.field.name)) {
    return gap("projection-mismatch")
  }
  const execute = grouped && stage === "groupTotals" ? grouped.aggregate.span
    : grouped && stage === "groupPreview" ? grouped.preview.span : target.origin.execute
  const filters = target.uses.filter(use => use.role === "filter")
  return { paths: selected.map(use => use.path), execute, ...(collection && { one: collection.one }),
    conditions: conditions(filters, indexes) }
}

// 父键、子模型、外键角色和探测上限共四个标量。空集合由左连接返回一行，交付成员数为零。
function checkCollection(max: number, outcome: string, observed: ReturnType<typeof statement>,
  resultCount: number | null, evidence: ReturnType<typeof conditions>) {
  const { parameterCount, bindingElementCount, rowCount } = observed
  if (parameterCount !== null && parameterCount !== 4 || bindingElementCount !== null && bindingElementCount !== 4) {
    return gap("collection-binding-mismatch")
  }
  if (evidence.kind === "gap" && evidence.reason !== "conditions-unrecorded") return evidence
  if (evidence.kind === "observed" && evidence.missingRequired) return gap("collection-condition-mismatch")
  // 多取的一行只能用于发现超限，不能截断为成功结果。
  if (rowCount !== null && rowCount > max + 1) return gap("row-count-mismatch")
  if (outcome !== "read" || rowCount === null) return
  if (!rowCount || rowCount > max) return gap("row-count-mismatch")
  if (resultCount !== null && rowCount !== Math.max(1, resultCount)) return gap("result-count-mismatch")
}

// 与运行时 Grant::keys 限制一致，缓存回源也绑定同一份完整授权键集。
export const maxAllowedKeys = 4096
type BoundedRead = NonNullable<ReturnType<typeof operation>["bounded"]>

// 键集按原始键数计输入，缺失和重复都可能减少交付行数。不能据此反推哪些键命中。
function checkBoundedRead(
  { bound, resultMaxItems }: BoundedRead,
  outcome: string, inputCount: number, sqlCount: number, resultCount: number | null, loaded?: number,
) {
  if (outcome !== "read" && resultCount !== null) return gap("result-count-mismatch")
  if (outcome !== "read" && !sqlCount) return
  const keys = bound.kind === "keySet" || bound.kind === "uniqueSet"
  if (keys ? inputCount < bound.minItems || inputCount > bound.maxItems : inputCount !== 1) {
    return gap("input-count-mismatch")
  }
  const expected = keys && (loaded ?? inputCount) === 0 ? 0 : 1
  if (sqlCount !== expected) return { ...gap("unexpected-read-count"), sqlCount }
  const max = bound.kind === "limit" ? bound.limit : inputCount
  if (resultCount !== null && (resultCount > max || resultMaxItems !== null && resultCount > resultMaxItems)) {
    return gap("result-count-mismatch")
  }
}

// Read::prepare 为每个输出名绑定一个标量，另绑定范围数组和键（或 limit）。
// 唯一键的判空不占槽。实返行数同时约束去重后的请求数和授权键数，不能还原两者各自的确数。
function checkBoundedStatement({ bound }: BoundedRead, uses: ApiUse[], observed: ReturnType<typeof statement>,
  inputCount: number, resultCount: number | null) {
  const { rowCount, parameterCount, bindingElementCount, columns } = observed
  const max = bound.kind === "limit" ? bound.limit : inputCount
  if (rowCount !== null && rowCount > max) return gap("row-count-mismatch")
  if (parameterCount === null && bindingElementCount === null) return
  const width = bound.kind === "uniqueOne" || bound.kind === "uniqueSet"
    ? uses.filter(u => u.role === "filter" && u.operator !== "isNull").length : 1
  if (parameterCount !== null && parameterCount !== columns.length + width + 1) return gap("bounded-binding-mismatch")
  if (bindingElementCount === null) return
  // 都未观测时只取下界，不填充任何记录。
  const minRows = rowCount ?? resultCount ?? 0
  const minKeys = bound.kind === "keySet" || bound.kind === "uniqueSet" ? Math.max(1, minRows) : 1
  if (bindingElementCount < columns.length + width * minKeys + minRows ||
    bindingElementCount > columns.length + width * inputCount + maxAllowedKeys) return gap("bounded-binding-mismatch")
}

// 核验发生在所有写入命中之后、确认提交之前。响应字节可能来自错误页，不能单独证明交付。
function commandEvidence(check: unknown, outcome: string, expected: number | undefined,
  matches: "complete" | "incomplete" | "unrecorded",
  counts: { resultCount: number | null; responseBytes: number | null; protectionCheckCount: number | null }) {
  const committed = outcome === "committed"
  const { resultCount, responseBytes, protectionCheckCount } = counts
  if (resultCount !== null && (!committed || resultCount !== (expected ?? 0))) return "result-count-mismatch"
  if (expected === undefined) {
    if (check !== undefined) return "unexpected-result-check"
    if (committed && responseBytes) return "response-size-mismatch"
    return { resultDelivery: "noOutput" as const }
  }
  if (committed && responseBytes === 0) return "response-size-mismatch"
  if (check !== undefined) {
    if (matches !== "complete" || check !== "passed" && check !== "failed") return "result-check-conflict"
    if (check === "failed" && (committed || outcome === "unknown" || protectionCheckCount)) return "result-check-conflict"
  }
  const resultCheck = check ?? (matches === "incomplete" ? "notReached" : "unrecorded")
  const resultDelivery = !committed ? "notReturned"
    : resultCount !== null && responseBytes !== null ? "responseRecorded" : "unrecorded"
  return { resultCheck, resultDelivery } as const
}

// 对照运行时 Trace 的顶层字段。认证观察不经过普通 API 或回执的证据入口。
const traceFields = new Set([
  "buildId", "operationId", "traceId", "outcome", "capacity", "receiptLookup", "receiptStatus", "declaredError",
  "verificationStatus", "verificationId", "verificationAllowed", "protectionFailure", "inputCount",
  "branchIndex", "invalidInputIndex", "inputPaths", "sqlCount", "driverCallCount", "connection",
  "protectionCheckCount", "groupCount", "resultCheck", "resultCount", "responseBytes", "statements",
])

/** SQL 次数仅取自运行时记录。命中项按原下标关联，事务终态单独返回。 */
export function execution(target: ReturnType<typeof operation>, buildId: string,
  trace: Record<string, unknown> | null | undefined, inputPath?: readonly number[],
  hasAccessExceptions = !!target.origin.access) {
  return inspectExecution(target, buildId, trace, inputPath, hasAccessExceptions)
}

// 仅供受信缓存观察使用。依然按原请求核对总数，只有实际回源的键进入业务语句。
export function cachedExecution(target: ReturnType<typeof operation>, buildId: string, trace: Record<string, unknown>,
  cache: { loaded: number; loadedRows: number }) {
  if (target.bounded?.bound.kind !== "keySet" || trace.outcome !== "read") return gap("cache-read-mismatch")
  return inspectExecution(target, buildId, trace, undefined, false, cache)
}

function inspectExecution(target: ReturnType<typeof operation>, buildId: string,
  trace: Record<string, unknown> | null | undefined, inputPath: readonly number[] | undefined,
  hasAccessExceptions: boolean, cache?: { loaded: number; loadedRows: number }) {
  if (trace === undefined) return gap("trace-not-found")
  if (trace === null) return gap("conflicting-trace")
  const prototype = Object.getPrototypeOf(trace)
  if (prototype !== null && prototype !== Object.prototype ||
    Reflect.ownKeys(trace).some(key => typeof key !== "string" || !traceFields.has(key)) ||
    trace.buildId !== buildId || trace.operationId !== target.origin.id) return gap("trace-mismatch")
  const outcome = text(trace.outcome)
  const sqlCount = count(trace.sqlCount)
  const statements = list(trace.statements)
  if (statements.length !== sqlCount) return gap("sql-count-mismatch")
  const driverCallCount = measured(trace.driverCallCount)
  const protectionCheckCount = measured(trace.protectionCheckCount)
  const groupCount = measured(trace.groupCount)
  const resultCount = measured(trace.resultCount)
  const responseBytes = measured(trace.responseBytes)
  const capacity = capacityDecision(trace, target, hasAccessExceptions)
  if (capacity && "kind" in capacity) return capacity
  const connection = connectionUsage(trace.connection)
  if (connection && "kind" in connection) return connection
  const check = verification(trace, connection !== null || outcome === "read" || sqlCount > 0 ||
    (driverCallCount ?? 0) > 0 || (protectionCheckCount ?? 0) > 0)
  if (!check) return gap("verification-conflict")
  const protectionFailure = failureReason(trace.protectionFailure)
  if (trace.protectionFailure !== undefined && (!protectionFailure ||
    check.verificationStatus !== "unavailable" && !check.verificationAllowed)) return gap("protection-failure-conflict")

  const bounded = target.bounded
  const collection = "collection" in target ? target.collection : undefined
  const aggregate = "aggregate" in target ? target.aggregate : undefined
  const total = target.origin.kind === "totalQuery"
  const query = target.origin.kind === "query" || target.origin.kind === "groupedQuery" ||
    !!bounded || !!aggregate || total || !!collection
  const grouped = "grouped" in target ? target.grouped : undefined
  const create = "creation" in target ? target.creation : undefined
  const declaredError = trace.declaredError
  if (declaredError !== undefined && !("save" in target)) {
    const single = bounded?.bound.kind === "one" || bounded?.bound.kind === "uniqueOne"
    const missing = single ? bounded.onMissing : collection?.onMissing
    if (typeof declaredError !== "string" || declaredError !== missing?.code ||
      outcome !== "failed" || sqlCount !== 1 || trace.resultCount !== undefined || protectionFailure) {
      return gap("declared-error-mismatch")
    }
    if (check.verificationStatus !== "checked") return gap("declared-error-unverified")
  }
  if (query && trace.resultCheck !== undefined) return gap("unexpected-result-check")
  if (inputPath && query) return gap("not-a-write")
  const summary = {
    kind: "execution" as const, traceId: text(trace.traceId), outcome, ...check,
    ...(protectionFailure && { protectionFailure }), driverCallCount, protectionCheckCount, groupCount,
    resultCount, responseBytes, capacity, connection, sqlCount, sqlScope: "top-level-business-statements" as const,
  }
  // 只读核对有独立的入口记录。状态来自核对返回值，零业务语句不能证明已核对或没有数据库读取。
  if ("receiptLookup" in trace || "receiptStatus" in trace) {
    const creation = receiptCreate(target)
    const update = target.batch?.recovery === "receipt" && controlledUpdate(target)
    if (trace.receiptLookup !== true || hasAccessExceptions || !(creation || update)) return gap("unexpected-receipt-lookup")
    if (inputPath) return gap("not-a-write")
    if (sqlCount || driverCallCount !== 0 || protectionCheckCount !== 0 || trace.inputCount !== 0 ||
      trace.groupCount !== undefined || trace.resultCount !== undefined || trace.resultCheck !== undefined ||
      trace.inputPaths !== undefined || trace.invalidInputIndex !== undefined || trace.branchIndex !== undefined) {
      return gap("receipt-lookup-conflict")
    }
    const lookup = { ...summary, receiptLookup: true as const, inputCount: 0, statements: [] }
    if (outcome === "rejected" && !("receiptStatus" in trace)) return lookup
    if (outcome !== "read" || check.verificationStatus !== "checked" || !check.verificationAllowed || protectionFailure) {
      return gap("receipt-lookup-conflict")
    }
    const status = receiptStatus(trace.receiptStatus)
    if (!status) return gap("receipt-status-unverified")
    if (creation) {
      // 独立核对只有已提交时才生成父键响应。字节仅证明宿主记录了响应，不能证明接收方已收到。
      if (status === "committed" ? responseBytes === 0 : responseBytes !== null) return gap("response-size-mismatch")
      const resultDelivery = status !== "committed" ? "notReturned" : responseBytes === null ? "unrecorded" : "responseRecorded"
      return { ...lookup, receiptStatus: status, resultDelivery }
    }
    return { ...lookup, receiptStatus: status }
  }
  if (outcome === "read" && (target.batch?.recovery === "receipt" || create)) return gap("receipt-lookup-unrecorded")
  const outcomes = query ? ["read", "rejected", "failed"] : ["committed", "rolledBack", "unknown", "rejected", "failed"]
  if (!outcomes.includes(outcome)) return gap("outcome-mismatch")
  if (outcome === "rejected" && sqlCount !== 0) return gap("unexpected-sql")
  // 直接更新和删除读完整个数组后才有项数。入口拒绝与空数组都可能记录零项，
  // 没有进入准入的记录无法据此判断请求里是否有某个原项。
  const direct = target.origin.kind === "command" || target.origin.kind === "delete"
  if (direct && trace.inputCount === undefined) {
    if (outcome !== "rejected" || driverCallCount || protectionCheckCount || groupCount !== null ||
      resultCount !== null || trace.resultCheck !== undefined || trace.inputPaths !== undefined ||
      trace.branchIndex !== undefined || trace.invalidInputIndex !== undefined) return gap("input-count-unrecorded")
    return { ...summary, inputCount: null, statements: [],
      ...(inputPath && { item: gap("input-count-unrecorded") }) }
  }
  const inputCount = count(trace.inputCount)
  const processedOnly = direct && !inputCount && outcome === "rejected" &&
    (!check.verificationStatus || check.verificationStatus === "notReached")
  if ("save" in target) {
    if (trace.inputPaths !== undefined || trace.branchIndex !== undefined || trace.invalidInputIndex !== undefined) {
      return gap("unexpected-input-paths")
    }
    if (sqlCount > 5) return gap("collection-stage-mismatch")
    if (driverCallCount !== null && driverCallCount !== sqlCount) return gap("driver-count-mismatch")
    if ((sqlCount || declaredError !== undefined) && (check.verificationStatus !== "checked" || !check.verificationAllowed)) {
      return gap("collection-verification-unrecorded")
    }
    if (protectionFailure && (declaredError !== undefined || outcome === "committed")) return gap("protection-failure-conflict")
    const evidence = commandEvidence(trace.resultCheck, outcome, undefined, "unrecorded",
      { resultCount, responseBytes, protectionCheckCount })
    if (typeof evidence === "string") return gap(evidence)
    const raw = statements.map(record)
    const saved = saveStages(target, inputCount, outcome, declaredError, raw, raw.map(statement), groupCount, protectionCheckCount)
    if ("kind" in saved) return saved
    const item = inputPath && writeItem(inputPath, inputCount, undefined, saved.stages, outcome, target.uses)
    return {
      ...summary, inputCount, ...evidence, ...(item && { item }),
      ...(saved.failure && { declaredError: saved.declaredError, failure: saved.failure }),
      statements: saved.stages,
    }
  }
  if (statements.some(value => {
    const row = record(value)
    return row.currentIndexes !== undefined || row.matchedCurrentIndexes !== undefined
  })) return gap("unexpected-current-index")
  // 判别字段只选一次，整组共享同一支。拒绝时可能还未识别分支，不能从列名猜测。
  const { branchIndex, invalidInputIndex } = trace
  const branch = recordedBranch(target, branchIndex)
  if (typeof branch === "string") return gap(branch)
  if (target.variant && !branch && (sqlCount || driverCallCount || protectionCheckCount ||
    invalidInputIndex !== undefined || outcome === "committed")) return gap("branch-unrecorded")
  if (branch && driverCallCount !== null && driverCallCount !== sqlCount) return gap("driver-count-mismatch")
  const batch = branch?.batch ?? target.batch
  if (batch && (sqlCount || invalidInputIndex !== undefined) &&
    (inputCount < batch.minItems || inputCount > batch.maxItems)) {
    return gap("input-count-mismatch")
  }
  let rejectedInput
  if (invalidInputIndex !== undefined) {
    if (!batch || !branch && target.origin.kind !== "command") return gap("unexpected-branch")
    if (typeof invalidInputIndex !== "number" || !Number.isSafeInteger(invalidInputIndex) ||
      invalidInputIndex < 0 || invalidInputIndex >= inputCount || outcome !== "rejected" ||
      connection || groupCount !== null || protectionFailure ||
      capacity && capacity.decision !== "admitted") return gap("invalid-rejection-index")
    if (branch) {
      // 早期分支记录可能没有准入与驱动计数。
      if (driverCallCount || protectionCheckCount ||
        check.verificationStatus && !check.verificationAllowed) return gap("invalid-rejection-index")
    } else {
      // 普通更新在数据库准入后逐项校验，受控更新在准入前校验。
      const ordinary = check.verificationAllowed && batch.recovery !== "receipt"
      const controlled = check.verificationStatus === "notReached" && !hasAccessExceptions && controlledUpdate(target)
      if (driverCallCount !== 0 || protectionCheckCount !== 0 || !ordinary && !controlled) return gap("invalid-rejection-index")
    }
    const prefix = target.variant ? target.variant.source + "." : ""
    rejectedInput = { invalidInputIndex, invalidInputPath: `${prefix}${batch.items}[${invalidInputIndex}]` }
  }
  let locked: LockStages | undefined
  if (target.lock) {
    if (sqlCount > 3) return gap("lock-stage-mismatch")
    if (driverCallCount !== null && driverCallCount !== sqlCount) return gap("driver-count-mismatch")
    if (sqlCount && groupCount !== null && groupCount !== 1) return gap("group-count-mismatch")
    const rows = statements.map(record)
    if (rows.some(row => row.conditionIndexes !== undefined || row.currencyChecks !== undefined)) {
      return gap("lock-stage-mismatch")
    }
    const stages = lockStages(target.lock, target.uses, inputCount, outcome, rows.map(statement),
      rows[1]?.resourceInputIndexes, rows[1]?.acquiredResourceIndexes)
    if ("kind" in stages) return stages
    if (protectionCheckCount !== null && (protectionCheckCount > 1 ||
      outcome === "committed" && protectionCheckCount !== 1 || sqlCount < 3 && protectionCheckCount !== 0)) {
      return gap("protection-count-mismatch")
    }
    locked = stages
  }
  // 锁定和原币种预读计入业务 SQL，各自不占用赋值组和更新命中的原项。
  const first = !query && sqlCount ? record(statements[0]) : undefined
  // 回执更新只能走受控入口。受理时可能还没有业务语句，一旦有语句必须先按原项锁定。
  if (first && batch?.recovery === "receipt" && first.kind !== "updateLock") return gap("update-lock-unrecorded")
  if (first?.kind === "updateLock" && hasAccessExceptions) return gap("unexpected-update-lock")
  const updateLock = first?.kind === "updateLock" ? checkUpdateLock(target, first, inputCount, sqlCount > 1) : undefined
  // 回执命令在受理、开始或记录终止时也可能中断。未知不一定发生在业务提交时。
  const commitUnknown = outcome === "unknown" && batch?.recovery !== "receipt"
  if (updateLock) {
    if (!("paths" in updateLock)) return updateLock
    if (groupCount === 0) return gap("group-count-mismatch")
    if (protectionCheckCount !== null && (protectionCheckCount > 1 ||
      (outcome === "committed" || commitUnknown) && protectionCheckCount !== 1)) {
      return gap("protection-count-mismatch")
    }
  }
  const preRead = first?.kind === "currencyCheck" ? currencyCheck(target, statement(first), first.currencyChecks,
    inputCount, sqlCount > 1 ? "beforeUpdate" : "checkOnly", branch) : undefined
  if (first?.kind === "currencyCheck" && !preRead) return gap("currency-check-mismatch")
  const preReadConditions = preRead ? writeConditions(target, preRead.statement, first?.conditionIndexes) : {}
  if ("kind" in preReadConditions) return preReadConditions
  if (driverCallCount !== null && driverCallCount !== sqlCount && (preRead || updateLock || target.uses.some(isPrecondition))) {
    return gap("driver-count-mismatch")
  }
  const preliminary = locked?.stages ?? (updateLock ? [updateLock] : preRead ? [{ ...preRead.statement, ...preReadConditions }] : [])
  const writes = sqlCount - preliminary.length
  if (branch && (writes > 1 || groupCount !== null && groupCount > 1)) return gap("branch-group-mismatch")
  if (!query && groupCount !== null && (groupCount < writes || groupCount > inputCount ||
    outcome === "committed" && groupCount !== writes)) return gap("group-count-mismatch")
  if (query && sqlCount > (grouped ? 3 : 1)) return { ...gap("unexpected-read-count"), sqlCount }
  if (collection) {
    if (sqlCount && inputCount !== 1 || inputCount > 1) return gap("input-count-mismatch")
    if (driverCallCount !== null && driverCallCount !== sqlCount) return gap("driver-count-mismatch")
    if (protectionCheckCount || groupCount !== null) return gap("collection-count-mismatch")
    if (resultCount !== null && (outcome !== "read" || resultCount > collection.maxItems)) return gap("result-count-mismatch")
  }
  if (aggregate && resultCount !== null && (outcome !== "read" || resultCount > aggregate.limit)) {
    return gap("result-count-mismatch")
  }
  if (total) {
    if (driverCallCount !== null && driverCallCount !== sqlCount) return gap("driver-count-mismatch")
    if (resultCount !== null && (outcome !== "read" || resultCount !== 1)) return gap("result-count-mismatch")
  }
  if (bounded) {
    const error = checkBoundedRead(bounded, outcome, inputCount, sqlCount, resultCount, cache?.loaded)
    if (error) return error
    // 只在 fetch_bounded 路径，每次登记语句紧接一次驱动调用，未进入提交确认。
    if (driverCallCount !== null && driverCallCount !== sqlCount) return gap("driver-count-mismatch")
    if (protectionCheckCount) return gap("protection-count-mismatch")
    if (groupCount !== null) return gap("group-count-mismatch")
  } else if (query && outcome === "read" && (inputCount !== 1 || sqlCount !== 1 && !(grouped && sqlCount === 3))) {
    return { ...gap("incomplete-read"), sqlCount }
  }
  if (trace.inputPaths !== undefined && !create) return gap("unexpected-input-paths")
  const originals = create && trace.inputPaths !== undefined ? inputPaths(create, inputCount, trace.inputPaths) : undefined
  if (originals === null) return gap("invalid-input-paths")
  if (create && !originals && sqlCount) return gap("input-paths-unrecorded")
  const seen = new Set<number>()
  const matched = new Set<number>()
  let missed = false
  const linked = []
  for (const [index, raw] of statements.entries()) {
    const item = record(raw)
    if ((!locked || index !== 1) &&
      (item.resourceInputIndexes !== undefined || item.acquiredResourceIndexes !== undefined)) {
      return gap("unexpected-lock-evidence")
    }
    if (index < preliminary.length) continue
    if (item.kind === "currencyCheck" || item.currencyChecks !== undefined) return gap("unexpected-currency-check")
    const observed = statement(item)
    if (query) {
      const source = readSource(target, index, observed, item.conditionIndexes)
      if ("kind" in source) return source
      // 零行后仍可能发生故障。声明错误须与完整键、适用的判空条件和零行观察一致。
      if (declaredError !== undefined) {
        const { conditions } = source
        if (observed.rowCount === null || conditions.kind === "gap" && conditions.reason === "conditions-unrecorded") {
          return gap("declared-error-unverified")
        }
        if (observed.rowCount !== 0 || conditions.kind === "gap" || conditions.missingRequired) {
          return gap("declared-error-mismatch")
        }
      }
      if (bounded?.onMissing && outcome === "read" && (observed.rowCount === 0 || resultCount === 0)) {
        return gap("result-count-mismatch")
      }
      if (collection) {
        const error = checkCollection(collection.maxItems, outcome, observed, resultCount, source.conditions)
        if (error) return error
      }
      // 总计没有贡献行也返回一行。语句行数不能当作该行中计数的值。
      if (total && outcome === "read" && observed.rowCount !== null && observed.rowCount !== 1) {
        return gap("row-count-mismatch")
      }
      // 有界列表和分组合计没有额外预读行。只在两项都有实测值时比对。
      if (aggregate && observed.rowCount !== null && observed.rowCount > aggregate.limit) return gap("row-count-mismatch")
      // 缓存读取按实际回源键另核，不能把命中和共享所得行计入该语句。
      if (bounded && !cache) {
        const error = checkBoundedStatement(bounded, target.uses, observed, inputCount, resultCount)
        if (error) return error
      }
      if ((bounded || aggregate) && outcome === "read" && resultCount !== null && observed.rowCount !== null &&
        (cache?.loadedRows ?? resultCount) !== observed.rowCount) return gap("result-count-mismatch")
      linked.push({ ...observed, ...source })
    } else {
      const { kind, columns, inputIndexes, matchedIndexes } = observed
      if (updateLock && index + 1 < sqlCount &&
        (matchedIndexes.length !== inputIndexes.length || observed.rowCount !== inputIndexes.length)) {
        return gap("incomplete-update")
      }
      const assignments = locked ? { paths: locked.paths, execute: target.origin.execute }
        : writeColumns(target, kind, columns, branch)
      if (!assignments || !inputIndexes.length) return gap("assignment-not-found")
      if (kind === "update" && !preRead && requiresCurrencyCheck(branch?.uses ?? target.uses, assignments.paths)) {
        return gap("currency-check-unrecorded")
      }
      const guards = writeConditions(target, observed, item.conditionIndexes)
      if ("kind" in guards) return guards
      if (branch && inputIndexes.length !== inputCount) return gap("branch-input-mismatch")
      if (observed.rowCount !== null && (observed.rowCount < matchedIndexes.length ||
        (outcome === "committed" || trace.resultCheck !== undefined) && observed.rowCount !== matchedIndexes.length)) {
        return gap("row-count-mismatch")
      }
      if (observed.rowCount === matchedIndexes.length && matchedIndexes.length < inputIndexes.length) missed = true
      const group = new Set(inputIndexes)
      for (const index of inputIndexes) {
        if (index >= inputCount || seen.has(index)) return gap("invalid-input-index")
        if (preRead && !preRead.agrees(index, assignments.paths)) return gap("currency-write-mismatch")
        if (originals) {
          const path = originals[index]!
          if (kind === "insertParent" && path.length !== 1) return gap("parent-path-mismatch")
          if (kind === "insertChild" && (path.length !== 2 || !matched.has(path[0]!))) {
            return gap("child-path-mismatch")
          }
        }
        seen.add(index)
      }
      for (const index of matchedIndexes) {
        if (!group.has(index) || matched.has(index)) return gap("invalid-match")
        matched.add(index)
      }
      linked.push({ ...observed, ...assignments, ...guards })
    }
  }
  const incomplete = !writes || seen.size < inputCount || missed || groupCount !== null && writes < groupCount
  const matches = incomplete ? "incomplete" : matched.size === inputCount ? "complete" : "unrecorded"
  if (updateLock && (commitUnknown || protectionCheckCount) && matches !== "complete") {
    return gap("incomplete-update")
  }
  if (outcome === "committed" && matches !== "complete") return gap("incomplete-commit")
  const expected = target.result ? originals?.filter(path => path.length === 1).length ?? inputCount : undefined
  const evidence = query ? undefined : commandEvidence(trace.resultCheck, outcome, expected, matches,
    { resultCount, responseBytes, protectionCheckCount })
  if (typeof evidence === "string") return gap(evidence)
  const item = inputPath && (processedOnly ? gap("input-count-unrecorded")
    : target.variant && !branch ? gap("branch-unrecorded")
    : create && !originals ? gap("input-paths-unrecorded")
    : writeItem(inputPath, inputCount, originals, linked, outcome, branch?.uses ?? target.uses, preRead, locked, updateLock))
  // 更新按真实主键排序，脱敏记录没有键值，不能由输入或语句顺序推算结果行号。
  const row = item?.kind === "write" && inputPath?.length === 1 && target.result &&
    evidence?.resultCheck === "passed" && evidence.resultDelivery === "responseRecorded"
    ? { name: target.result.name, index: create ? item.inputIndex : null } : undefined
  return {
    ...summary, inputCount, ...(processedOnly && { inputCountScope: "processed" as const }), ...evidence,
    ...(declaredError !== undefined && { declaredError }),
    ...(target.variant && { branchIndex: branch?.index ?? null }),
    ...rejectedInput,
    ...(originals && { inputPaths: originals }), ...(item && { item: row ? { ...item, result: row } : item }),
    statements: [...preliminary, ...linked],
  }
}
