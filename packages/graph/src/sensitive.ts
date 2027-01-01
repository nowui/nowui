import type { SourceSpan } from "@nowui/compiler"
import { isDeepStrictEqual } from "node:util"
import { moduleFile, type assembly } from "./assembly.js"
import { ordered, spanKey } from "./locations.js"
import { list, location, record } from "./evidence.js"
import type { Authentication } from "./authentication.js"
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
  // 关联投影可能只记录末端列名，属性位置与原列位置相同。
  const terminal = use.join && source && spanKey(source) === spanKey(use.span)
  if (!source || (!terminal && !inside(use.span, source)) || source.end - source.start < use.field.name.length ||
    !use.masked && source.end !== use.span.end) {
    throw new Error("查询须定位完整原列，直接投影须在原列处结束")
  }
}

function checkFilter(use: ApiUse) {
  const input = use.input
  const column = use.reference
  if (!input || !column || (!use.join && use.operator !== "equal")) throw new Error("受保护分页只支持本表严格等值筛选")
  const method = input.optional ? "wherePresent" : "where"
  // 属性访问至少包含一个接收者和点号。短别名只核对其原始输入。
  const original = use.inputAlias?.sourceSpan ?? input.span
  if (column.end - column.start < use.field.name.length + (use.join ? 0 : 2) ||
    original.end - original.start < input.name.length + 2 || use.span.end - use.span.start < method.length) {
    throw new Error("受保护筛选须定位完整方法、原输入和行字段")
  }
}

/** 按实际筛选或赋值顺序核对受保护输入，普通字段不占位置。 */
export function protectedInputs(action: Record<string, unknown>, uses: ApiUse[]) {
  const role = action.kind === "query" ? "filter" : "write"
  const protectedUses = uses.filter(use => use.role === role && use.field.sensitive)
  if (!("protectedInputs" in action)) {
    if (protectedUses.length) throw new Error("受保护用途缺少请求来源")
    return
  }
  const inputs = list(action.protectedInputs)
  if (!inputs.length || inputs.length !== protectedUses.length) throw new Error("受保护输入须逐项对应受保护用途")
  let file: string | undefined
  for (const [i, use] of protectedUses.entries()) {
    const item = record(inputs[i])
    const { field, input, inputConstraint } = use
    if (Object.keys(item).length !== 4 || item.fieldId !== field.id ||
      !input || item.input !== input.name || input.optional === undefined) {
      throw new Error("受保护输入的字段身份、请求名、筛选或赋值顺序不符")
    }
    const span = location(item.span)
    const sourceSpan = location(item.sourceSpan)
    file ??= span.file
    const last = inputConstraint?.span.end ?? sourceSpan.end
    const suffix = span.end - last
    const close = inputConstraint ? 1 : 0
    const validEnd = input.optional ? suffix >= close + ".optional()".length : inputConstraint ? suffix >= close : suffix === 0
    if (span.file !== file || !inside(span, sourceSpan) || !validEnd ||
      sourceSpan.end - sourceSpan.start < field.name.length ||
      inputConstraint && (spanKey(inputConstraint.sourceSpan) !== spanKey(sourceSpan) ||
        !inside(span, inputConstraint.span) || sourceSpan.end >= inputConstraint.span.start)) {
      throw new Error("受保护请求属性、原列和局部限制的位置不符")
    }
    use.protectedInput = { fieldId: field.id, input: input.name, span, sourceSpan }
  }
}

export function checkSensitiveSites(scope: ReturnType<typeof assembly>, models: Iterable<ReturnType<typeof model>>,
  operations: Iterable<ReturnType<typeof operation>>, authentications: Iterable<Authentication>) {
  scope.checkProtectedPaths()
  const sites: {
    first: SourceSpan
    end: number
    auth?: Authentication["uses"]
    row?: ApiUse[]
    input?: ApiUse["protectedInput"]
    constraint?: ApiUse["inputConstraint"]
  }[] = []
  function source(moduleId: string, span: SourceSpan) {
    const module = scope.modules.get(moduleId)
    if (!module || moduleId === scope.context.project.id) throw new Error("保护声明缺少原模块")
    moduleFile(module.owner.manifest, span.file)
  }
  for (const { origin, fields, keyGroups } of models) {
    source(origin.moduleId, origin.span)
    const columns = [...fields.values()].filter(field => !field.system).map(field => field.span)
    if (!ordered(origin.span, ...columns)) throw new Error("保护计划中的原列须按同一模型的声明顺序定位")
    let end = columns.at(-1)!.end
    for (const group of keyGroups) {
      const member = group.fields[0]!
      if (!member.field.sensitive) continue
      if (group.span.file !== origin.span.file || group.span.start < end ||
        !inside(group.span, member.span) || member.span.end >= group.span.end ||
        member.span.end - member.span.start < member.field.name.length + 2) {
        throw new Error("受保护唯一组和成员须位于本模型字段声明之后")
      }
      end = group.span.end
    }
    sites.push({ first: origin.span, end })
  }
  for (const { origin, uses } of authentications) {
    sites.push({ first: origin.span, end: origin.inputSpan.end })
    const inputs = uses.filter(use => use.direction === "input")
    sites.push({ first: inputs[0]!.span, end: inputs.at(-1)!.span.end, auth: uses })
    for (const use of uses) {
      if (use.direction === "output") sites.push({ first: use.span, end: use.span.end, auth: [use] })
    }
  }
  for (const { origin, uses } of operations) {
    source(origin.moduleId, origin.span)
    sites.push({ first: origin.span, end: origin.execute.end })
    for (const use of uses) {
      if (origin.kind === "query" && use.role === "filter") checkFilter(use)
      const { protectedInput, inputConstraint } = use
      if (!protectedInput) continue
      const first = protectedInput.span
      source(origin.moduleId, first)
      sites.push({ first, end: first.end, input: protectedInput, constraint: inputConstraint })
    }
    if (origin.kind === "command") continue
    const row = uses.filter(use => use.role === "masked" || use.role === "read")
    const first = row[0]?.span
    if (!first || !ordered(first, ...row.slice(1).map(use => use.span))) {
      throw new Error("受保护投影须按同一响应行的声明顺序定位")
    }
    source(origin.moduleId, first)
    sites.push({ first, end: row.at(-1)!.span.end, row })
  }
  // 多个操作可以共用完整响应行或同一个请求属性。部分重叠或同位置换源都不能据此归因。
  sites.sort((a, b) => a.first.file === b.first.file ? a.first.start - b.first.start : a.first.file < b.first.file ? -1 : 1)
  for (let i = 1; i < sites.length; i++) {
    const a = sites[i - 1]!
    const b = sites[i]!
    if (a.first.file !== b.first.file || a.end <= b.first.start) continue
    if (a.auth && isDeepStrictEqual(a.auth, b.auth)) continue
    if (a.row && isDeepStrictEqual(a.row, b.row)) continue
    if (a.input && isDeepStrictEqual(a.input, b.input) && isDeepStrictEqual(a.constraint, b.constraint)) continue
    throw new Error("保护声明位置重叠或同一请求与响应来源不一致")
  }
}
