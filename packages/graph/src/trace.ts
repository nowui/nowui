import type { ApiUse, operation } from "./operation.js"
import { count, list, record, text } from "./evidence.js"

/** 只保留本次要查的记录。重复投递只取一次，同一身份内容冲突则停止归因。 */
export function collectRecords(key: "traceId" | "verificationId", ids: Set<string>, records: Iterable<unknown>) {
  const found = new Map<string, Record<string, unknown> | null>()
  if (!ids.size) return found
  for (const raw of records) {
    const trace = record(raw)
    const id = text(trace[key])
    if (!ids.has(id)) continue
    const previous = found.get(id)
    if (previous === undefined) found.set(id, trace)
    else if (previous && JSON.stringify(previous) !== JSON.stringify(trace)) found.set(id, null)
  }
  return found
}

function gap(reason: string) {
  return { kind: "gap" as const, reason }
}

// 只有实测的零才是零。流未读完时不能从命中下标或最终交付条数倒推返回行数。
function measured(value: unknown) {
  return value == null ? null : count(value)
}

// 旧记录可能只有核对标识。只保留记录明确陈述的状态，不能从请求结果补推。
function verification(trace: Record<string, unknown>, issued: boolean) {
  const { verificationStatus, verificationId, verificationAllowed } = trace
  const hasId = typeof verificationId === "string" && verificationId.trim() !== ""
  if (verificationStatus === undefined && verificationAllowed === undefined) {
    if (verificationId === undefined || hasId) return { verificationId: verificationId ?? null }
  }
  if (verificationStatus === "notReached" || verificationStatus === "unavailable") {
    if (!issued && verificationId === undefined && verificationAllowed === undefined) {
      return { verificationStatus, verificationId: null }
    }
  }
  if (verificationStatus === "checked" && hasId && typeof verificationAllowed === "boolean") {
    if (verificationAllowed || !issued) return { verificationStatus, verificationId, verificationAllowed }
  }
  return null
}

function conditions(filters: ApiUse[], indexes: unknown, grouped: boolean) {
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
  for (const [index, { path, span }] of filters.entries()) {
    if (used.has(index)) applied.push({ index, path, span })
    else skipped.push({ index, path, span })
  }
  return { kind: "observed" as const, applied, skipped, missingRequired: grouped && skipped.length > 0 }
}

/** SQL 次数仅取自运行时记录。命中项按原下标关联，事务终态单独返回。 */
export function execution(target: ReturnType<typeof operation>, buildId: string, trace: Record<string, unknown> | null | undefined) {
  if (trace === undefined) return gap("trace-not-found")
  if (trace === null) return gap("conflicting-trace")
  if (trace.buildId !== buildId || trace.operationId !== target.origin.id) return gap("trace-mismatch")
  const outcome = text(trace.outcome)
  const inputCount = count(trace.inputCount)
  const sqlCount = count(trace.sqlCount)
  const statements = list(trace.statements)
  if (statements.length !== sqlCount) return gap("sql-count-mismatch")
  const driverCallCount = measured(trace.driverCallCount)
  const check = verification(trace, sqlCount > 0 || (driverCallCount ?? 0) > 0)
  if (!check) return gap("verification-conflict")

  const query = target.origin.kind !== "command"
  const grouped = "grouped" in target ? target.grouped : undefined
  const outcomes = query ? ["read", "rejected", "failed"] : ["committed", "rolledBack", "unknown", "rejected", "failed"]
  if (!outcomes.includes(outcome)) return gap("outcome-mismatch")
  if (outcome === "rejected" && sqlCount !== 0) return gap("unexpected-sql")
  if (query && sqlCount > (grouped ? 3 : 1)) return { ...gap("unexpected-read-count"), sqlCount }
  if (query && outcome === "read" && (inputCount !== 1 || sqlCount !== 1 && !(grouped && sqlCount === 3))) {
    return { ...gap("incomplete-read"), sqlCount }
  }
  if (target.batch && sqlCount && (inputCount < target.batch.minItems || inputCount > target.batch.maxItems)) {
    return gap("input-count-mismatch")
  }

  const filters = target.uses.filter(use => use.role === "filter")
  const writes = new Map(target.uses.filter(use => use.role === "write").map(use => [use.field.name, use.path]))
  const seen = new Set<number>()
  const matched = new Set<number>()
  const linked = []
  for (const [index, raw] of statements.entries()) {
    const statement = record(raw)
    const kind = text(statement.kind)
    const columns = list(statement.columns).map(text)
    const inputIndexes = list(statement.inputIndexes).map(count)
    const matchedIndexes = list(statement.matchedIndexes).map(count)
    const paths: string[] = []
    const observed = {
      kind, columns, inputIndexes, matchedIndexes,
      parameterCount: measured(statement.parameterCount),
      bindingElementCount: measured(statement.bindingElementCount),
      rowCount: measured(statement.rowCount),
    }
    if (query) {
      const stage = grouped ? (["parentPage", "groupTotals", "groupPreview"] as const)[index] : undefined
      if (kind !== (stage ?? "page") || inputIndexes.length || matchedIndexes.length) {
        return gap("read-stage-mismatch")
      }
      const role = stage === "groupTotals" ? "aggregate" : "read"
      const selected = target.uses.filter(use => use.role === role && (!stage || use.stages?.includes(stage)))
      if (columns.length !== selected.length || columns.some((name, i) => name !== selected[i]?.field.name)) {
        return gap("projection-mismatch")
      }
      for (const use of selected) paths.push(use.path)
      const execute = grouped && stage === "groupTotals" ? grouped.aggregate.span
        : grouped && stage === "groupPreview" ? grouped.preview.span : target.origin.execute
      linked.push({
        ...observed, paths, execute,
        conditions: conditions(filters, statement.conditionIndexes, !!grouped),
      })
    } else {
      if (kind !== "update" || !columns.length || columns.length !== new Set(columns).size || !inputIndexes.length) {
        return gap("invalid-update")
      }
      for (const name of columns) {
        const path = writes.get(name)
        if (!path) return gap("assignment-not-found")
        paths.push(path)
      }
      const group = new Set(inputIndexes)
      for (const index of inputIndexes) {
        if (index >= inputCount || seen.has(index)) return gap("invalid-input-index")
        seen.add(index)
      }
      for (const index of matchedIndexes) {
        if (!group.has(index) || matched.has(index)) return gap("invalid-match")
        matched.add(index)
      }
      linked.push({ ...observed, paths })
    }
  }
  if (outcome === "committed" && (!inputCount || matched.size !== inputCount)) {
    return gap("incomplete-commit")
  }
  return {
    kind: "execution" as const, traceId: text(trace.traceId), outcome, inputCount,
    ...check, driverCallCount, groupCount: measured(trace.groupCount),
    resultCount: measured(trace.resultCount), responseBytes: measured(trace.responseBytes),
    sqlCount, sqlScope: "top-level-business-statements", statements: linked,
  }
}
