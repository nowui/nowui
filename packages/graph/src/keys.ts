import type { SourceSpan } from "@nowui/compiler"
import { count, list, location, publicName, record, text } from "./evidence.js"
import { spanKey } from "./locations.js"
import type { ApiUse, FieldOrigin, OperationOrigin, model } from "./operation.js"
import { isSystem } from "./system-fields.js"

const maxKeyColumns = 32

type Fields = ReadonlyMap<string, FieldOrigin>

export type KeyGroup = {
  modelId: string
  span: SourceSpan
  fields: { field: FieldOrigin; span: SourceSpan }[]
} & (
  | { kind: "unique" | "index" }
  | { kind: "partialUnique"; predicate: { kind: "isNull"; field: FieldOrigin; span: SourceSpan; fieldSpan: SourceSpan } }
)

/** 同一核验报告可重复送达。只在比较副本时忽略组合之间的排列。 */
export function groupSet(name: string, value: unknown) {
  if ((name === "unique" || name === "indexes" || name === "partialUnique" ||
    name === "deleteLocks" || name === "operationIds") && Array.isArray(value)) {
    return value.map(group => JSON.stringify(group)).sort()
  }
  return value
}

// 忽略未知条件会改变保护范围。计划中的位置和报告中的身份分别按原格式读取。
function hasOnly(value: unknown, names: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).every(key => names.includes(key))
}

// 计划和核验都只接受当前模型的可空持久字段。不能根据 SQL 文本或同名列推断条件。
function nullField(predicate: Record<string, unknown>, fields: Fields) {
  if (predicate.kind !== "isNull" || typeof predicate.fieldId !== "string") return
  const field = fields.get(predicate.fieldId)
  if (field?.nullable && field.kind !== "reference" && !isSystem(field)) return field
}

// 外层是集合。内部按列序比较，不能按字段名、目标模型或 UUID 排序。
export function keyGroups(value: Record<string, unknown>, modelId: string, fields: Fields, primaryId: string) {
  const result: KeyGroup[] = []
  // 同序的部分索引只覆盖满足条件的行，与整表索引分开去重。
  const seen = new Set([JSON.stringify([[primaryId], null])])
  for (const name of ["unique", "indexes"] as const) {
    if (value[name] === undefined) continue
    for (const group of list(value[name])) {
      if (!hasOnly(group, ["fields", "span", "predicate"])) {
        throw new Error("无法识别字段组合声明")
      }
      const columns = list(group.fields)
      if (!columns.length || columns.length > maxKeyColumns) throw new Error("字段组合须包含 1 至 32 列")
      const ids = new Set<string>()
      const members = columns.map(member => {
        if (!hasOnly(member, ["fieldId", "span"])) throw new Error("无法识别组合成员")
        const id = text(member.fieldId)
        const field = fields.get(id)
        if (!field || isSystem(field) || field.nullable || ids.has(id)) {
          throw new Error("组合成员须为本模型中不重复的非空持久字段")
        }
        ids.add(id)
        return { field, span: location(member.span) }
      })
      const source = { modelId, span: location(group.span), fields: members }
      let condition: FieldOrigin | undefined
      if (group.predicate !== undefined) {
        const predicate = record(group.predicate)
        condition = nullField(predicate, fields)
        if (name !== "unique" || !condition || !hasOnly(predicate, ["kind", "fieldId", "span", "fieldSpan"])) {
          throw new Error("条件唯一的判空须指向本模型的可空持久字段，暂不支持可空外键")
        }
        result.push({ ...source, kind: "partialUnique", predicate: {
          kind: "isNull", field: condition, span: location(predicate.span), fieldSpan: location(predicate.fieldSpan),
        } })
      } else {
        result.push({ ...source, kind: name === "unique" ? "unique" : "index" })
      }
      const key = JSON.stringify([[...ids], condition?.id ?? null])
      if (seen.has(key)) throw new Error("同一条件下主键、唯一组合和普通索引不能重复相同列序")
      seen.add(key)
    }
  }
  return result
}

function keyIds(raw: unknown, fields: Fields): string[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > maxKeyColumns || raw.length > fields.size) return
  const members = new Set<string>()
  for (const id of raw) {
    const field = fields.get(id)
    if (!field || isSystem(field) || field.nullable || members.has(id)) return
    members.add(id)
  }
  return raw
}

