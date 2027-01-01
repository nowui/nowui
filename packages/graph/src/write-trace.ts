import type { creation } from "./creation.js"
import type { VariantBranch } from "./command.js"
import type { currencyCheck } from "./currency-trace.js"
import type { LockStages } from "./lock-trace.js"
import type { ApiUse, operation } from "./operation.js"

type Creation = ReturnType<typeof creation>["creation"]
export type RecordedBranch = VariantBranch & { uses: ApiUse[] }

/** 估算和执行只认原记录选中的分支。没有判别结果时保留未选状态。 */
export function recordedBranch(target: ReturnType<typeof operation>, index: unknown) {
  if (index === undefined) return
  if (!target.variant) return "unexpected-branch"
  if (typeof index !== "number" || !Number.isSafeInteger(index)) return "invalid-branch-index"
  const branch = target.variant.branches[index]
  if (!branch) return "invalid-branch-index"
  return { ...branch, uses: target.uses.filter(use => use.branchIndex === index) }
}

/** 路径表先列全部父项，再列各父项的原子项。只核对显式记录，不依赖 SQL 的返回顺序。 */
export function inputPaths(plan: Creation, total: number, raw: unknown) {
  if (!Array.isArray(raw) || raw.length !== total || total > plan.maxTotalItems) return null
  const paths: number[][] = []
  const sizes: number[] = []
  let lastParent = -1
  for (const path of raw) {
    if (!Array.isArray(path)) return null
    if (path.length === 1) {
      if (lastParent !== -1 || path[0] !== sizes.length) return null
      sizes.push(0)
    } else if (path.length === 2) {
      const [parent, child] = path
      if (!Number.isSafeInteger(parent) || parent < 0 || parent >= sizes.length ||
        parent < lastParent || child !== sizes[parent]) return null
      sizes[parent] = child + 1
      lastParent = parent
    } else return null
    paths.push([...path])
  }
  if (sizes.length < plan.parent.minItems || sizes.length > plan.parent.maxItems) return null
  if (sizes.some(size => size < plan.child.minItems || size > plan.child.maxItems)) return null
  return paths
}

/** 语句中的列是本组实际赋值的列。创建缺项采用模型默认值，更新缺项保持原值。 */
export function writeColumns(target: ReturnType<typeof operation>, kind: string, columns: string[], branch?: RecordedBranch) {
  const provided = new Set(columns)
  if (!columns.length || provided.size !== columns.length) return null
  if (kind === "update" && (target.origin.kind === "command" || branch)) {
    const writes = (branch?.uses ?? target.uses).filter(u => u.role === "write")
    const fields = writes.filter(u => provided.has(u.field.name))
    if (fields.length !== columns.length || fields.some((u, i) => u.field.name !== columns[i])) return null
    const omitted = writes.filter(u => !provided.has(u.field.name)).map(u => u.path)
    if (branch && omitted.length) return null
    return { paths: fields.map(u => u.path), omitted, execute: branch?.execute ?? target.origin.execute }
  }
  if (kind === "delete" && target.origin.kind === "delete" && !target.lock) {
    if (columns.length !== target.uses.length || target.uses.some((u, i) => u.field.name !== columns[i])) return null
    return { paths: target.uses.map(u => u.path), execute: target.origin.execute }
  }
  if (!("creation" in target) || kind !== "insertParent" && kind !== "insertChild") return null
  const part = kind === "insertParent" ? target.creation.parent : target.creation.child
  const paths: string[] = []
  const defaulted: string[] = []
  for (const use of target.uses) {
    if (use.insert !== kind) continue
    if (use.role === "createDefault") defaulted.push(use.path)
    else if (columns[paths.length] === use.field.name) paths.push(use.path)
    else if (use.input?.optional && "createDefault" in use.field) defaulted.push(use.path)
    else return null
  }
  if (paths.length !== columns.length) return null
  return { paths, defaulted, execute: part.execute }
}

interface Statement {
  inputIndexes: number[]
  matchedIndexes: number[]
  rowCount: number | null
  paths: string[]
  defaulted?: string[]
}

function match(statement: Statement, index: number) {
  if (statement.matchedIndexes.includes(index)) return true
  // 驱动可能未读完，或核对返回键时中断。此时剩余项是否命中未知。
  return statement.rowCount === statement.matchedIndexes.length ? false : null
}

/** 命中只说明本次语句已核对该项，最终效果取决于整个事务。 */
export function writeItem(
  path: readonly number[], total: number, paths: number[][] | undefined,
  statements: Statement[], outcome: string, uses: ApiUse[],
  preRead?: ReturnType<typeof currencyCheck>,
  locked?: LockStages, updateLock?: Statement,
) {
  const index = paths
    ? paths.findIndex(p => p.length === path.length && p.every((value, i) => value === path[i]))
    : path.length === 1 ? path[0]! : -1
  if (index < 0 || index >= total) return { kind: "gap" as const, reason: "input-not-found" }
  const statementIndex = statements.findIndex(s => s.inputIndexes.includes(index))
  const statement = statements[statementIndex]
  const origin = {
    inputIndex: index,
    ...(updateLock && { updateLock: { statementIndex: 0, matched: match(updateLock, index) } }),
    ...(locked && { lock: locked.item(index) }),
    ...(paths && path.length === 2 && { parentInputIndex: path[0] }),
    ...(uses.some(use => use.currencyRead) && { currencyCheck: preRead?.item(index) ?? null }),
  }
  if (!statement) return { kind: "not-executed" as const, ...origin }
  const fields = uses.filter(use => statement.paths.includes(use.path) || statement.defaulted?.includes(use.path))
    .map(use => ({
      path: use.path, fieldId: use.field.id,
      ...(use.permission && !statement.defaulted?.includes(use.path) && { permission: use.permission }),
      ...(use.keySource && { keySource: { fieldId: use.keySource.id, inputIndex: path[0]! } }),
      source: statement.defaulted?.includes(use.path) ? "create-default" : use.input ? "input"
        : use.keySource ? "derived-key" : "generated-key",
    }))
  return {
    kind: "write" as const, ...origin, statementIndex: statementIndex + (locked?.stages.length ?? (preRead || updateLock ? 1 : 0)), fields,
    matched: match(statement, index),
    effect: outcome === "committed" ? "committed" : outcome === "rolledBack" ? "rolledBack" : "unknown",
  }
}
