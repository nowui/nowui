import { lockApprovalGap, type LockScope } from "./delete-lock.js"
import type { collectionQuery } from "./collection.js"
import { count, flag, list, record, text } from "./evidence.js"
import { keyEvidence, partialEvidence } from "./keys.js"
import type { model } from "./operation.js"

export function failureReason(value: unknown) {
  if (value === "guardClosed" || value === "guardUnconfirmed" || value === "expired" ||
    value === "targetChanged" || value === "refreshTimeout" || value === "refreshFailed") return value
  return null
}

export type Invalidation =
  | { kind: "protectionInvalidated"; previousVerificationId: string
      reason: NonNullable<ReturnType<typeof failureReason>>; observedAtUnixMs: number | null }
  | { kind: "gap"; reason: "invalid-invalidation" | "conflicting-invalidation" }

/** 失效是独立观察，没有原核验编号时不能按时间或相邻顺序配对。 */
export function* reportsOnly(records: Iterable<unknown>, buildId: string,
  wanted: Set<string>, events: Map<string, Invalidation>) {
  for (const raw of records) {
    const item = record(raw)
    if (item.kind !== "protectionInvalidated") {
      yield item
      continue
    }
    const id = item.previousVerificationId
    if (item.buildId !== buildId || typeof id !== "string" || !wanted.has(id)) continue
    const reason = failureReason(item.reason)
    const event: Invalidation = reason ? {
      kind: "protectionInvalidated", previousVerificationId: id, reason,
      observedAtUnixMs: item.observedAtUnixMs == null ? null : count(item.observedAtUnixMs),
    } : { kind: "gap", reason: "invalid-invalidation" }
    const previous = events.get(id)
    if (!previous) events.set(id, event)
    else if (JSON.stringify(previous) !== JSON.stringify(event)) {
      events.set(id, { kind: "gap", reason: "conflicting-invalidation" })
    }
  }
}

type Model = ReturnType<typeof model>

interface ModelQuery {
  root: { modelId: string; fieldId?: string }
  models: ReadonlyMap<string, Model>
}

interface Request {
  operationId: string
  sqlCount: number
  verificationAllowed?: boolean | undefined
  collection?: ReturnType<typeof collectionQuery>["collection"]["relation"]
}

function gap(reason: string) {
  return { kind: "gap" as const, reason }
}

/** 只核对本次装配的写入口和装载快照。报告不包含一次请求前后的集合版本。 */
function collectionEvidence(raw: unknown, locks: readonly LockScope[], declared: ReadonlyMap<string, LockScope>,
  models: ReadonlyMap<string, Model>, read?: Request["collection"]) {
  if (raw === undefined) {
    if (read || locks.some(lock => lock.memberFieldId)) return gap("collection-evidence-missing")
    return
  }
  if (!declared.size) return gap("collection-role-mismatch")
  if (!read && !locks.length) return
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return gap("invalid-collection-evidence")
  const data = record(raw)
  const fields = ["moduleId", "modelId", "foreignKeyId", "parentModelId", "parentKeyId",
    "operationIds", "newWritesProtected", "existingScopesValidated", "differences", "save"]
  if (Object.keys(data).some(key => !fields.includes(key))) return gap("invalid-collection-evidence")
  // 同一根保存的两处写点共用一份批准。单根查询也须核对该角色的其余入口。
  const writers = [...declared.values()].filter(lock => lock.modelId === data.modelId)
  const role = writers[0]
  if (!role) return gap("collection-role-mismatch")
  // 整组读取使用同一关系，但本身不是写入口，不能借用删除根的锁或批准。
  if (read) {
    if (Object.entries(read).some(([key, value]) => data[key] !== value)) return gap("collection-role-mismatch")
  } else if (!locks.some(lock => lock.modelId === role.modelId)) return
  const { modelId, foreignKeyId, parentModelId, parentKeyId } = role
  const moduleId = models.get(modelId)?.origin.moduleId
  if (!moduleId || modelId === parentModelId || data.moduleId !== moduleId ||
    models.get(parentModelId)?.origin.moduleId !== moduleId || data.foreignKeyId !== foreignKeyId ||
    data.parentModelId !== parentModelId || data.parentKeyId !== parentKeyId) return gap("collection-role-mismatch")

  const { operationIds, newWritesProtected, existingScopesValidated, differences } = data
  if (!Array.isArray(operationIds) || operationIds.length !== writers.length) return gap("collection-writers-mismatch")
  const ids = new Set(operationIds)
  if (writers.some(lock => !ids.has(lock.operationId))) return gap("collection-writers-mismatch")
  const saves = writers.filter(lock => lock.memberFieldId)
  const selected = saves[0]
  if (selected && data.save === undefined) return gap("collection-save-missing")
  if (data.save !== undefined) {
    if (!selected || saves.length !== 1 || !data.save || typeof data.save !== "object" || Array.isArray(data.save)) {
      return gap("collection-save-mismatch")
    }
    const save = record(data.save)
    if (Object.keys(save).length !== 3 || save.operationId !== selected.operationId ||
      save.lockId !== selected.lockId || save.memberFieldId !== selected.memberFieldId) return gap("collection-save-mismatch")
  }
  if (typeof newWritesProtected !== "boolean" || typeof existingScopesValidated !== "boolean" ||
    !Array.isArray(differences) || !differences.every((value): value is string => typeof value === "string" && !!value.trim())) {
    return gap("invalid-collection-evidence")
  }
  return { moduleId, modelId, foreignKeyId, parentModelId, parentKeyId,
    ...(selected && { save: { operationId: selected.operationId, lockId: selected.lockId, memberFieldId: selected.memberFieldId } }),
    operationIds: writers.map(lock => lock.operationId), newWritesProtected, existingScopesValidated, differences }
}

