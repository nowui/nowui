import { list, record, text } from "./evidence.js"
import { digest } from "./locations.js"
import type { operation } from "./operation.js"

export interface CandidateRoot {
  consumerProjectId: string
  target: string
  candidateId: string
}

export type CandidateProjection = CandidateRoot & ReturnType<typeof link> & {
  providerApplicationId: string
  status: "candidate-only"
}

// 只连接已核对的公开路径与计划用途。字段约束、关联和分页边界由编译器决定。
function link(entry: ReturnType<typeof operation>, approved: Record<string, unknown>, contract: Record<string, unknown>) {
  const output = record(contract.output)
  const inputs = new Map(entry.uses.filter(u => u.role === "filter" && u.input).map(u => [u.input!.name, u]))
  const outputs = new Map(entry.uses.filter(u => u.role === "read").map(u => [output.name + "." + u.output, u]))
  const total = entry.paging && output.total ? record(output.total).name : undefined
  function source(path: string, input: boolean) {
    const use = input ? inputs.get(path) : outputs.get(path)
    if (use) return { path, source: use.path, span: input ? use.input!.span : use.span }
    if (entry.paging && (input ? path === "pageIndex" || path === "pageSize" : path === total)) {
      return { path, source: "action.page", span: entry.paging.span }
    }
    throw new Error("候选的公开路径无法关联同版计划")
  }
  return {
    contract: structuredClone({ input: record(contract.input), output }),
    input: list(approved.input).map(path => source(text(path), true)),
    output: list(approved.output).map(path => source(text(path), false)),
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
