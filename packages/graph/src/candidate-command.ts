import { list, only, record, text } from "./evidence.js"
import { isPrecondition, type batchCommand } from "./command.js"
import type { ApiUse, operation } from "./operation.js"

type Operation = ReturnType<typeof operation>
type Batch = ReturnType<typeof batchCommand>["batch"]

function batchInputs(entry: Operation, batch: Batch, input: Record<string, unknown>, branchIndex?: number) {
  const deleting = entry.origin.kind === "delete"
  only(input, ["kind", "name", "minItems", "maxItems", "fields"])
  if (input.kind !== (deleting ? "batchDelete" : "batchUpdate") ||
    input.name !== batch.items || input.minItems !== batch.minItems ||
    input.maxItems !== batch.maxItems) {
    throw new Error("命令候选的集合名称或项数与根操作不符")
  }
  const prefix = (entry.variant ? entry.variant.source + "." : "") + batch.items + "."
  const fields = list(input.fields)
  const assignments = entry.uses.filter(use => use.branchIndex === branchIndex &&
    (use.role === "key" || use.role === "version" || use.role === "write"))
  const writeCount = assignments.length - 2
  if (deleting ? writeCount !== 0 : writeCount < 1 || writeCount > 32) {
    throw new Error("命令候选的输入与守卫、赋值数量不符")
  }
  return inputFields(fields, assignments, prefix)
}

function inputFields(fields: unknown[], assignments: ApiUse[], prefix: string) {
  const inputs = new Map<string, ApiUse>()
  if (fields.length !== assignments.length) throw new Error("候选须保留各层实际输入字段")
  for (const [i, use] of assignments.entries()) {
    const item = record(fields[i])
    only(item, ["name", "kind", "nullable", "optional", "maxLength", "min", "max", "values", "precision", "scale", "currency"])
    if (!use.input || item.name !== use.input.name || item.optional !== use.input.optional ||
      use.role !== "write" && (use.field.nullable || use.operator !== "equal")) {
      throw new Error("命令候选须按顺序保留主键、旧版本、赋值及其必填性")
    }
    if (inputs.has(prefix + use.input.name)) throw new Error("命令候选输入路径重复")
    inputs.set(prefix + use.input.name, use)
  }
  return { inputs, fields, prefix }
}

// 请求只包含原项直接赋值。生成键、派生外键与未提供的默认列均不占用公开路径。
function creationInputs(entry: Operation, input: Record<string, unknown>, output: Record<string, unknown>) {
  if (!("creation" in entry) || entry.creation.recovery !== "receipt" || !entry.creation.recoverySpan ||
    "serviceCalls" in entry || entry.result?.order !== "parentInput") throw new Error("创建候选须有同根回执及原序结果")
  const { parent, child, maxTotalItems } = entry.creation
  const nested = record(input.child)
  only(input, ["kind", "name", "minItems", "maxItems", "maxTotalItems", "fields", "child"])
  only(nested, ["name", "minItems", "maxItems", "fields"])
  only(output, ["kind", "name", "maxItems", "fields"])
  function safe(name: unknown) {
    return typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(name) && name !== "prototype" && name !== "constructor"
  }
  if (input.kind !== "batchCreate" || input.maxTotalItems !== maxTotalItems || maxTotalItems !== 100 ||
    !safe(output.name) || !safe(record(list(output.fields)[0]).name) ||
    output.kind !== "list" || output.name !== entry.result.name || output.maxItems !== parent.maxItems ||
    list(output.fields).length !== 1) throw new Error("创建候选的总容量或父键结果不符")
  function part(raw: Record<string, unknown>, spec: typeof parent, insert: "insertParent" | "insertChild", prefix: string) {
    if (spec.model.moduleId !== entry.origin.moduleId || !safe(spec.items) || raw.name !== spec.items ||
      raw.minItems !== spec.minItems || raw.maxItems !== spec.maxItems) {
      throw new Error("创建候选的所属模块、数组名或项数不符")
    }
    const uses = entry.uses.filter(use => use.insert === insert && use.role === "write" && use.input)
    if (!uses.length || uses.some(use => !safe(use.input?.name) || !["text", "integer", "boolean"].includes(use.field.kind))) {
      throw new Error("创建候选只支持有明确名称的文本、整数或布尔输入")
    }
    return inputFields(list(raw.fields), uses, prefix + spec.items + ".")
  }
  const first = part(input, parent, "insertParent", "")
  const second = part(nested, child, "insertChild", first.prefix)
  const inputs = new Map([...first.inputs, ...second.inputs])
  if (inputs.size !== first.inputs.size + second.inputs.size) throw new Error("创建候选父子路径不能重叠")
  return { inputs, batches: [first, second], branches: undefined }
}

