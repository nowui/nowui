import { isDeepStrictEqual } from "node:util"
import { list, record } from "./evidence.js"
import type { ApiUse, operation } from "./operation.js"

export type CandidateSource = Pick<ApiUse, "path" | "span" | "input">

// 每个交付组至少有一行。这个下限仅适用于计数，合计仍覆盖完整的 Int64 范围。
function checkTotals(uses: ApiUse[], countName: string, count: unknown, sumName: string, sum: unknown) {
  const source = uses.find(use => use.path === "action.aggregate.sum")
  if (source?.field.kind !== "integer" || source.field.nullable ||
    !isDeepStrictEqual(count, { name: countName, kind: "int64", nullable: false, min: "1" }) ||
    !isDeepStrictEqual(sum, { name: sumName, kind: "int64", nullable: false, min: "-9223372036854775808" })) {
    throw new Error("分组候选的计数或合计与实际汇总来源不符")
  }
  return source
}

/** 合计排序和分组键已按原操作核对。只有键是直接投影，计数来自本组的贡献行。 */
export function aggregateSources(entry: ReturnType<typeof operation>, input: Record<string, unknown>,
  output: Record<string, unknown>) {
  if (!("aggregate" in entry) || !entry.aggregate) throw new Error("候选缺少分组限量查询")
  if (entry.aggregate.extrema) throw new Error("含极值的分组查询暂不支持客户端候选")
  const { count, sum, result, limit } = entry.aggregate
  const { fields, ...array } = output
  const row = list(fields)
  if (!isDeepStrictEqual(input, { kind: "none" }) || row.length !== 3 ||
    !isDeepStrictEqual(array, { kind: "list", name: result, maxItems: limit })) {
    throw new Error("分组候选须保留实际限量并只返回组键、计数和合计")
  }
  const source = checkTotals(entry.uses, count.name, row[1], sum.name, row[2])
  const outputs = new Map<string, CandidateSource>([
    [result + "." + count.name, { path: "action.aggregate.countName", span: count.span }],
    [result + "." + sum.name, source],
  ])
  if (outputs.size !== 2) throw new Error("候选计数与合计名称冲突")
  return { outputs, fields: [row[0]] }
}

/** 主游标和组内预览各自有界。派生值只关联已有的字段或执行点。 */
export function groupedSources(entry: ReturnType<typeof operation>, input: Record<string, unknown>,
  output: Record<string, unknown>) {
  if (!("grouped" in entry) || !entry.grouped || !entry.paging || "serviceCalls" in entry) {
    throw new Error("分组候选缺少直接读取的游标分页依据")
  }
  const { aggregate, preview } = entry.grouped
  const { defaultPageSize, maxPageSize, span } = entry.paging
  const { fields, count, sum, preview: nested, hasMore, next, ...page } = output
  const { fields: previewFields, ...array } = record(nested)
  const order = entry.uses.filter(use => use.role === "order")
  const parent = order.filter(use => use.stages?.includes("parentPage"))
  const last = order.filter(use => use.stages?.includes("groupPreview")).at(-1)
  if (parent.length !== 1 || parent[0]?.field.kind !== "primaryKey" || last?.field.kind !== "primaryKey" ||
    !entry.uses.some(use => use.role === "read" && use.stages?.includes("parentPage") && use.field === parent[0]?.field) ||
    order.some(use => use.direction !== "asc" && use.direction !== "desc")) {
    throw new Error("候选父页须投影主键并按主键排序，预览须以子项主键收尾")
  }
  // 父行还包括计数、合计、预览数组和组内后续标志。
  const headerSize = list(fields).length
  const itemSize = list(previewFields).length
  if (!headerSize || headerSize + 4 > 32 || !itemSize || itemSize > 32) {
    throw new Error("游标候选的父行或预览投影超出列数范围")
  }
  if (defaultPageSize < 1 || defaultPageSize > maxPageSize || maxPageSize > 100 ||
    !isDeepStrictEqual(input, { kind: "cursorPage", minPageSize: 1, defaultPageSize, maxPageSize }) ||
    !isDeepStrictEqual(page, { kind: "cursorPage", name: "list", maxItems: maxPageSize }) ||
    !isDeepStrictEqual(next, { name: "next", kind: "text", nullable: true, maxLength: 4096 })) {
    throw new Error("候选主游标、页长或续读字段与原分页合同不符")
  }
  if (preview.limit < 1 || preview.limit > 100 ||
    !isDeepStrictEqual(array, { name: preview.itemsName, maxItems: preview.limit }) ||
    !isDeepStrictEqual(hasMore, { name: preview.hasMoreName, kind: "boolean", nullable: false })) {
    throw new Error("候选预览名称、每组上限或组内后续标志不符")
  }
  const source = checkTotals(entry.uses, aggregate.countName, count, aggregate.sumName, sum)

  const cursor = { path: "action.page", span }
  const inputs = new Map<string, CandidateSource>([["cursor", cursor], ["pageSize", cursor]])
  const outputs = new Map<string, CandidateSource>([
    ["list." + aggregate.countName, { path: "action.aggregate", span: aggregate.span }],
    ["list." + aggregate.sumName, source],
    ["list." + preview.hasMoreName, { path: "action.preview", span: preview.span }],
    ["next", cursor],
  ])
  const previewPath = "list." + preview.itemsName
  if (outputs.size !== 4 || outputs.has(previewPath)) throw new Error("候选汇总与预览字段名称冲突")
  return { inputs, outputs, fields, previewFields, previewPath }
}
