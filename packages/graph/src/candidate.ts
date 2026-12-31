import { list, record, text } from "./evidence.js"
import { integerRange } from "./constraints.js"
import { digest } from "./locations.js"
import type { ApiUse, operation } from "./operation.js"

export interface CandidateRoot {
  consumerProjectId: string
  target: string
  candidateId: string
}

export type CandidateProjection = CandidateRoot & ReturnType<typeof link> & {
  providerApplicationId: string
  status: "candidate-only"
}

// 请求限制只影响这一处筛选。相同字段的返回投影仍按原声明核对。
function checkField(use: ApiUse, item: Record<string, unknown>) {
  const field = use.field
  const local = use.inputConstraint
  if ("default" in item || "createDefault" in item) throw new Error("候选字段不能携带创建默认值")
  const constrained = (kind: unknown) => kind === "integer" || kind === "boolean" || kind === "text"
  if (!constrained(field.kind) && !constrained(item.kind)) return
  if (item.kind !== field.kind || item.nullable !== (local?.nullable ?? field.nullable)) {
    throw new Error("候选与来源字段类型或可空性不符")
  }
  if (item.maxLength !== (local?.maxLength ?? field.maxLength)) throw new Error("候选与字段用途的长度上限不符")
  if (field.kind === "integer") {
    const range = integerRange(field)
    const min = local?.min ?? range.min
    const max = local?.max ?? range.max
    if (item.min !== min || item.max !== (max < Number.MAX_SAFE_INTEGER ? max : undefined)) {
      throw new Error("候选与来源字段的整数范围不符")
    }
  } else if ("min" in item || "max" in item) throw new Error("非整数候选字段不能携带整数范围")
}

function link(entry: ReturnType<typeof operation>, approved: Record<string, unknown>, contract: Record<string, unknown>) {
  const input = record(contract.input)
  const output = record(contract.output)
  const inputs = new Map(entry.uses.filter(u => u.role === "filter" && u.input).map(u => [u.input!.name, u]))
  const outputs = new Map(entry.uses.filter(u => u.role === "read").map(u => [output.name + "." + u.output, u]))
  function checkFields(fields: unknown, uses: Map<string, ApiUse>, prefix = "") {
    const remaining = new Map(uses)
    for (const raw of list(fields)) {
      const item = record(raw)
      const path = prefix + text(item.name)
      const use = remaining.get(path)
      if (!use) throw new Error("候选字段重复或没有同版用途")
      if (use.role === "filter" && item.optional !== use.input?.optional) throw new Error("候选筛选的可省略性不符")
      checkField(use, item)
      remaining.delete(path)
    }
    if (remaining.size) throw new Error("候选缺少同版用途对应的字段")
  }
  if (entry.paging) {
    if (input.kind !== "page") throw new Error("分页候选缺少对应的输入合同")
    checkFields(input.fields, inputs)
  }
  checkFields(output.fields, outputs, text(output.name) + ".")
  function paths(selection: unknown, uses: Map<string, ApiUse>, pageFields: string[]) {
    const names = list(selection).map(text)
    if (names.length !== uses.size + pageFields.length || new Set(names).size !== names.length) {
      throw new Error("候选路径与显式批准的范围不符")
    }
    return names.map(path => {
      const use = uses.get(path)
      if (use) return { path, source: use.path, span: use.input?.span ?? use.span }
      if (entry.paging && pageFields.includes(path)) return { path, source: "action.page", span: entry.paging.span }
      throw new Error("候选的公开路径无法关联同版计划")
    })
  }
  return {
    contract: structuredClone({ input, output }),
    input: paths(approved.input, inputs, entry.paging ? ["pageIndex", "pageSize"] : []),
    output: paths(approved.output, outputs, entry.paging ? [text(record(output.total).name)] : []),
  }
}

/** 只读构建侧 Lint 交付的核对记录，摘要只用于发现内容串换。 */
export function candidateIndex(plan: Record<string, unknown>, raw: unknown, applicationId: string,
  operations: ReadonlyMap<string, ReturnType<typeof operation>>) {
  const check = record(raw)
  const candidate = record(check.candidate)
  const scope = record(check.approval)
  if (check.scope !== "candidate" || check.complete !== true || check.evidenceId !== digest([plan, scope, candidate])) {
    throw new Error("候选核对未完成或证据已变化")
  }
  const identity = {
    candidateId: text(candidate.candidateId), consumerProjectId: text(candidate.consumerProjectId),
    target: text(candidate.target), providerApplicationId: text(candidate.providerApplicationId),
  }
  if (candidate.buildId !== plan.buildId || scope.buildId !== plan.buildId ||
    identity.providerApplicationId !== applicationId || scope.providerApplicationId !== applicationId ||
    identity.consumerProjectId !== scope.consumerProjectId || identity.target !== scope.target) {
    throw new Error("候选、批准范围与计划不一致")
  }
  const approved = new Map<string, Record<string, unknown>>()
  for (const raw of list(scope.operations)) {
    const selection = record(raw)
    const id = text(selection.operationId)
    if (approved.has(id)) throw new Error("候选核对记录中的批准项重复")
    approved.set(id, selection)
  }
  const links = new Map<string, ReturnType<typeof link>>()
  for (const raw of list(candidate.operations)) {
    const contract = record(raw)
    const id = text(contract.operationId)
    const entry = operations.get(id)
    const selection = approved.get(id)
    if (!selection || !entry || entry.origin.name !== contract.name || contract.kind !== "query" ||
      entry.origin.kind !== "boundedQuery" && entry.origin.kind !== "query") {
      throw new Error("候选无法关联获准的根查询")
    }
    links.set(id, link(entry, selection, contract))
    approved.delete(id)
  }
  if (approved.size || !links.size) throw new Error("候选操作与批准清单不一致")
  return { identity, links, evidenceId: text(check.evidenceId) }
}