export function inside(raw: unknown, parent: SourceSpan) {
  const span = location(raw)
  if (span.file !== parent.file || span.start < parent.start || span.end > parent.end || span.start >= span.end) {
    throw new Error("读取位置不在所属表达式内")
  }
  return span
}

// 声明键序与源码先后无关。只比较同一层的区间，字段访问本就位于等值表达式内。
export function addDistinctSpan(seen: SourceSpan[], span: SourceSpan) {
  if (seen.some(other => other.file === span.file && span.start < other.end && other.start < span.end)) {
    throw new Error("读取的不同条件或声明不能共用或重叠源码位置")
  }
  seen.push(span)
}

// 一次 some 的所有等值比较均属于同一数组项，不拆成各列独立的键集。
function tupleInput(bound: Record<string, unknown>, whereSpan: SourceSpan) {
  const items = publicName(bound.items)
  const itemsSpan = inside(bound.itemsSpan, whereSpan)
  const minItems = count(bound.minItems)
  const maxItems = count(bound.maxItems)
  if (itemsSpan.start !== whereSpan.start || minItems > maxItems || !maxItems || maxItems > 100) {
    throw new Error("复合键集合的输入位置或项数边界不符")
  }
  return { items, itemsSpan, minItems, maxItems }
}

/** 先以本模型的完整键和适用条件证明唯一，再核对声明列序和原行。普通索引不能作为依据。 */
export function uniqueBound(bound: Record<string, unknown>, base: ReturnType<typeof model>, uses: ApiUse[],
  origin: OperationOrigin, response?: SourceSpan) {
  const set = bound.kind === "uniqueSet"
  const allowed = set ? ["items", "itemsSpan", "minItems", "maxItems"] : ["predicate"]
  if (!hasOnly(bound, ["kind", "keys", "groupSpan", "whereSpan", ...allowed])) {
    throw new Error("唯一读取包含未核准的条件")
  }
  const keys = list(bound.keys)
  if (keys.length < (set ? 2 : 1) || keys.length > maxKeyColumns) throw new Error("唯一读取须覆盖完整唯一键")
  const ids = keyIds(keys.map(key => record(key).fieldId), base.byId)
  if (!ids) throw new Error("唯一读取的键须为本模型不重复的非空字段")
  const predicate = bound.predicate === undefined ? undefined : record(bound.predicate)
  const condition = predicate && nullField(predicate, base.byId)
  if (predicate && (!condition || condition.kind === "decimal" || condition.kind === "currency" ||
    !hasOnly(predicate, ["kind", "fieldId", "span", "fieldSpan"]))) {
    throw new Error("唯一读取须明确判断本模型的可空字段为空")
  }
  // where 内的比较允许换序，不能借声明位置从多组相同条件中挑一个。
  const matches = base.keyGroups.filter(group => {
    if (group.kind === "index" || group.fields.length !== keys.length) return false
    if ((group.kind === "partialUnique" ? group.predicate.field : undefined) !== condition) return false
    return group.fields.every(member => ids.includes(member.field.id))
  })
  const [group] = matches
  if (!group || matches.length !== 1 || spanKey(group.span) !== spanKey(location(bound.groupSpan))) {
    throw new Error("唯一读取无法定位唯一适用的模型声明")
  }
  const whereSpan = location(bound.whereSpan)
  if (whereSpan.file !== origin.span.file || whereSpan.file !== origin.execute.file ||
    whereSpan.start < origin.span.end || whereSpan.end > origin.execute.start) {
    throw new Error("唯一读取的条件须位于本次操作声明与执行点之间")
  }
  const tuple = set ? tupleInput(bound, whereSpan) : undefined
  const comparisons: SourceSpan[] = []
  // 模型唯一组、请求字段和非空响应属性是不同的声明。即使在同一文件，也不能相互借用。
  const sources = [group.span]
  if (response) addDistinctSpan(sources, response)
  for (const [index, { field }] of group.fields.entries()) {
    const key = record(keys[index])
    if (!hasOnly(key, ["fieldId", "input", "span", "fieldSpan", "inputSpan", "sourceSpan"]) ||
      field.kind !== "reference" || !field.targetKey || field.id !== key.fieldId || field.name !== key.input) {
      throw new Error("唯一读取须按声明顺序逐项匹配同名必填外键")
    }
    const span = inside(key.span, whereSpan)
    const reference = inside(key.fieldSpan, span)
    const input = { name: field.name, optional: false, span: inside(key.inputSpan, span),
      sourceSpan: location(key.sourceSpan), ...(tuple && { items: tuple.items }) }
    if (reference.start !== span.start || input.span.end !== span.end || reference.end >= input.span.start ||
      tuple && (tuple.itemsSpan.end >= span.start || span.end >= whereSpan.end)) {
      throw new Error("唯一读取的字段与输入位置不符")
    }
    addDistinctSpan(comparisons, span)
    addDistinctSpan(sources, input.sourceSpan)
    uses.push({ role: "filter", permission: "filter", operator: "equal",
      path: `action.bound.keys[${index}]`, field, span, reference, input })
  }
  if (predicate && condition) {
    const span = inside(predicate.span, whereSpan)
    const reference = inside(predicate.fieldSpan, span)
    if (reference.start !== span.start || reference.end >= span.end) throw new Error("唯一读取的判空字段位置不符")
    addDistinctSpan(comparisons, span)
    uses.push({ role: "filter", permission: "filter", operator: "isNull", path: "action.bound.predicate",
      field: condition, span, reference })
  }
  if (sources.some(s => s.start >= s.end || s.file === origin.span.file && s.end > origin.span.start)) {
    throw new Error("唯一读取的键组、请求和响应字段在同文件时须先于操作声明")
  }
  // one 的首尾必须由实际比较覆盖，允许判空或任一等值写在最前面。some 外层另有数组访问和调用。
  if (!set && (!comparisons.some(s => s.start === whereSpan.start) || !comparisons.some(s => s.end === whereSpan.end))) {
    throw new Error("唯一读取的判空与等值比较须覆盖整段筛选条件")
  }
  const source = { group, whereSpan, rowKey: base.key }
  return tuple ? { kind: "uniqueSet" as const, ...source, ...tuple } : { kind: "uniqueOne" as const, ...source }
}

