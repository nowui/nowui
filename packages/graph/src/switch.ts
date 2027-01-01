import { isDeepStrictEqual } from "node:util"
import { list, location, record, text } from "./evidence.js"
import { spanKey } from "./locations.js"
import type { ApiUse, OperationOrigin } from "./operation.js"

interface Entry {
  origin: OperationOrigin
  uses: readonly ApiUse[]
  batch?: { items: string }
  serviceCalls?: readonly unknown[]
}

function changedUse(previous: Entry, current: Entry, read: boolean) {
  const relevant = (use: ApiUse) => use.role === (read ? "read" : "write")
  const before = previous.uses.filter(relevant)
  const after = current.uses.filter(relevant)
  const indexes = before.flatMap((use, i) => use.field.id !== after[i]?.field.id ? [i] : [])
  if (indexes.length !== 1 || before.length !== after.length) throw new Error("须切换一处直接投影或赋值")
  const index = indexes[0]!
  const old = before[index]!
  const next = after[index]!
  if (old.join || next.join || old.path !== next.path || old.input?.name !== next.input?.name ||
    old.input?.optional !== next.input?.optional ||
    old.output !== next.output || previous.batch?.items !== current.batch?.items) {
    throw new Error("切换不能改变原有公开路径或借用关联")
  }
  return { old, next }
}

function endpoint(op: Entry, use: ApiUse, raw: unknown, span: unknown, aspect: string, replaceId?: string) {
  const { origin } = op
  const { field } = use
  if (spanKey(location(span)) !== spanKey(origin.span) || origin.moduleId !== field.moduleId ||
    origin.model.id !== field.modelId || op.serviceCalls?.length ||
    origin.kind !== (aspect === "output" ? "query" : "command")) {
    throw new Error("切换须定位到同模块的直接分页或集合更新")
  }
  const inputPath = op.batch && use.input && op.batch.items + "." + use.input.name
  if (aspect === "inputConstraints") {
    const rule = record(record(raw)[text(inputPath)])
    if (rule.fieldId !== field.id || rule.kind !== field.kind || rule.optional !== use.input?.optional ||
      rule.nullable !== (use.inputConstraint?.nullable ?? field.nullable) ||
      rule.maxLength !== (use.inputConstraint?.maxLength ?? field.maxLength)) {
      throw new Error("切换输入限制与实际来源不符")
    }
    if (replaceId) rule.fieldId = replaceId
  } else {
    const read = aspect === "output"
    const rows = list(raw).map(record).filter(item => read ? item.name === use.output : item.input === use.input?.name)
    const source = read ? record(rows[0]?.source) : rows[0]
    if (rows.length !== 1 || source?.fieldId !== field.id ||
      read && (source.modelId !== field.modelId || source.join !== null)) throw new Error("切换差异与原列不符")
    if (replaceId) source.fieldId = replaceId
  }
  return {
    operationId: origin.id, declaration: origin.span, execute: origin.execute, field,
    path: use.path, useSpan: use.span, permission: use.permission,
    ...(aspect === "output" ? { output: use.output, reference: use.reference } :
      { inputPath, inputSpan: use.input?.span, requestSourceSpan: use.inputConstraint?.sourceSpan ?? null }),
  }
}

// 仅追溯编译器已支持的单列同步读写切换。下标来自本报告，不依赖三项差异的排列。
export function switchSites(changes: unknown[], previous: ReadonlyMap<string, Entry>, current: ReadonlyMap<string, Entry>) {
  const aspects = new Set(["output", "inputConstraints", "write"])
  if (changes.length !== aspects.size) throw new Error("切换须同时核对输出、输入限制与赋值")
  const sites = changes.map(raw => {
    const change = record(raw)
    const id = text(change.id)
    const aspect = text(change.aspect)
    const a = previous.get(id)
    const b = current.get(id)
    if (!a || !b || change.entity !== "operation" || !aspects.delete(aspect) ||
      !isDeepStrictEqual(change.operationIds, [id])) throw new Error("切换差异无法对应同一已选操作")
    const { old, next } = changedUse(a, b, aspect === "output")
    // 仅在差异副本中替换对应字段身份，公开路径及其余投影必须保持原样。
    const expected = structuredClone(change.before)
    const before = endpoint(a, old, expected, change.beforeSpan, aspect, next.field.id)
    const after = endpoint(b, next, change.after, change.afterSpan, aspect)
    if (!isDeepStrictEqual(expected, change.after)) throw new Error("切换差异夹带其他变更")
    return { aspect, before, after }
  })
  const read = sites.find(site => site.aspect === "output")!
  const write = sites.find(site => site.aspect === "write")!
  const source = read.before.field
  const target = read.after.field
  if (source.moduleId !== target.moduleId || source.modelId !== target.modelId ||
    source.kind !== "text" || target.kind !== "text" || !source.nullable || !target.nullable ||
    source.maxLength !== target.maxLength || !source.maxLength || source.maxLength > 4096 ||
    source.createDefault !== null || target.createDefault !== null ||
    sites.some(site => site.before.field.id !== source.id || site.after.field.id !== target.id ||
      site.aspect === "inputConstraints" && site.before.operationId !== write.before.operationId)) {
    throw new Error("读取和赋值须共同切换同一对可空文本列")
  }
  return { sites, source, target }
}
