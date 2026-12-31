import type { SourceSpan } from "@nowui/compiler"
import { list, location, record, text } from "./evidence.js"
import type { FieldOrigin } from "./operation.js"

const maxKeyColumns = 32

export interface KeyGroup {
  modelId: string
  kind: "unique" | "index"
  span: SourceSpan
  fields: { field: FieldOrigin; span: SourceSpan }[]
}

/** 同一核验报告可重复送达。只在比较副本时忽略组合之间的排列。 */
export function groupSet(name: string, value: unknown) {
  if ((name === "unique" || name === "indexes") && Array.isArray(value)) {
    return value.map(group => JSON.stringify(group)).sort()
  }
  return value
}

// 外层是集合。内部按列序比较，不能按字段名、目标模型或 UUID 排序。
export function keyGroups(value: Record<string, unknown>, modelId: string, fields: ReadonlyMap<string, FieldOrigin>,
  primaryId: string) {
  const result: KeyGroup[] = []
  // 主键和唯一组合已提供同一列序的索引。其他顺序及单独的反查列仍各自保留。
  const seen = new Set([JSON.stringify([primaryId])])
  for (const name of ["unique", "indexes"] as const) {
    if (value[name] === undefined) continue
    for (const raw of list(value[name])) {
      const group = record(raw)
      if (Object.keys(group).some(key => key !== "fields" && key !== "span")) {
        throw new Error("仅支持无条件的字段组合")
      }
      const columns = list(group.fields)
      if (!columns.length || columns.length > maxKeyColumns) throw new Error("字段组合须包含 1 至 32 列")
      const ids = new Set<string>()
      const members = columns.map(raw => {
        const member = record(raw)
        const id = text(member.fieldId)
        const field = fields.get(id)
        if (!field || field.kind === "version" || field.nullable || ids.has(id)) {
          throw new Error("组合成员须为本模型中不重复的非空持久字段")
        }
        ids.add(id)
        return { field, span: location(member.span) }
      })
      const key = JSON.stringify([...ids])
      if (seen.has(key)) throw new Error("主键、唯一组合和普通索引不能重复相同列序")
      seen.add(key)
      result.push({ modelId, kind: name === "unique" ? "unique" : "index", span: location(group.span), fields: members })
    }
  }
  return result
}

/** 仅比较同一类核验结果。未采集与查过但没有符合条件的组合分别返回。 */
export function keyEvidence(raw: unknown, kind: KeyGroup["kind"], groups: readonly KeyGroup[],
  fields: ReadonlyMap<string, FieldOrigin>) {
  if (raw === undefined) return { kind: "gap" as const, reason: "key-groups-unrecorded" }
  const invalid = { kind: "gap" as const, reason: "invalid-key-evidence" }
  if (!Array.isArray(raw)) return invalid
  const actual = new Map<string, string[]>()
  for (const ids of raw) {
    if (!Array.isArray(ids) || !ids.length || ids.length > maxKeyColumns || ids.length > fields.size) return invalid
    const members = new Set<string>()
    for (const id of ids) {
      const field = fields.get(id)
      if (!field || field.kind === "version" || field.nullable || members.has(id)) return invalid
      members.add(id)
    }
    const key = JSON.stringify(ids)
    if (actual.has(key)) return invalid
    actual.set(key, ids)
  }
  const matched: string[][] = []
  const unconfirmed: string[][] = []
  for (const group of groups) {
    if (group.kind !== kind) continue
    const ids = group.fields.map(member => member.field.id)
    if (actual.delete(JSON.stringify(ids))) matched.push(ids)
    else unconfirmed.push(ids)
  }
  const additional = [...actual.keys()].sort().map(key => actual.get(key)!)
  return { kind: "checked" as const, matched, unconfirmed, additional }
}
