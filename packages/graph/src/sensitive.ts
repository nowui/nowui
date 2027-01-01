import type { SourceSpan } from "@nowui/compiler"
import { isDeepStrictEqual } from "node:util"
import { moduleFile, type assembly } from "./assembly.js"
import { ordered } from "./locations.js"
import { location, record } from "./evidence.js"
import type { ApiUse, FieldOrigin, model, operation } from "./operation.js"

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start < inner.start && inner.start < inner.end && inner.end <= outer.end
}

export function sensitiveSource(field: FieldOrigin, raw: unknown) {
  const marker = record(raw)
  const span = location(marker.span)
  // UTF-16 最短写法为 sensitive:true。
  if (Object.keys(marker).length !== 1 || field.kind !== "text" || "createDefault" in field ||
    !inside(field.span, span) || span.end === field.span.end || span.end - span.start < 14) {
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
  // 规则字面量含两侧引号，转义写法可以更长。
  if (!inside(property, span) || span.end !== property.end || !inside(span, reference) || !inside(span, ruleSpan) ||
    reference.end >= ruleSpan.start || ruleSpan.end === span.end || ruleSpan.end - ruleSpan.start < 7) {
    throw new Error("脱敏调用、原列和规则位置不符")
  }
  return { mask: data.mask, span, ruleSpan } as const
}

// 即便去掉所有保护标记，调用内部的原列也不能变成普通投影。
export function checkProjectionEnd(use: ApiUse) {
  const source = use.reference
  if (!source || !inside(use.span, source) || source.end - source.start < use.field.name.length ||
    !use.masked && source.end !== use.span.end) {
    throw new Error("有界查询须定位完整原列，直接投影须在原列处结束")
  }
}

export function checkSensitiveSites(scope: ReturnType<typeof assembly>, models: Iterable<ReturnType<typeof model>>,
  operations: Iterable<ReturnType<typeof operation>>) {
  const sites: { first: SourceSpan; end: number; row?: ApiUse[] }[] = []
  function source(moduleId: string, span: SourceSpan) {
    const module = scope.modules.get(moduleId)
    if (!module || moduleId === scope.context.project.id) throw new Error("保护声明缺少原模块")
    moduleFile(module.owner.manifest, span.file)
  }
  for (const { origin, fields } of models) {
    source(origin.moduleId, origin.span)
    const columns = [...fields.values()].filter(field => !field.system).map(field => field.span)
    if (!ordered(origin.span, ...columns)) throw new Error("保护计划中的原列须按同一模型的声明顺序定位")
    sites.push({ first: origin.span, end: columns.at(-1)!.end })
  }
  for (const { origin, uses } of operations) {
    const row = uses.filter(use => use.role === "masked" || use.role === "read")
    const first = row[0]?.span
    if (!first || !ordered(first, ...row.slice(1).map(use => use.span))) {
      throw new Error("受保护投影须按同一响应行的声明顺序定位")
    }
    source(origin.moduleId, first)
    sites.push({ first, end: row.at(-1)!.span.end, row })
    sites.push({ first: origin.span, end: origin.execute.end })
  }
  // 多个操作可以共用完整响应行。部分重叠或同位置换源都不能据此归因。
  sites.sort((a, b) => a.first.file === b.first.file ? a.first.start - b.first.start : a.first.file < b.first.file ? -1 : 1)
  for (let i = 1; i < sites.length; i++) {
    const a = sites[i - 1]!
    const b = sites[i]!
    if (a.first.file === b.first.file && a.end > b.first.start && (!a.row || !isDeepStrictEqual(a.row, b.row))) {
      throw new Error("保护声明位置重叠或同一响应行来源不一致")
    }
  }
}
