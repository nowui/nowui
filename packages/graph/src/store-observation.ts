import { lookupRotation } from "./lookup-rotation.js"
import { contentRotation } from "./content-rotation.js"
import { count, list, only, record, text } from "./evidence.js"
import { observeBound, type Observer } from "./observation.js"
import type { model, operation } from "./operation.js"
import type { PageScope } from "./page-observation.js"
import { original } from "./receipt-candidate.js"
import { checkUpdateLock, connectionUsage, measured, statement } from "./trace.js"

type Model = ReturnType<typeof model>
type Root = ReturnType<typeof operation>
export type StoreScope = Omit<PageScope, "access"> & { purpose?: "contentRotation" | "lookupRotation" }
type Ticket = Readonly<StoreScope & {
  moduleId: string
  modelId: string
  readOperationId: string
  writeOperationId: string
  keyId: string
  versionId: string
  uniqueFieldId: string
  nullableFieldId: string
}>

/** 宿主独立核准安装、用途和本次观察资格。两种轮换分别只接独立获准的阶段与计数，普通读写只接原生轨迹。 */
export type BindStoreObservation = (ticket: Ticket) => Observer<Ticket> | undefined

type Observed = ReturnType<NonNullable<ReturnType<typeof storeReader>>>
type Rotation = ReturnType<typeof contentRotation>
type Lookup = ReturnType<typeof lookupRotation>
export type LookupReader = () => Lookup
export type StoreReader = () => Exclude<Observed, NonNullable<Rotation | Lookup>>
export type RotationReader = () => Rotation

