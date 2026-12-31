import { isDeepStrictEqual } from "node:util"
import { list, record } from "./evidence.js"
import type { ApiUse, operation } from "./operation.js"

export type CandidateSource = Pick<ApiUse, "path" | "span" | "input">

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
  const source = entry.uses.find(use => use.path === "action.aggregate.sum")
  if (source?.field.kind !== "integer" || source.field.nullable ||
    !isDeepStrictEqual(count, { name: aggregate.countName, kind: "int64", nullable: false, min: "1" }) ||
    !isDeepStrictEqual(sum, { name: aggregate.sumName, kind: "int64", nullable: false, min: "-9223372036854775808" })) {
    throw new Error("分组候选的计数或合计与实际汇总来源不符")
  }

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
