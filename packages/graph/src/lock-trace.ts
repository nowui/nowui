import type { deleteLock } from "./command.js"
import type { ApiUse } from "./operation.js"
import type { statement } from "./trace.js"

type Observed = ReturnType<typeof statement>
type Lock = ReturnType<typeof deleteLock>

function gap(reason: string) {
  return { kind: "gap" as const, reason }
}

function distinct(raw: unknown, size: number): raw is number[] {
  return Array.isArray(raw) && raw.length <= size && raw.every(i => Number.isSafeInteger(i) && i >= 0 && i < size) &&
    new Set(raw).size === raw.length
}

// 每项只能属于一个资源。资源按首次出现编号，组内保留原下标升序，与数据库的取锁顺序无关。
function resources(raw: unknown, size: number) {
  if (!Array.isArray(raw) || !raw.length || raw.length > size) return
  const groups: number[][] = []
  const byInput = new Map<number, number>()
  let first = -1
  for (const group of raw) {
    if (!Array.isArray(group) || !group.length || group.length > size - byInput.size) return
    let last = -1
    for (const index of group) {
      if (!Number.isSafeInteger(index) || index <= last || index >= size || byInput.has(index)) return
      byInput.set(index, groups.length)
      last = index
    }
    if (group[0] <= first) return
    first = group[0]
    groups.push(group)
  }
  if (byInput.size === size) return { groups, byInput }
}

function complete(step: Observed, size: number) {
  return step.rowCount === size && step.matchedIndexes.length === size
}

/** 初查、父资源取锁、锁后条件删除分别取证。只有第三条是实际写入。 */
export function lockStages(lock: Lock, uses: ApiUse[], size: number, outcome: string, statements: Observed[],
  resourceInputIndexes: unknown, acquiredResourceIndexes: unknown) {
  const [check, acquire, deletion] = statements
  if (check?.kind === "delete") return gap("lock-evidence-unavailable")
  if (statements.length > 3 || check && check.kind !== "lockCheck" ||
    acquire && acquire.kind !== "lockAcquire" || deletion && deletion.kind !== "delete") {
    return gap(acquire?.kind === "delete" ? "lock-stage-missing" : "lock-stage-mismatch")
  }
  if (!deletion && (outcome === "committed" || outcome === "unknown")) return gap("lock-stage-missing")

  const columns = [...uses.map(use => use.field.name), lock.foreignKey.field.name]
  const paths = [...uses.map(use => use.path), "action.lock.foreignKey"]
  for (const step of [check, deletion]) {
    if (!step) continue
    if (step.columns.length !== columns.length || step.columns.some((name, i) => name !== columns[i]) ||
      step.inputIndexes.length !== size || step.inputIndexes.some((n, i) => n !== i) ||
      !distinct(step.matchedIndexes, size) ||
      step.rowCount !== null && (step.rowCount < step.matchedIndexes.length || step.rowCount > size)) {
      return gap("lock-row-mismatch")
    }
    if (step.parameterCount !== null && step.parameterCount !== 3 ||
      step.bindingElementCount !== null && step.bindingElementCount !== size * 3) return gap("lock-binding-mismatch")
  }
  if (deletion && (outcome === "committed" || outcome === "unknown") && !complete(deletion, size)) {
    return gap("incomplete-commit")
  }

  const stages = []
  if (check) stages.push({ ...check, paths, callSpan: lock.callSpan })
  let mapping: ReturnType<typeof resources>
  let acquired: number[] | null = null
  if (acquire) {
    if (!check || !complete(check, size)) return gap("lock-check-incomplete")
    if (acquire.columns.length !== 1 || acquire.columns[0] !== lock.key.field.name ||
      acquire.inputIndexes.length || acquire.matchedIndexes.length) return gap("lock-parent-mismatch")
    if (resourceInputIndexes === undefined) return gap("lock-resources-unrecorded")
    mapping = resources(resourceInputIndexes, size)
    if (!mapping) return gap("invalid-resource-groups")
    const count = mapping.groups.length
    if (acquire.parameterCount !== null && acquire.parameterCount !== 1 ||
      acquire.bindingElementCount !== null && acquire.bindingElementCount !== count) return gap("lock-binding-mismatch")
    if (acquire.rowCount !== null && acquire.rowCount > count) return gap("lock-acquisition-mismatch")
    if (acquiredResourceIndexes !== undefined) {
      if (!distinct(acquiredResourceIndexes, count) || acquiredResourceIndexes.length !== acquire.rowCount) {
        return gap("lock-acquisition-mismatch")
      }
      acquired = acquiredResourceIndexes
    }
    if (deletion && !acquired) return gap("lock-acquisition-unrecorded")
    if (deletion && acquired?.length !== count) return gap("lock-acquisition-incomplete")
    stages.push({ ...acquire, paths: ["action.lock.key"], callSpan: lock.callSpan,
      resourceInputIndexes: mapping.groups, acquiredResourceIndexes: acquired })
  }
  return {
    stages, paths,
    item(index: number) {
      const resourceIndex = mapping?.byInput.get(index) ?? null
      const confirmed = check?.matchedIndexes.includes(index)
      const completeCheck = check && check.rowCount === check.matchedIndexes.length
      return {
        lockId: lock.id,
        checkMatched: confirmed || completeCheck ? Boolean(confirmed) : null,
        resourceIndex, acquired: resourceIndex === null || !acquired ? null : acquired.includes(resourceIndex),
      }
    },
  }
}

export type LockStages = Exclude<ReturnType<typeof lockStages>, { kind: "gap" }>
