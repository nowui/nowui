import type { SourceSpan } from "@nowui/compiler"
import type { ServiceCall } from "./assembly.js"
import { requestInput } from "./constraints.js"
import { count, list, location, only, permanentId, publicName, record, text } from "./evidence.js"
import { constantCondition } from "./grouped.js"
import { protectedInputs } from "./sensitive.js"
import { ordered, spanKey } from "./locations.js"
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
    if (role !== "write" && (field.nullable || field.kind !== (role === "key" ? "primaryKey" : "version"))) {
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
    if (!set.length || set.length > 32) throw new Error("集合更新须有 1 至 32 个赋值")
    set.forEach((item, i) => assign(item, "write", `set[${i}]`))
    if (branchIndex !== undefined && "protectedInputs" in action) throw new Error("互斥分支不支持受保护输入")
    protectedInputs(action, uses)
  }
  const batch = {
    span: location(action.span), items: text(action.items), minItems: count(action.minItems),
    maxItems: count(action.maxItems), ...(kind === "command" && { recovery: recovery(action.recovery) }),
    ...(action.recovery === "receipt" && action.recoverySpan != null && { recoverySpan: location(action.recoverySpan) }),
  }
  if (batch.minItems < 1 || batch.maxItems > 100 || batch.minItems > batch.maxItems) {
    throw new Error("集合写入只支持 1 至 100 项")
  }
  return { uses, batch }
}

const statePath = "action.precondition"

export function isPrecondition(use: ApiUse) {
  return use.path === statePath
}

type Batch = ReturnType<typeof batchCommand>["batch"]

// 键、旧版本和可能的状态比较可换序，不能指向赋值或彼此的位置。
export function checkBatchSites(start: SourceSpan, execute: SourceSpan, batch: Batch, uses: ApiUse[], state?: SourceSpan) {
  const set: SourceSpan[] = []
  const guards = state ? [state] : []
  for (const { role, span, input } of uses) {
    if (!input || input.span.file !== span.file || input.span.start <= span.start ||
      input.span.start >= input.span.end || input.span.end !== span.end) {
      throw new Error("赋值和键版本比较须分别定位到原输入")
    }
    if (role === "write") set.push(span)
    else guards.push(span)
  }
  guards.sort((a, b) => a.start - b.start)
  if (!ordered(start, batch.span, ...set, ...guards, execute)) {
    throw new Error("主键、旧版本和前置条件须分别位于本次集合与赋值之后、执行之前")
  }
}

export function updatePrecondition(raw: unknown, base: Model, origin: OperationOrigin, batch: Batch, uses: ApiUse[]) {
  const state = constantCondition(raw, base, statePath)
  if (state.field.kind !== "boolean") throw new Error("更新前置条件只能比较本模型的非空布尔列和布尔常量")
  state.permission = "filter"
  checkBatchSites(origin.span, origin.execute, batch, uses, state.span)
  const field = state.reference
  if (!field || field.file !== state.span.file || field.start !== state.span.start ||
    field.start >= field.end || field.end >= state.span.end) {
    throw new Error("前置条件的原列须位于比较左侧")
  }
  return state
}

// 根文件核对实参，提供方文件核对形参和删除。不能跨文件比较偏移。
function checkLockedCall(service: ServiceCall, origin: OperationOrigin, id: string, slot: string, batch: Batch) {
  const { lock, serviceId, declaration, call, argument, parameter } = service
  if (!serviceId || !permanentId.test(serviceId) || serviceId === origin.id || serviceId === id ||
    service.moduleId === origin.moduleId || service.moduleId !== origin.model.moduleId ||
    !lock || lock.lockId !== id || lock.slot !== slot) {
    throw new Error("带锁删除须由跨包具名 Service 接收本根操作声明的同一把锁和锁槽")
  }
  if (origin.span.file === declaration.file || !ordered(argument, lock.argument) || argument.file !== call.file ||
    argument.start <= call.start || lock.argument.end >= call.end ||
    !ordered(declaration, parameter, lock.parameter, lock.typeSpan, batch.span)) {
    throw new Error("Service 须依次定位原输入、已锁资源的实参和形参及其锁类型")
  }
  return serviceId
}

