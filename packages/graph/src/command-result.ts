import { count, list, location, record, text } from "./evidence.js"
import type { ApiUse, model } from "./operation.js"

function publicName(value: unknown) {
  const name = text(value)
  if (!name.isWellFormed() || name.includes("\0") || Buffer.byteLength(name) > 63) throw new Error("命令结果名称无效")
  return name
}

/** 只描述同一根命令的结果合同。投影与排序保留原字段，不用公开别名反推来源。 */
export function commandResult(raw: unknown, base: ReturnType<typeof model>, kind: "create" | "command",
  batchMax: number, uses: ApiUse[]) {
  const result = record(raw)
  const resultName = publicName(result.name)
  const maxItems = count(result.maxItems)
  if (batchMax < 1 || maxItems < batchMax || maxItems > 100) throw new Error("命令结果容量与原项范围不符")
  const update = kind === "command"
  const expected = new Set(["primaryKey"])
  if (update) expected.add("version")
  const projection = list(result.projection)
  if (projection.length !== expected.size) throw new Error("命令结果的投影列数不符")

  function direct(item: Record<string, unknown>) {
    const ref = record(item.field)
    const field = base.fields.get(text(ref.field))
    if (!field || field.nullable || ref.model !== base.origin.name || ref.via !== null) {
      throw new Error("命令结果只能使用本模型的非空直接字段")
    }
    return { field, span: location(item.span), reference: location(ref.span) }
  }
  const outputs = new Set<string>()
  for (const [index, raw] of projection.entries()) {
    const item = record(raw)
    const source = direct(item)
    const output = publicName(item.name)
    if (!expected.delete(source.field.kind) || outputs.has(output) || !update && output !== base.key.name) {
      throw new Error("命令结果的原列或公开名称不符")
    }
    outputs.add(output)
    uses.push({ role: "read", permission: "read", path: `action.result.projection[${index}]`, resultName, output, ...source })
  }

  const contract = { name: resultName, span: location(result.span), returnSpan: location(result.returnSpan), maxItems }
  if (!update) {
    if (result.orderBy !== undefined || result.readBack !== undefined) throw new Error("创建结果须按原父项顺序交付")
    return { ...contract, order: "parentInput" as const }
  }

  // 读回与写入共用原项键的身份，各自的使用位置独立保留。
  const key = uses.find(use => use.role === "key")
  if (key?.field !== base.key || !key.input) throw new Error("更新结果缺少原项主键")
  const read = record(result.readBack)
  const readBack = {
    modelId: base.origin.id, inputKeySpan: location(read.inputKeySpan),
    keySpan: location(read.keySpan), execute: location(read.execute),
  }
  uses.push({
    role: "filter", permission: "filter", path: "action.result.readBack", resultName, operator: "includes",
    field: key.field, span: readBack.keySpan, input: { ...key.input, span: readBack.inputKeySpan },
  })
  const order = record(result.orderBy)
  const source = direct(order)
  if (source.field !== base.key || order.direction !== "asc") throw new Error("更新结果须按当前模型主键升序交付")
  uses.push({ role: "order", permission: "order", path: "action.result.orderBy", resultName, direction: order.direction, ...source })
  return { ...contract, order: "keyAsc" as const, readBack }
}
