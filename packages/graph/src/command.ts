import type { SourceSpan } from "@nowui/compiler"
import { requestInput } from "./constraints.js"
import { count, list, location, record, text } from "./evidence.js"
import { constantCondition } from "./grouped.js"
import { spanKey } from "./locations.js"
import type { ApiUse, model, OperationOrigin } from "./operation.js"

type Model = ReturnType<typeof model>

function recovery(value: unknown): "receipt" | null {
  if (value === null || value === "receipt") return value
  throw new Error("集合更新计划必须显式提供 recovery，取值为 null 或 receipt")
}

/** 普通更新按实际提交列赋值。互斥分支中的每项须提供该支的全部列。 */
export function batchCommand(action: Record<string, unknown>, base: Model, kind: "command" | "delete",
  branchIndex?: number) {
  if ((branchIndex !== undefined || kind === "delete") && action.result !== undefined) {
    throw new Error("互斥分支和删除不支持返回结果")
  }
  if (kind === "delete" && ("recovery" in action || "set" in action)) {
    throw new Error("删除计划不能携带回执声明或赋值")
  }
  const uses: ApiUse[] = []
  const prefix = branchIndex === undefined ? "action" : `action.branches[${branchIndex}].command`
  const columns = new Set<string>()
  const inputs = new Set<string>()
  function assign(raw: unknown, role: "key" | "version" | "write", path: string) {
    const item = record(raw)
    const field = base.fields.get(text(item.field))
    if (!field) throw new Error("当前计划无法定位所引用的赋值字段")
    if (role === "key" && field.kind !== "primaryKey" || role === "version" && field.kind !== "version") {
      throw new Error("集合更新和删除须按本模型主键和旧版本匹配")
    }
    if (role === "write" && (field.system || field === base.key || field.kind === "reference")) {
      throw new Error("集合更新不能给主键、系统字段或外键赋值")
    }
    const source = requestInput(field, item, role === "write" && branchIndex === undefined)
    if (columns.has(field.id) || inputs.has(source.input.name)) throw new Error("集合写入列与输入须一一对应")
    columns.add(field.id)
    inputs.add(source.input.name)
    uses.push({
      role, path: prefix + "." + path, span: location(item.span), field, ...source,
      permission: role === "write" ? "write" : "filter",
      ...(role !== "write" && { operator: "equal" }),
      ...(branchIndex !== undefined && { branchIndex }),
    })
  }
  assign(action.key, "key", "key")
  assign(action.version, "version", "version")
  if (kind === "command") {
    const set = list(action.set)
    if (branchIndex !== undefined && set.length !== 1) throw new Error("每个互斥分支须更新一列")
    if (!set.length) throw new Error("集合更新缺少赋值")
    set.forEach((item, i) => assign(item, "write", `set[${i}]`))
  }
  const batch = {
    span: location(action.span), items: text(action.items), minItems: count(action.minItems),
    maxItems: count(action.maxItems), ...(kind === "command" && { recovery: recovery(action.recovery) }),
  }
  return { uses, batch }
}

const statePath = "action.precondition"

export function isPrecondition(use: ApiUse) {
  return use.path === statePath
}

/** 状态与键、旧版本一起参与 where。三项可换序，不能指向赋值或彼此的位置。 */
export function updatePrecondition(raw: unknown, base: Model, origin: OperationOrigin,
  batch: ReturnType<typeof batchCommand>["batch"], uses: ApiUse[]) {
  const state = constantCondition(raw, base, statePath)
  if (state.field.kind !== "boolean") throw new Error("更新前置条件只能比较本模型的非空布尔列和布尔常量")
  state.permission = "filter"
  const set: SourceSpan[] = []
  const guards = [state.span]
  for (const { role, span, input } of uses) {
    if (!input || input.span.file !== span.file || input.span.start <= span.start ||
      input.span.start >= input.span.end || input.span.end !== span.end) {
      throw new Error("更新的赋值和键版本比较须分别定位到原输入")
    }
    if (role === "write") set.push(span)
    else guards.push(span)
  }
  if (batch.minItems < 1 || batch.maxItems > 100 || batch.minItems > batch.maxItems || set.length > 32) {
    throw new Error("带前置条件的更新只支持 1 至 100 项、最多 32 个赋值")
  }
  guards.sort((a, b) => a.start - b.start)
  let end = 0
  for (const span of [origin.span, batch.span, ...set, ...guards, origin.execute]) {
    if (span.file !== origin.span.file || span.start < end || span.start >= span.end) {
      throw new Error("前置条件与主键、旧版本须分别位于本次赋值之后和执行之前")
    }
    end = span.end
  }
  const field = state.reference
  if (!field || field.file !== state.span.file || field.start !== state.span.start ||
    field.start >= field.end || field.end >= state.span.end) {
    throw new Error("前置条件的原列须位于比较左侧")
  }
  return state
}

/** 下标只在当前计划内有效。分支名称来自声明，条件与两个执行点分别定位。 */
export function variantCommand(action: Record<string, unknown>, models: ReadonlyMap<string, Model>) {
  if (action.result !== undefined) throw new Error("互斥命令不支持返回结果")
  if ("recovery" in action) throw new Error("互斥命令仅按各支计划核对回执声明")
  const source = text(action.source)
  const tag = text(action.tag)
  const span = location(action.span)
  const tagSpan = location(action.tagSpan)
  const declared = list(action.branches).map(record)
  if (declared.length !== 2) throw new Error("互斥命令须提供完整的两个分支")
  const firstCommand = record(declared[0]!.command)
  const base = models.get(text(firstCommand.model))
  if (!base) throw new Error("互斥命令缺少目标模型")
  const uses: ApiUse[] = []
  const branches = declared.map((raw, index) => {
    const command = record(raw.command)
    if (command.precondition !== undefined) throw new Error("互斥分支不支持更新前置条件")
    if (command.model !== base.origin.name || command.recovery !== null) {
      throw new Error("两支须更新同一模型且不能声明回执")
    }
    const part = batchCommand(command, base, "command", index)
    const { items, minItems, maxItems } = part.batch
    if (items !== firstCommand.items || items === tag || minItems < 1 || minItems > maxItems || maxItems > 100) {
      throw new Error("两支须使用相同的有界集合路径，集合名不能与判别字段重名")
    }
    uses.push(...part.uses)
    return { index, name: text(raw.name), span: location(raw.span), execute: location(raw.execute), batch: part.batch }
  })
  const first = branches[0]!
  const second = branches[1]!
  if (first.name === second.name || spanKey(first.span) === spanKey(second.span) ||
    spanKey(first.execute) === spanKey(second.execute)) {
    throw new Error("互斥分支的声明键和执行点须能分别定位")
  }
  for (const site of [tagSpan, first.span, second.span]) {
    if (site.file !== span.file || site.start < span.start || site.end > span.end) {
      throw new Error("判别字段或分支键不在当前互斥声明内")
    }
  }
  return { modelName: base.origin.name, variant: { source, tag, span, tagSpan, branches }, uses }
}

export type VariantBranch = ReturnType<typeof variantCommand>["variant"]["branches"][number]