export function storeReader(scope: StoreScope, applicationId: string, buildId: string, model: Model,
  roots: readonly Root[], bind: BindStoreObservation) {
  const { operationId, domain, environment, targetDigest } = scope
  if ("access" in scope || scope.applicationId !== applicationId || scope.buildId !== buildId ||
    ![domain, environment, targetDigest].every(s => typeof s === "string" && s.trim())) return
  const read = roots.find(r => r.origin.kind === "query")
  const write = roots.find(r => r.origin.kind === "command")
  const [unique] = model.keyGroups
  const version = model.fields.get("version")
  if (!read || !write?.batch || !version || roots.length !== 2 || model.fields.size !== 6 ||
    !roots.some(r => r.origin.id === operationId) || model.keyGroups.length !== 1 ||
    unique?.kind !== "unique" || unique.fields.length !== 1) return
  const batch = write.batch
  const required = unique.fields[0]!.field
  const nullable = [...model.fields.values()].find(f => f.nullable && f.sensitive)
  if (!required.sensitive || required.nullable || !nullable) return
  const columns = [required, nullable]
  const filters = read.uses.filter(u => u.role === "filter")
  const masked = read.uses.filter(u => u.role === "masked")
  const writes = write.uses.filter(u => u.role === "write")
  if (read.uses.length !== 5 || filters.length !== 2 || masked.length !== 2 || writes.length !== 2 ||
    columns.some(f => !f.maxLength || f.maxLength > 4096 ||
      !filters.some(u => u.field === f && u.protectedInput && u.input?.optional === f.nullable) ||
      !masked.some(u => u.field === f) || !writes.some(u => u.field === f && u.protectedInput))) return
  const { purpose } = scope
  if ("purpose" in scope && (operationId !== write.origin.id ||
    purpose !== "contentRotation" && purpose !== "lookupRotation")) return
  const ticket = Object.freeze({ ...(purpose && { purpose }), applicationId, buildId, operationId, domain, environment, targetDigest,
    moduleId: model.origin.moduleId, modelId: model.origin.id, keyId: model.key.id, versionId: version.id,
    readOperationId: read.origin.id, writeOperationId: write.origin.id, uniqueFieldId: required.id, nullableFieldId: nullable.id })
  return observeBound(ticket, bind, ({ trace }) => {
    const data = original(trace)
    if (purpose === "lookupRotation") return lookupRotation(data, buildId, operationId)
    if (purpose === "contentRotation") return contentRotation(data, buildId, operationId)
    only(data, ["traceId", "buildId", "operationId", "verificationStatus", "connection", "outcome", "inputCount",
      "sqlCount", "driverCallCount", "protectionCheckCount", "groupCount", "resultCount", "statements"])
    text(data.traceId)
    if (data.buildId !== buildId || data.operationId !== operationId || data.verificationStatus !== "notReached") return
    if (data.connection !== undefined) only(record(data.connection), ["waitMicros", "heldMicros", "disposition"])
    const connection = connectionUsage(data.connection)
    if (connection && "kind" in connection) return
    const sqlCount = count(data.sqlCount)
    const driverCallCount = measured(data.driverCallCount)
    const protectionCheckCount = measured(data.protectionCheckCount)
    const inputCount = count(data.inputCount)
    const resultCount = measured(data.resultCount)
    const steps = list(data.statements).map(record)
    if (sqlCount !== steps.length || !sqlCount || driverCallCount !== null && driverCallCount !== sqlCount ||
      protectionCheckCount !== null && protectionCheckCount !== 1) return
    for (const step of steps) only(step, ["kind", "columns", "inputIndexes", "matchedIndexes", "parameterCount",
      "bindingElementCount", "rowCount", ...(step.kind === "protectedPage" ? ["conditionIndexes"] : [])])
    const { outcome } = data
    const cost = { inputCount, resultCount, sqlCount, driverCallCount, protectionCheckCount, connection }
    if (operationId === read.origin.id) {
      if (outcome !== "read" || sqlCount !== 1 || inputCount !== 1 || data.groupCount !== undefined) return
      const first = steps[0]!
      const s = statement(first)
      // 存储按唯一列、可空列记录，条件下标仍按查询声明顺序。空结果不补总计行。
      if (s.kind !== "protectedPage" || s.columns.length !== 2 || s.columns.some((c, i) => columns[i]?.name !== c) ||
        s.inputIndexes.length || s.matchedIndexes.length || (s.rowCount ?? 0) > 1 ||
        (resultCount ?? 0) > (s.rowCount ?? 1)) return
      const conditions = first.conditionIndexes === undefined ? null : list(first.conditionIndexes).map(count)
      if (conditions && (!conditions.includes(filters.findIndex(u => u.field === required)) ||
        conditions.some((n, i) => n >= filters.length || i > 0 && n <= conditions[i - 1]!) ||
        s.parameterCount !== null && s.parameterCount !== 1 + conditions.length)) return
      return { ...cost, outcome, conditions, statements: [metrics(s)] } as const
    }
    if (outcome !== "committed" && outcome !== "rolledBack" && outcome !== "unknown") return
    const groups = count(data.groupCount)
    // 已尝试提交但结果未知时，同样须有全部写组。回滚可在锁定或某组执行中途发生。
    const complete = outcome !== "rolledBack"
    if (inputCount < batch.minItems || inputCount > batch.maxItems || !groups || groups > Math.min(inputCount, 3) ||
      sqlCount > groups + 1 || complete && sqlCount !== groups + 1 ||
      (outcome === "committed" ? resultCount !== 0 : data.resultCount !== undefined)) return
    const lock = checkUpdateLock(write, steps[0]!, inputCount, steps.length > 1)
    if (!("columns" in lock) || lock.kind !== "updateLock") return
    const statements = [metrics(lock)]
    const seen = new Set<number>()
    const combinations = new Set<string>()
    for (const [i, raw] of steps.slice(1).entries()) {
      const s = statement(raw)
      const indexes = s.columns.map(c => writes.findIndex(u => u.field.name === c))
      const size = s.inputIndexes.length
      const slots = 2 + 2 * indexes.length
      if (s.kind !== "protectedUpdate" || !size || !indexes.length ||
        indexes.some((n, j) => n < 0 || j > 0 && n <= indexes[j - 1]!) || combinations.has(indexes.join()) ||
        s.parameterCount !== null && s.parameterCount !== slots ||
        s.bindingElementCount !== null && s.bindingElementCount !== slots * size) return
      combinations.add(indexes.join())
      for (const n of s.inputIndexes) {
        if (n >= inputCount || seen.has(n)) return
        seen.add(n)
      }
      const matched = new Set(s.matchedIndexes)
      if (matched.size !== s.matchedIndexes.length || s.matchedIndexes.some(n => !s.inputIndexes.includes(n)) ||
        s.rowCount !== null && (matched.size > s.rowCount || s.rowCount > size) ||
        (complete || i + 2 < sqlCount) && (s.rowCount !== size || matched.size !== size)) return
      statements.push(metrics(s, indexes))
    }
    const remaining = groups + 1 - sqlCount
    if (remaining === 0 ? seen.size !== inputCount : inputCount - seen.size < remaining) return
    return { ...cost, outcome, groupCount: groups, statements } as const
  })
}

// 只交付本次声明中的赋值序号和匿名计数，不暴露原项、列名、关联标识或查询材料。
function metrics(s: ReturnType<typeof statement>, assignments?: number[]) {
  const { kind, parameterCount, bindingElementCount, rowCount } = s
  return { kind, parameterCount, bindingElementCount, rowCount, ...(assignments && { assignments }),
    ...(kind !== "protectedPage" && {
      inputCount: s.inputIndexes.length, matchedCount: rowCount === null ? null : s.matchedIndexes.length,
    }) }
}