// 候选和批准清单均按声明键匹配。两个分支可含相同路径，不能在根操作下合并。
export function branchesByName(raw: unknown, size: number) {
  if (!Array.isArray(raw) || raw.length !== size) throw new Error("候选与批准须覆盖全部互斥分支")
  const entries = new Map<string, Record<string, unknown>>()
  for (const item of raw) {
    const branch = record(item)
    only(branch, ["name", "input"])
    const name = text(branch.name)
    if (entries.has(name)) throw new Error("候选或批准中的分支重复")
    entries.set(name, branch)
  }
  return entries
}

/** 只核对根命令的公开合同。读回再用一次主键，不新增请求字段或写入权。 */
export function commandInputs(entry: Operation, contract: Record<string, unknown>, approved: Record<string, unknown>,
  receipt: boolean) {
  const { batch, result, variant } = entry
  if (entry.lock) throw new Error("带锁删除暂不支持客户端候选")
  if (entry.uses.some(isPrecondition)) throw new Error("带前置条件的更新暂不支持客户端候选")
  only(contract, ["operationId", "name", "kind", "recovery", "input", "output", "errors"])
  if (entry.origin.kind === "create") {
    if (!receipt || contract.recovery !== "receipt") throw new Error("创建只支持受信回执候选")
    return creationInputs(entry, record(contract.input), record(contract.output))
  }
  if (receipt) {
    if (entry.origin.kind !== "command" || batch?.recovery !== "receipt" || result || "serviceCalls" in entry ||
      entry.origin.moduleId !== entry.origin.model.moduleId ||
      entry.uses.some(use => use.role === "write" && (use.field.kind === "currency" || use.field.decimal?.currency))) {
      throw new Error("回执候选仅支持根模块无输出且不含币种的直接更新")
    }
  } else if (contract.recovery !== null || entry.origin.kind === "command" && batch?.recovery !== null) {
    throw new Error("命令候选必须明确不声明回执")
  }
  if (entry.origin.kind !== "command" && "serviceCalls" in entry) {
    throw new Error("删除和互斥命令候选不支持服务转调")
  }
  const input = record(contract.input)
  const output = record(contract.output)
  if (!result) {
    if (output.kind !== "void" || Object.keys(output).length !== 1) throw new Error("无结果命令只能确认完成")
  } else {
    only(output, ["kind", "name", "maxItems", "fields"])
    // 读回每个输入键一行。响应声明可以更宽，公开结果仍受原批次上限约束。
    if (result.order !== "keyAsc" || output.kind !== "list" || output.name !== result.name ||
      output.maxItems !== batch?.maxItems) throw new Error("命令候选与更新读回的名称、排序或容量不符")
  }
  if (!variant) {
    if (!batch) throw new Error("命令候选缺少集合来源")
    const row = batchInputs(entry, batch, input)
    return { inputs: row.inputs, batches: [row], branches: undefined }
  }

  only(input, ["kind", "name", "tag", "branches"])
  if (input.kind !== "variantUpdate" || input.name !== variant.source || input.tag !== variant.tag) {
    throw new Error("候选判别字段与互斥声明不符")
  }
  const offered = branchesByName(input.branches, variant.branches.length)
  const selected = branchesByName(approved.branches, variant.branches.length)
  const branches = variant.branches.map(({ index, name, batch }) => {
    const branch = offered.get(name)
    const approval = selected.get(name)
    if (!branch || !approval) throw new Error("候选或批准缺少已声明的分支")
    return { name, approved: approval.input, ...batchInputs(entry, batch, record(branch.input), index) }
  })
  const tag = { path: "action.tag", span: variant.tagSpan }
  return { inputs: new Map([[variant.source + "." + variant.tag, tag]]), batches: branches, branches }
}
