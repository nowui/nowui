import { list, record } from "./evidence.js"
import type { ApiUse, operation } from "./operation.js"

const errors = [
  "INVALID_INPUT", "LIMIT", "FORBIDDEN", "BUILD_MISMATCH", "DATABASE_UNVERIFIED", "OVERLOADED",
  "EXECUTION_FAILED", "CONFLICT", "COMMIT_UNKNOWN",
]

function only(data: Record<string, unknown>, keys: string[]) {
  if (Object.keys(data).some(key => !keys.includes(key))) throw new Error("命令候选包含合同以外的字段")
}

/** 只核对根命令的公开合同。读回再用一次主键，不新增请求字段或写入权。 */
export function commandInputs(entry: ReturnType<typeof operation>, contract: Record<string, unknown>) {
  const { batch, result } = entry
  if (entry.origin.kind !== "command" || batch?.recovery !== null || contract.recovery !== null) {
    throw new Error("仅支持明确不声明回执的集合更新候选")
  }
  only(contract, ["operationId", "name", "kind", "recovery", "input", "output", "errors"])
  const actual = list(contract.errors)
  if (actual.length !== errors.length || errors.some((code, i) => actual[i] !== code)) {
    throw new Error("命令候选须完整保留错误合同及提交未知状态")
  }
  const input = record(contract.input)
  only(input, ["kind", "name", "minItems", "maxItems", "fields"])
  if (input.kind !== "batchUpdate" || input.name !== batch.items || input.minItems !== batch.minItems ||
    input.maxItems !== batch.maxItems || batch.minItems < 1 || batch.minItems > batch.maxItems || batch.maxItems > 100) {
    throw new Error("命令候选的集合名称或项数与根操作不符")
  }
  const inputs = new Map<string, ApiUse>()
  const fields = list(input.fields)
  const assignments = entry.uses.filter(use => use.role === "key" || use.role === "version" || use.role === "write")
  const writeCount = assignments.length - 2
  if (assignments.length !== fields.length || writeCount < 1 || writeCount > 32) {
    throw new Error("命令候选的输入与守卫、赋值数量不符")
  }
  for (const [i, use] of assignments.entries()) {
    const item = record(fields[i])
    only(item, ["name", "kind", "nullable", "optional", "maxLength", "min", "max", "values", "precision", "scale", "currency"])
    if (!use.input || item.name !== use.input.name || item.optional !== use.input.optional ||
      use.role !== "write" && (use.field.nullable || use.operator !== "equal")) {
      throw new Error("命令候选须依次保留必填主键、旧版本和各可选赋值")
    }
    inputs.set(batch.items + "." + use.input.name, use)
  }

  const output = record(contract.output)
  if (!result) {
    if (output.kind !== "void" || Object.keys(output).length !== 1) throw new Error("无结果命令只能确认完成")
  } else {
    only(output, ["kind", "name", "maxItems", "fields"])
    // 读回每个输入键一行。响应声明可以更宽，公开结果仍受原批次上限约束。
    if (result.order !== "keyAsc" || output.kind !== "list" || output.name !== result.name ||
      output.maxItems !== batch.maxItems) throw new Error("命令候选与更新读回的名称、排序或容量不符")
  }
  return inputs
}
