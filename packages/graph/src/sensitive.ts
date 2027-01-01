import type { SourceSpan } from "@nowui/compiler"
import { location, record } from "./evidence.js"
import type { FieldOrigin } from "./operation.js"

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start < inner.start && inner.start < inner.end && inner.end <= outer.end
}

export function sensitiveSource(field: FieldOrigin, raw: unknown) {
  const marker = record(raw)
  const span = location(marker.span)
  if (Object.keys(marker).length !== 1 || field.kind !== "text" || "createDefault" in field ||
    !inside(field.span, span) || span.end === field.span.end) {
    throw new Error("保护标记须位于无默认值的原文本列内")
  }
  return { span }
}

// 来源只能由同一模型的字段引用确定。输出别名和规则名称都不能充当来源身份。
export function maskedProjection(raw: unknown, property: SourceSpan, reference: SourceSpan) {
  const data = record(raw)
  if (data.mask !== "phone" || Object.keys(data).length !== 3) throw new Error("脱敏规则或属性不受支持")
  const span = location(data.span)
  const ruleSpan = location(data.ruleSpan)
  if (!inside(property, span) || !inside(span, reference) || !inside(span, ruleSpan) ||
    reference.end >= ruleSpan.start || ruleSpan.end === span.end) {
    throw new Error("脱敏调用、原列和规则位置不符")
  }
  return { mask: data.mask, span, ruleSpan } as const
}
