import type { collectionSave } from "./collection-save.js"
import type { statement } from "./trace.js"

type Target = ReturnType<typeof collectionSave>
type Statement = ReturnType<typeof statement>

function gap(reason: string) {
  return { kind: "gap" as const, reason }
}

// 删除下标属于按成员排序的原组，新增下标属于请求。两边都可从零开始。
function indexes(value: unknown, count: number): value is number[] {
  return Array.isArray(value) && value.length <= count &&
    value.every((n, i) => Number.isSafeInteger(n) && n >= 0 && n < count && (!i || n > value[i - 1]))
}

function source(target: Target, kind: string) {
  const { save, lock } = target
  switch (kind) {
    case "collectionParentLock": return { paths: ["action.key"], execute: lock.callSpan, slots: 1 }
    case "collectionVersionLock": return { paths: ["action.version"], execute: save.one, slots: 1 }
    case "collectionCurrent": return {
      paths: ["action.currentKey", "action.currentVersion", "action.member"], execute: save.list, slots: 2,
    }
    case "collectionDelete": return {
      paths: ["action.delete.key", "action.delete.version", "action.filter"], execute: save.delete.execute, slots: 3,
    }
    case "collectionInsert": return {
      paths: ["action.insert.source", "action.insert.target"], execute: save.insert.execute, slots: 3,
    }
  }
}

function declaredFailure(target: Target, code: unknown, outcome: string, rows: Statement[], count: number) {
  const { invalid, stale, unchanged } = target.save
  if (code === invalid.code && outcome === "rejected" && !rows.length) return invalid
  if (outcome !== "rolledBack") return
  if (code === stale.code && (rows.length === 1 && rows[0]!.rowCount === 0 ||
    rows.length === 2 && rows[1]!.rowCount === 1)) return stale
  if (code === unchanged.code && rows.length === 3 && rows[2]!.rowCount === count) return unchanged
}

// 两次等值比较分别在父键和成员读取中使用。版本锁本身没有第三个用户筛选条件。
function readConditions(target: Target, stage: number, indexes: unknown) {
  if (indexes === undefined) return gap("conditions-unrecorded")
  const index = stage === 0 ? 0 : stage === 2 ? 1 : undefined
  if (!Array.isArray(indexes) || (index === undefined ? indexes.length !== 0 :
    indexes.length !== 1 || indexes[0] !== index)) return gap("collection-condition-mismatch")
  const applied = []
  if (index !== undefined) {
    const { path, span } = target.uses.filter(use => use.role === "filter")[index]!
    applied.push({ index, path, span })
  }
  return { kind: "observed" as const, applied, skipped: [], missing: [], missingRequired: false }
}

/** 只按已观察的语句核对差集。版本锁的返回行数不能证明版本值或推进次数。 */
export function saveStages(target: Target, inputCount: number, outcome: string, declaredError: unknown,
  raw: Record<string, unknown>[], rows: Statement[], groupCount: number | null, protectionCheckCount: number | null) {
  const { maxItems } = target.save
  const expected = ["collectionParentLock", "collectionVersionLock", "collectionCurrent"]
  const current = rows[2]?.rowCount
  const finishing = outcome === "committed" || outcome === "unknown"
  if ((rows.length || declaredError !== undefined) && inputCount > maxItems) return gap("input-count-mismatch")
  if (rows.length > 5 || rows.some((row, i) => i < 3 && row.kind !== expected[i])) return gap("collection-stage-mismatch")
  const writes = Math.max(0, rows.length - 3)
  if (groupCount !== null && groupCount !== writes) return gap("group-count-mismatch")
  if (finishing && !writes) return gap("incomplete-commit")
  if (protectionCheckCount !== null && (protectionCheckCount > 1 || !writes && protectionCheckCount ||
    finishing && protectionCheckCount !== 1)) return gap("protection-count-mismatch")
  const stages = []
  let removed = 0
  let added = 0
  for (const [index, row] of rows.entries()) {
    const data = raw[index]!
    const { kind, columns, inputIndexes, matchedIndexes, parameterCount, bindingElementCount, rowCount } = row
    const deletion = kind === "collectionDelete"
    const insertion = kind === "collectionInsert"
    if (index >= 3 && !(deletion && index === 3 || insertion && index === rows.length - 1)) {
      return gap("collection-stage-mismatch")
    }
    const site = source(target, kind)
    if (!site || columns.length !== site.paths.length ||
      columns.some((column, i) => column !== target.uses.find(use => use.path === site.paths[i])?.field.name)) {
      return gap("collection-columns-mismatch")
    }
    const conditions = index < 3 ? readConditions(target, index, data.conditionIndexes) : undefined
    if (conditions?.kind === "gap" && conditions.reason !== "conditions-unrecorded") return conditions
    if (index >= 3 && data.conditionIndexes !== undefined || data.currencyChecks !== undefined ||
      data.resourceInputIndexes !== undefined || data.acquiredResourceIndexes !== undefined ||
      !deletion && (data.currentIndexes !== undefined || data.matchedCurrentIndexes !== undefined) ||
      !insertion && (inputIndexes.length || matchedIndexes.length)) return gap("collection-index-mismatch")

    const complete = index < rows.length - 1 || finishing || !!protectionCheckCount
    let elements = site.slots
    let original
    if (deletion || insertion) {
      const size = deletion ? current : inputCount
      const requested = deletion ? data.currentIndexes : inputIndexes
      const matched = deletion ? data.matchedCurrentIndexes : matchedIndexes
      if (size == null || !indexes(requested, size) || !requested.length) return gap("collection-index-mismatch")
      if (matched === undefined) {
        // 驱动没有完整取回删除结果时，不能将缺少命中记录改写为零命中。
        if (complete || rowCount !== null) return gap("current-matches-unrecorded")
      } else {
        const expected = new Set(requested)
        if (!indexes(matched, size) || matched.some(n => !expected.has(n))) return gap("collection-index-mismatch")
        if (rowCount !== null && (rowCount > requested.length || rowCount < matched.length)) return gap("row-count-mismatch")
        if (complete && (rowCount !== requested.length || matched.length !== requested.length)) return gap("incomplete-write")
      }
      elements = 2 * requested.length + 1
      if (deletion) {
        removed = requested.length
        original = { currentIndexes: requested, matchedCurrentIndexes: matched ?? null }
      } else added = requested.length
    } else if (index < 2) {
      if (rowCount !== null && rowCount > 1 || complete && rowCount !== 1) return gap("collection-lock-mismatch")
    } else if (rowCount !== null && rowCount > maxItems + 1 || complete && (rowCount === null || rowCount > maxItems)) {
      return gap("row-count-mismatch")
    }
    if (parameterCount !== null && parameterCount !== site.slots ||
      bindingElementCount !== null && bindingElementCount !== elements) return gap("collection-binding-mismatch")
    stages.push({ ...row, ...original, paths: site.paths, execute: site.execute, ...(conditions && { conditions }) })
  }
  // 同时核对保留下来的成员数，不借用户输入猜测任何一行的身份。
  if ((finishing || protectionCheckCount) && (current == null || current - removed !== inputCount - added)) {
    return gap("collection-difference-mismatch")
  }
  const failure = declaredFailure(target, declaredError, outcome, rows, inputCount)
  if (declaredError !== undefined && !failure) return gap("declared-error-mismatch")
  return { stages, ...(failure && { declaredError: failure.code, failure }) }
}
