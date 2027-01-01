import type { Declaration, SourceSpan } from "@nowui/compiler"
import { spanKey } from "./locations.js"
import type { FieldOrigin } from "./operation.js"

const columns = [
  { kind: "version", column: "version", valueKind: "int64" },
  { kind: "createdAt", column: "created_at", valueKind: "instant" },
  { kind: "updatedAt", column: "updated_at", valueKind: "instant" },
] as const

export function isSystem(field: FieldOrigin) {
  return columns.some(item => item.kind === field.kind)
}

/** 只核对计划中的三列，不补造字段或声明位置。系统字段共用模型的源码位置。 */
export function systemFields(owner: Declaration, fields: ReadonlyMap<string, FieldOrigin>) {
  const ordered = [...fields.values()]
  const offset = ordered.length - columns.length
  for (const field of ordered.slice(0, offset)) {
    if (isSystem(field) || columns.some(item => item.column === field.column)) {
      throw new Error("业务字段与系统字段冲突")
    }
  }
  return columns.map(({ kind, column, valueKind }, index) => {
    const field = ordered[offset + index]
    if (!field || field.kind !== kind || field.name !== kind || field.column !== column ||
      field.id !== owner.id + "/" + kind || spanKey(field.span) !== spanKey(owner.span) ||
      field.nullable || field.references !== null || "createDefault" in field) {
      throw new Error(`系统字段 ${kind} 的身份、顺序、位置或约束与所属模型不符`)
    }
    field.system = { readOnly: true, valueKind }
    return field
  })
}

export interface SystemWrite {
  field: FieldOrigin
  stage: "insertParent" | "insertChild" | "insert" | "update"
  execute: SourceSpan
  branchIndex?: number
}

/** 这里只列出系统维护职责，不能据此判定本次写入或提交。 */
export function systemWrites(fields: FieldOrigin[], stage: SystemWrite["stage"], execute: SourceSpan): SystemWrite[] {
  return fields.filter(field => stage !== "update" || field.kind !== "createdAt")
    .map(field => ({ field, stage, execute }))
}