/** 请求行提供候选键。声明说明要保护哪个资源，无法证明实际归属和获锁。 */
export function deleteLock(raw: unknown, models: ReadonlyMap<string, Model>, origin: OperationOrigin,
  batch: Batch, uses: ApiUse[], service?: ServiceCall) {
  const lock = record(raw)
  only(lock, ["id", "name", "slot", "mode", "keyName", "key", "foreignKey", "input",
    "declarationSpan", "callSpan", "itemsSpan", "inputSpan", "lockedSpan"])
  const id = text(lock.id)
  if (!permanentId.test(id) || lock.mode !== "exclusive") throw new Error("删除锁须有永久身份并使用排他模式")
  const slot = publicName(lock.slot)
  const moduleId = service?.moduleId ?? origin.moduleId
  const serviceId = service && checkLockedCall(service, origin, id, slot, batch)

  function reference(raw: unknown) {
    const ref = record(raw)
    only(ref, ["model", "field", "via", "span"])
    const field = models.get(text(ref.model))?.fields.get(text(ref.field))
    if (!field || ref.via !== null || field.nullable || field.moduleId !== moduleId) {
      throw new Error("锁键须来自同一模块的直接非空字段")
    }
    return { field, span: location(ref.span) }
  }
  const key = reference(lock.key)
  const foreignKey = reference(lock.foreignKey)
  const from = foreignKey.field
  const to = key.field
  const input = publicName(lock.input)
  const keyName = publicName(lock.keyName)
  if (from.modelId !== origin.model.id || from.kind !== "reference" || to.kind !== "primaryKey" ||
    from.targetKey?.modelId !== to.modelId || from.targetKey.fieldId !== to.id ||
    input !== from.name || uses.some(use => use.field.nullable || use.input?.name === input)) {
    throw new Error("锁参数须由本次删除原项的外键直接映射到对应主键")
  }

  const start = service?.declaration ?? origin.span
  checkBatchSites(start, origin.execute, batch, uses)
  const declarationSpan = location(lock.declarationSpan)
  const callSpan = location(lock.callSpan)
  const itemsSpan = location(lock.itemsSpan)
  const inputSpan = location(lock.inputSpan)
  const lockedSpan = location(lock.lockedSpan)
  if (!ordered(origin.span, callSpan, lockedSpan, service?.call ?? batch.span) || !ordered(itemsSpan, inputSpan) ||
    itemsSpan.file !== callSpan.file || itemsSpan.start <= callSpan.start || inputSpan.end >= callSpan.end) {
    throw new Error("锁键映射须在锁调用内，调用先于第二形参和删除")
  }
  const source = foreignKey.span
  if (!ordered(declarationSpan, key.span) || !ordered(source) ||
    service && (declarationSpan.file === origin.span.file || source.file === origin.span.file) ||
    declarationSpan.file === start.file && declarationSpan.start < origin.execute.end && start.start < key.span.end ||
    source.file === start.file && source.start < origin.execute.end && start.start < source.end ||
    source.file === declarationSpan.file && source.start < key.span.end && declarationSpan.start < source.end) {
    throw new Error("锁声明、请求外键与删除操作的源码位置不能相互冒用")
  }
  return {
    status: "declared" as const, moduleId, ...(serviceId && { serviceId }), id, name: publicName(lock.name),
    mode: "exclusive" as const, slot, keyName, key, foreignKey,
    input: { items: batch.items, name: input, span: inputSpan, optional: false as const },
    requirements: {
      rows: [from.modelId, to.modelId], delete: from.modelId,
      filter: [...uses.map(use => use.field.id), from.id, to.id], join: [from.id, to.id],
    },
    declarationSpan, callSpan, itemsSpan, lockedSpan,
  }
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
    if (command.lock !== undefined) throw new Error("互斥分支不支持锁声明")
    if (command.precondition !== undefined) throw new Error("互斥分支不支持更新前置条件")
    if (command.model !== base.origin.name || command.recovery !== null || "recoverySpan" in command) {
      throw new Error("两支须更新同一模型且不能声明回执")
    }
    const part = batchCommand(command, base, "command", index)
    const { items } = part.batch
    if (items !== firstCommand.items || items === tag) {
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