/** 报告只说明核对快照。即使同一构建、同一个库，也不能借另一次核对为本次请求背书。 */
export function protection(
  buildId: string, targetDigest: string | undefined, verificationId: string,
  report: Record<string, unknown> | null | undefined, dependencies: readonly Model[],
  request?: Request | { operationId: string; sample: true } | ModelQuery,
  declaredLocks: ReadonlyMap<string, LockScope> = new Map(),
) {
  if (report === undefined) return gap("report-not-found")
  if (report === null) return gap("conflicting-report")
  if (report.verificationId !== verificationId || report.buildId !== buildId) return gap("report-mismatch")
  if (!targetDigest) return gap("target-required")
  if (report.targetDigest !== targetDigest) return gap("target-mismatch")

  const pending = new Map(dependencies.map(model => [model.origin.id, model]))
  const lockGap = lockApprovalGap(declaredLocks, report.deleteLocks)
  const selectedLocks: LockScope[] = []
  // 报告须覆盖全部根声明。字段反查只展示该角色，并核实外键和父主键两侧的结构。
  if (!lockGap && request) {
    for (const lock of declaredLocks.values()) {
      if ("root" in request) {
        const { modelId, fieldId } = request.root
        const child = modelId === lock.modelId && (fieldId === undefined || fieldId === lock.foreignKeyId)
        const parent = modelId === lock.parentModelId && (fieldId === undefined || fieldId === lock.parentKeyId)
        if (!child && !parent) continue
        const other = request.models.get(child ? lock.parentModelId : lock.modelId)
        if (!other) return gap("model-not-verified")
        pending.set(other.origin.id, other)
      } else if (request.operationId !== lock.operationId) continue
      selectedLocks.push(lock)
    }
  }
  const deleteLocks = selectedLocks.filter(lock => !lock.memberFieldId)
  const read = request && "collection" in request ? request : undefined
  const collection = lockGap ? undefined
    : collectionEvidence(report.collectionVersion, selectedLocks, declaredLocks, pending, read?.collection)
  const models = []
  const seen = new Set<string>()
  let missingUnique = false
  let inconsistent = false
  for (const raw of list(report.models)) {
    const item = record(raw)
    const modelId = text(item.modelId)
    if (seen.has(modelId)) return gap("duplicate-model")
    seen.add(modelId)
    const model = pending.get(modelId)
    if (!model) continue
    pending.delete(modelId)
    const fields = record(item.fields)
    if (model.origin.table !== item.table || Object.keys(fields).length !== model.fields.size) {
      return gap("table-mismatch")
    }
    for (const field of model.fields.values()) {
      if (fields[field.id] !== field.column) return gap("column-mismatch")
    }
    const newWritesProtected = flag(item.newWritesProtected)
    const existingRowsValidated = flag(item.existingRowsValidated)
    const differences = list(item.differences).map(text)
    const indexDifferences = item.indexDifferences === undefined ? undefined : list(item.indexDifferences).map(text)
    const unique = keyEvidence(item.unique, "unique", model.keyGroups, model.byId)
    const hasPredicate = model.keyGroups.some(group => group.kind === "partialUnique")
    const partialUnique = partialEvidence(item.partialUnique, model.keyGroups, model.byId)
    const indexes = keyEvidence(item.indexes, "index", model.keyGroups, model.byId)
    // 普通索引只影响访问成本。无条件与条件唯一分开比对，不得相互替代。
    if (newWritesProtected && existingRowsValidated && differences.length) inconsistent = true
    for (const [evidence, required] of [[unique, model.keyGroups.length > 0], [partialUnique, hasPredicate]] as const) {
      if (evidence.kind === "gap") {
        if (required || evidence.reason === "invalid-key-evidence") missingUnique = true
      } else if ((newWritesProtected || existingRowsValidated) && (evidence.unconfirmed.length || evidence.additional.length)) {
        inconsistent = true
      }
    }
    models.push({ modelId, table: model.origin.table, newWritesProtected, existingRowsValidated, differences,
      unique, ...(hasPredicate || item.partialUnique !== undefined ? { partialUnique } : {}),
      indexes, ...(indexDifferences && { indexDifferences }) })
  }
  if (pending.size) return gap("model-not-verified")
  const snapshot = {
    kind: "verification" as const, verificationId, targetDigest,
    checkedAt: text(report.checkedAt), snapshot: text(report.snapshot), models,
    ...(deleteLocks.length && { deleteLocks }),
    ...(collection && !("kind" in collection) && { collectionVersion: collection }),
  }
  // 保留原报告中的声明和逐组比对，缺证或矛盾时不发出准入结论。
  if (inconsistent) return { ...snapshot, ...gap("inconsistent-protection") }
  if (missingUnique) return { ...snapshot, ...gap("unique-evidence-missing") }
  if (lockGap) return { ...snapshot, ...gap(lockGap) }
  if (collection) {
    if ("kind" in collection) return { ...snapshot, ...collection }
    // 运行时先核实关系两端和新写保护，再核对存量父项与版本范围。
    const unsafeEnd = models.some(model =>
      (model.modelId === collection.modelId || model.modelId === collection.parentModelId) &&
      (!model.newWritesProtected || !model.existingRowsValidated))
    if (collection.newWritesProtected && unsafeEnd ||
      collection.existingScopesValidated && (!collection.newWritesProtected || collection.differences.length)) {
      return { ...snapshot, ...gap("inconsistent-collection-protection") }
    }
    if (!collection.existingScopesValidated) {
      if (!Array.isArray(report.blockedOperations)) return { ...snapshot, ...gap("invalid-collection-evidence") }
      const blocked = new Set(report.blockedOperations)
      if (collection.operationIds.some(id => !blocked.has(id)) || read && !blocked.has(read.operationId)) {
        return { ...snapshot, ...gap("collection-admission-conflict") }
      }
    }
  }
  if (!request || "root" in request) return { ...snapshot, admission: "snapshot-only" as const }

  const blocked = list(report.blockedOperations).includes(request.operationId)
  const unsafe = models.some(model => !model.newWritesProtected || !model.existingRowsValidated)
  if ("sample" in request) {
    if (blocked || unsafe) return { ...snapshot, ...gap("admission-conflict") }
    return { ...snapshot, admission: "snapshot-only" as const }
  }
  const contradictsReport = request.verificationAllowed !== undefined && request.verificationAllowed !== !blocked
  if (unsafe && !blocked || blocked && request.sqlCount > 0 || contradictsReport) {
    return { ...snapshot, ...gap("admission-conflict") }
  }
  // 只有核对标识的历史记录不能单凭正常报告证明当时获准。
  const admission = blocked ? "blocked" : request.sqlCount > 0 ? "executed"
    : request.verificationAllowed ? "allowed" : "unconfirmed"
  return { ...snapshot, admission }
}
