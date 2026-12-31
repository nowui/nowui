import type { SourceSpan } from "@nowui/compiler"
import type { ApiUse, FieldOrigin } from "./operation.js"
import { isSystem } from "./system-fields.js"

const sortable = new Set([
  "primaryKey", "reference", "text", "integer", "enum", "int64", "dateOnly", "timeOnly", "localDateTime", "instant",
])

/** 按源码顺序逐项核对。关联表的同名主键不能替代本表主键收尾。 */
export function checkOrder(terms: ApiUse[], key: FieldOrigin, declaration: SourceSpan, terminal: SourceSpan) {
  const last = terms.at(-1)
  if (!last || terms.length > 32 || last.join || last.field !== key || key.nullable) {
    throw new Error("排序需要 1 至 32 项，末项须为本模型的非空主键")
  }
  if (declaration.file !== terminal.file || declaration.start >= declaration.end || terminal.start >= terminal.end) {
    throw new Error("排序的声明或终点位置不符")
  }
  let previous = declaration.end
  for (const term of terms) {
    const { field, join, direction, span, reference } = term
    if (direction !== "asc" && direction !== "desc") throw new Error("排序方向须为 asc 或 desc")
    if (!sortable.has(field.kind) && !isSystem(field)) throw new Error("该字段类型不支持排序")
    if (join && (join.from.nullable || field.nullable)) throw new Error("关联排序的外键和目标字段均须非空")
    if (!reference || span.file !== terminal.file || reference.file !== terminal.file ||
      span.start < previous || span.start >= span.end || span.end > reference.start ||
      reference.start >= reference.end || reference.end > terminal.start) {
      throw new Error("排序方法、原列和执行位置不符")
    }
    previous = reference.end
    term.permission = "order"
    if (field.nullable) term.nulls = "last"
  }
}
