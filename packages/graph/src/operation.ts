import type { Declaration, SourceSpan } from "@nowui/compiler"
import { count, flag, list, location, record, text } from "./evidence.js"
import { grouped } from "./grouped.js"
import { creation } from "./creation.js"

export interface FieldOrigin extends Declaration {
  moduleId: string
  modelId: string
  model: string
  column: string
  kind: string
  nullable: boolean
  references: string | null
  createDefault?: null | boolean
}

export interface OperationOrigin extends Declaration {
  moduleId: string
  kind: "query" | "groupedQuery" | "command" | "create" | "delete"
  model: Declaration & { moduleId: string; table: string }
  execute: SourceSpan
}

/** 每条关系指向本次 IR 的使用位置，权限用途只描述执行所需的条件。 */
export interface ApiUse {
  role: "read" | "filter" | "order" | "write" | "key" | "version" | "join" | "aggregate" | "generatedKey"
  path: string
  span: SourceSpan
  field: FieldOrigin
  reference?: SourceSpan
  join?: { from: FieldOrigin; to: FieldOrigin }
  input?: { name: string; span: SourceSpan; optional?: boolean }
  insert?: "insertParent" | "insertChild"
  keySource?: FieldOrigin
  output?: string
  operator?: string
  value?: number | boolean
  stages?: readonly ("parentPage" | "groupTotals" | "groupPreview")[]
  direction?: string
}

function declaration(value: Record<string, unknown>): Declaration {
  return { id: text(value.id), name: text(value.name), span: location(value.span) }
}

function input(value: Record<string, unknown>) {
  return { name: text(value.input), span: location(value.inputSpan) }
}

export function model(value: Record<string, unknown>) {
  const origin = { ...declaration(value), moduleId: text(value.moduleId), table: text(value.table) }
  const fields = new Map<string, FieldOrigin>()
  let key: FieldOrigin | undefined
  for (const item of list(value.fields)) {
    const data = record(item)
    const field: FieldOrigin = {
      ...declaration(data), moduleId: origin.moduleId, modelId: origin.id, model: origin.name,
      column: text(data.column), kind: text(data.kind), nullable: flag(data.nullable),
      references: data.references === null ? null : text(data.references),
    }
    if (data.default !== null) {
      field.createDefault = data.default === "null" ? null : flag(record(data.default).boolean)
    }
    if (fields.has(field.name)) throw new Error("模型中的字段名重复")
    fields.set(field.name, field)
    if (data.kind === "primaryKey") key = field
  }
  return { origin, fields, key }
}

export function required<T>(value: T | undefined): T {
  if (!value) throw new Error("当前计划无法定位所引用的模型或字段")
  return value
}

export function operation(value: Record<string, unknown>, models: Map<string, ReturnType<typeof model>>) {
  const action = record(value.action)
  const kind = action.kind
  if (kind !== "query" && kind !== "groupedQuery" && kind !== "command" && kind !== "create" && kind !== "delete") {
    throw new Error("无法解释此操作种类")
  }
  const base = required(models.get(text(kind === "create" ? record(action.parent).model : action.model)))
  const origin: OperationOrigin = {
    ...declaration(value), moduleId: text(value.moduleId), kind, model: base.origin, execute: location(value.execute),
  }
  if (kind === "create") {
    const child = required(models.get(text(record(action.child).model)))
    return { origin, ...creation(action, base, child) }
  }
  const uses: ApiUse[] = []
  if (kind === "command" || kind === "delete") {
    function assign(raw: unknown, role: "key" | "version" | "write", path: string) {
      const item = record(raw)
      uses.push({
        role, path, span: location(item.span), input: input(item),
        field: required(base.fields.get(text(item.field))),
      })
    }
    assign(action.key, "key", "action.key")
    assign(action.version, "version", "action.version")
    if (kind === "command") list(action.set).forEach((item, i) => assign(item, "write", `action.set[${i}]`))
    const batch = {
      span: location(action.span), items: text(action.items), minItems: count(action.minItems),
      maxItems: count(action.maxItems), ...(kind === "command" ? { recovery: text(action.recovery) } : {}),
    }
    return { origin, uses, batch }
  }

  const pagination = record(action.page)
  const paging = {
    span: location(pagination.span), defaultPageSize: count(pagination.defaultPageSize),
    maxPageSize: count(pagination.maxPageSize),
  }
  if (kind === "groupedQuery") {
    const child = required(models.get(text(action.childModel)))
    return { origin, paging, ...grouped(action, base, child) }
  }

  // 展示、按需筛选和排序各保留一次使用，关联两侧的键都需要 join 权限。
  function read(raw: unknown, role: "read" | "filter" | "order", path: string) {
    const item = record(raw)
    const ref = record(item.field)
    const target = required(models.get(text(ref.model)))
    const use: ApiUse = {
      role, path, span: location(item.span), reference: location(ref.span),
      field: required(target.fields.get(text(ref.field))),
    }
    if (ref.via != null) {
      use.join = { from: required(base.fields.get(text(ref.via))), to: required(target.key) }
      if (use.join.from.references !== target.origin.name) throw new Error("关联目标与外键引用不符")
    } else if (target !== base) throw new Error("跨模型读取缺少关联依据")
    if (role === "read") use.output = text(item.name)
    if (role === "filter") {
      use.input = input(item)
      use.operator = text(item.operator)
    }
    if (role === "order") use.direction = text(item.direction)
    uses.push(use)
  }
  list(action.projection).forEach((item, i) => read(item, "read", `action.projection[${i}]`))
  list(action.filters).forEach((item, i) => read(item, "filter", `action.filters[${i}]`))
  list(action.orderBy).forEach((item, i) => read(item, "order", `action.orderBy[${i}]`))
  return { origin, uses, paging }
}
