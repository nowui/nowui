import type { ApiUse } from "./api.js"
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

interface TraceTarget {
  origin: { id: string; kind: "query" | "command" }
  uses: ApiUse[]
  batch?: { minItems: number; maxItems: number }
}

/** SQL 次数仅取自运行时记录。命中项按原下标关联，事务终态单独返回。 */
export function execution(target: TraceTarget, buildId: string, trace: Record<string, unknown> | null | undefined) {
  if (trace === undefined) return gap("trace-not-found")
  if (trace === null) return gap("conflicting-trace")
  if (trace.buildId !== buildId || trace.operationId !== target.origin.id) return gap("trace-mismatch")
  const outcome = text(trace.outcome)
  const inputCount = count(trace.inputCount)
  const sqlCount = count(trace.sqlCount)
  const statements = list(trace.statements)
  if (statements.length !== sqlCount) return gap("sql-count-mismatch")

  const query = target.origin.kind === "query"
  const outcomes = query ? ["read", "rejected", "failed"] : ["committed", "rolledBack", "unknown", "rejected", "failed"]
  if (!outcomes.includes(outcome)) return gap("outcome-mismatch")
  if (outcome === "rejected" && sqlCount !== 0) return gap("unexpected-sql")
  if (query && (sqlCount > 1 || outcome === "read" && (sqlCount !== 1 || inputCount !== 1))) {
    return gap("incomplete-read")
  }
  if (target.batch && sqlCount && (inputCount < target.batch.minItems || inputCount > target.batch.maxItems)) {
    return gap("input-count-mismatch")
  }

  const selected = target.uses.filter(use => use.role === "read")
  const writes = new Map(target.uses.filter(use => use.role === "write").map(use => [use.field.name, use.path]))
  const seen = new Set<number>()
  const matched = new Set<number>()
  const linked = []
  for (const raw of statements) {
    const statement = record(raw)
    const kind = text(statement.kind)
    const columns = list(statement.columns).map(text)
    const inputIndexes = list(statement.inputIndexes).map(count)
    const matchedIndexes = list(statement.matchedIndexes).map(count)
    const paths: string[] = []
    if (query) {
      if (kind !== "page" || inputIndexes.length || matchedIndexes.length ||
        columns.length !== selected.length || columns.some((name, i) => name !== selected[i]?.field.name)) {
        return gap("projection-mismatch")
      }
      for (const use of selected) paths.push(use.path)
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
    }
    linked.push({ kind, columns, paths, inputIndexes, matchedIndexes })
  }
  if (outcome === "committed" && (!inputCount || matched.size !== inputCount)) {
    return gap("incomplete-commit")
  }
  return {
    kind: "execution" as const, traceId: text(trace.traceId), outcome, inputCount,
    verificationId: trace.verificationId === undefined ? null : text(trace.verificationId),
    sqlCount, sqlScope: "top-level-business-statements", statements: linked,
  }
}
