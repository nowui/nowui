import { isPrecondition } from "./command.js"
import { count, list, record, text } from "./evidence.js"
import type { ApiUse, operation } from "./operation.js"
import type { statement } from "./trace.js"
import type { RecordedBranch } from "./write-trace.js"

export interface CurrencyCheck {
  inputIndex: number
  currencyFieldId: string
  columns: string[]
  paths: string[]
  state: "retained" | "same" | "changed" | "incomplete"
}

// 预读由本组实际赋值决定，未提供的可选金额不会让普通列更新也需要预读。
export function requiresCurrencyCheck(uses: ApiUse[], paths: string[]) {
  return uses.some(use => use.currencyRead && paths.includes(use.path))
}

function ordered(indexes: number[], total: number) {
  return indexes.every((index, i) => index < total && (!i || index > indexes[i - 1]!))
}

// columns 是本项在这一币种下提交的列，尚不能证明 UPDATE 已发出。
function checkColumns(raw: unknown, uses: ApiUse[], amounts: number): CurrencyCheck | undefined {
  const item = record(raw)
  const inputIndex = count(item.inputIndex)
  const currencyFieldId = text(item.currencyFieldId)
  const columns = list(item.columns).map(text)
  const { state } = item
  const fields = uses.filter(use => use.currencyRead?.field.id === currencyFieldId && columns.includes(use.field.name))
  if (!columns.length || fields.length !== columns.length || fields.some((u, i) => u.field.name !== columns[i])) return
  const currencySupplied = fields.some(use => use.field.id === currencyFieldId)
  if (state !== "retained" && state !== "same" && state !== "changed" && state !== "incomplete") return
  if (state === "retained" ? currencySupplied : !currencySupplied) return
  const allAmounts = fields.length === amounts + 1
  if (state === "changed" && !allAmounts || state === "incomplete" && allAmounts) return
  return { inputIndex, currencyFieldId, columns, paths: fields.map(use => use.path), state }
}

/** 一次集合预读单独按原下标核对。行键和旧版本命中、币种判断、后续更新各有自己的证据。 */
export function currencyCheck(target: ReturnType<typeof operation>, observed: ReturnType<typeof statement>,
  rawChecks: unknown, inputCount: number, stage: "estimate" | "beforeUpdate" | "checkOnly", branch?: RecordedBranch) {
  const { columns, inputIndexes, matchedIndexes, rowCount, parameterCount, bindingElementCount } = observed
  // 分支的唯一赋值为必填列。若要预读，必须核到该支全部原项，包括只做预读就回滚的情况。
  if (branch ? inputIndexes.length !== inputCount : target.origin.kind !== "command") return
  const uses = branch?.uses ?? target.uses
  const guards = uses.filter(use => use.role === "key" || use.role === "version")
  if (guards.length !== 2 || guards.some((u, i) => u.field.name !== columns[i])) return
  if (guards[0]?.field.kind !== "primaryKey" || guards[1]?.field.kind !== "version") return
  if (!inputIndexes.length || !ordered(inputIndexes, inputCount) || !ordered(matchedIndexes, inputCount)) return
  const requested = new Set(inputIndexes)
  if (matchedIndexes.some(index => !requested.has(index))) return
  const state = uses.some(isPrecondition) ? 1 : 0
  if (parameterCount !== null && parameterCount !== 2 + state ||
    bindingElementCount !== null && bindingElementCount !== inputIndexes.length * 2 + state) return
  if (rowCount !== null && (rowCount < matchedIndexes.length || rowCount > inputIndexes.length)) return
  if (stage === "beforeUpdate" && matchedIndexes.length !== inputIndexes.length) return
  if (stage === "estimate" && (rawChecks !== undefined || matchedIndexes.length || rowCount !== null)) return

  const reads = new Map<string, NonNullable<ApiUse["currencyRead"]>>()
  for (const name of columns.slice(2)) {
    const read = uses.find(use => use.currencyRead?.field.name === name)?.currencyRead
    if (!read || reads.has(read.field.id)) return
    reads.set(read.field.id, read)
  }
  if (!reads.size) return
  const matched = new Set(matchedIndexes)
  const byInput = new Map<number, Map<string, CurrencyCheck>>()
  const currencyChecks: CurrencyCheck[] | null = rawChecks === undefined ? null : []
  if (currencyChecks) {
    if (!Array.isArray(rawChecks) || rawChecks.length > matched.size * reads.size) return
    for (const raw of rawChecks) {
      const read = reads.get(text(record(raw).currencyFieldId))
      if (!read) return
      const check = checkColumns(raw, uses, read.amountCount)
      if (!check || !matched.has(check.inputIndex) || stage === "beforeUpdate" && check.state === "incomplete") return
      const checks = byInput.get(check.inputIndex) ?? new Map<string, CurrencyCheck>()
      if (checks.has(check.currencyFieldId)) return
      checks.set(check.currencyFieldId, check)
      byInput.set(check.inputIndex, checks)
      currencyChecks.push(check)
    }
  }
  return {
    statement: { ...observed, paths: guards.map(use => use.path), reads: [...reads.values()],
      ...(stage !== "estimate" && { currencyChecks }), execute: branch?.execute ?? target.origin.execute },
    agrees(index: number, paths: string[]) {
      const checks = byInput.get(index)
      let requiresRead = false
      for (const use of uses) {
        if (!use.currencyRead) continue
        const id = use.currencyRead.field.id
        const written = paths.includes(use.path)
        if (written && !reads.has(id)) return false
        if (written) requiresRead = true
        const check = checks?.get(id)
        if (check && check.paths.includes(use.path) !== written) return false
      }
      return requested.has(index) === requiresRead
    },
    item(index: number) {
      if (!requested.has(index)) return null
      const checks = byInput.get(index)
      const hit = matched.has(index) ? true : rowCount === matched.size ? false : null
      // 明确未命中且运行时交付了检查清单时，才可确认本项没有币种判断。
      return {
        statementIndex: 0, matched: hit,
        currencyChecks: checks ? [...checks.values()] : hit === false && currencyChecks ? [] : null,
      }
    },
  }
}