/** 仅比较同一类核验结果。未采集与查过但没有符合条件的组合分别返回。 */
function compare<T>(raw: unknown, declared: T[], read: (group: unknown) => T | undefined) {
  if (raw === undefined) return { kind: "gap" as const, reason: "key-groups-unrecorded" }
  const invalid = { kind: "gap" as const, reason: "invalid-key-evidence" }
  if (!Array.isArray(raw)) return invalid
  const actual = new Map<string, T>()
  for (const item of raw) {
    const group = read(item)
    if (group === undefined) return invalid
    const key = JSON.stringify(group)
    if (actual.has(key)) return invalid
    actual.set(key, group)
  }
  const matched: T[] = []
  const unconfirmed: T[] = []
  for (const group of declared) {
    if (actual.delete(JSON.stringify(group))) matched.push(group)
    else unconfirmed.push(group)
  }
  const additional = [...actual.keys()].sort().map(key => actual.get(key)!)
  return { kind: "checked" as const, matched, unconfirmed, additional }
}

function memberIds(group: KeyGroup) {
  return group.fields.map(member => member.field.id)
}

export function keyEvidence(raw: unknown, kind: "unique" | "index", groups: readonly KeyGroup[], fields: Fields) {
  const declared = groups.filter(group => group.kind === kind).map(memberIds)
  return compare(raw, declared, ids => keyIds(ids, fields))
}

export function partialEvidence(raw: unknown, groups: readonly KeyGroup[], fields: Fields) {
  const declared = groups.filter(group => group.kind === "partialUnique").map(group => ({
    fields: memberIds(group), predicate: { kind: group.predicate.kind, fieldId: group.predicate.field.id },
  }))
  return compare(raw, declared, group => {
    if (!hasOnly(group, ["fields", "predicate"]) || !hasOnly(group.predicate, ["kind", "fieldId"])) return
    const ids = keyIds(group.fields, fields)
    const field = nullField(group.predicate, fields)
    if (!ids || !field) return
    return { fields: ids, predicate: { kind: "isNull" as const, fieldId: field.id } }
  })
}
