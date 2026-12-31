import type { Declaration, SourceSpan } from "@nowui/compiler"
import { count, flag, list, location, record, text } from "./evidence.js"
import { aggregateQuery, childScope, grouped } from "./grouped.js"
import { creation } from "./creation.js"
import { constraints, requestInput, type InputConstraint } from "./constraints.js"
import { currencyBindings, decimalSpec, type CurrencyBinding, type DecimalSpec } from "./decimal.js"
import { keyGroups, type KeyGroup } from "./keys.js"
import { systemFields, type SystemWrite } from "./system-fields.js"

export interface FieldOrigin extends Declaration {
  moduleId: string
  modelId: string
  model: string
  column: string
  kind: string
  nullable: boolean
  references: string | null
  system?: { readOnly: true; valueKind: "instant" | "int64" }
  targetKey?: { modelId: string; fieldId: string }
  decimal?: DecimalSpec
  maxLength?: number
  min?: number
  max?: number
  createDefault?: null | boolean | number
}

/** 键只在所属字段内有意义。位置随源码版本变化，不能用数组下标识别成员。 */
export interface EnumValue {
  field: FieldOrigin
  key: string
  span: SourceSpan
}

export type FieldSite =
  | { role: "use"; operation: OperationOrigin; use: ApiUse }
  | { role: "systemWrite"; operation: OperationOrigin; write: SystemWrite }

interface FieldDetails {
  items: (FieldOrigin | EnumValue | KeyGroup | CurrencyBinding | FieldSite)[]
  enumValues?: Map<string, EnumValue>
}

function fieldDetails(field: FieldOrigin, raw: unknown): FieldDetails {
  const items: FieldDetails["items"] = [field]
  if (field.kind !== "enum") {
    if (raw !== undefined) throw new Error("非枚举字段不能携带枚举成员")
    return { items }
  }
  const byKey = new Map<string, EnumValue>()
  for (const item of list(raw)) {
    const value = record(item)
    const key = value.key
    if (typeof key !== "string" || !key.length || !key.isWellFormed() || key.includes("\0") || byKey.has(key)) {
      throw new Error("枚举声明需要非空、不重复的合法文本键")
    }
    const span = location(value.span)
    if (span.file !== field.span.file || span.start < field.span.start || span.end > field.span.end) {
      throw new Error("枚举键的位置不在所属字段声明内")
    }
    const member = { field, key, span }
    byKey.set(key, member)
    items.push(member)
  }
  if (!byKey.size) throw new Error("枚举字段缺少值域")
  return { enumValues: byKey, items }
}

export interface OperationOrigin extends Declaration {
  moduleId: string
  kind: "query" | "boundedQuery" | "groupedQuery" | "aggregateQuery" | "command" | "create" | "delete"
  model: Declaration & { moduleId: string; table: string }
  execute: SourceSpan
}

/** 每条关系指向本次 IR 的使用位置，权限用途只描述执行所需的条件。 */
export interface ApiUse {
  role: "read" | "filter" | "order" | "write" | "key" | "version" | "join" | "aggregate" | "generatedKey" | "createDefault"
  path: string
  span: SourceSpan
  field: FieldOrigin
  reference?: SourceSpan
  join?: { from: FieldOrigin; to: FieldOrigin }
  /** 金额投影对应的币种投影路径，不能证明实际取值或授权。 */
  currencyPaths?: readonly string[]
  /** 提交此列时需要读原币种。共用金额按模型统计，包含不在 set 中的金额。 */
  currencyRead?: { field: FieldOrigin; permission: "read"; amountCount: number }
  /** 一次 whereExists 内共用同一子项，另一次调用可以命中不同子项。 */
  exists?: { index: number; span: SourceSpan; rowModelIds: { parent: string; child: string } }
  conditionIndex?: number
  input?: { name: string; span: SourceSpan; optional?: boolean }
  inputConstraint?: InputConstraint
  /** 计划所需的字段用途，不能证明某次请求已获准。 */
  permission?: "filter" | "write" | "read"
  insert?: "insertParent" | "insertChild"
  keySource?: FieldOrigin
  output?: string
  operator?: string
  value?: number | boolean
  stages?: readonly ("parentPage" | "groupTotals" | "groupPreview")[]
  direction?: string
  orderSource?: string
}

function declaration(value: Record<string, unknown>): Declaration {
  return { id: text(value.id), name: text(value.name), span: location(value.span) }
}

function recovery(value: unknown): "receipt" | null {
  if (value === null || value === "receipt") return value
  throw new Error("集合更新计划必须显式提供 recovery，取值为 null 或 receipt")
}

function paging(raw: unknown) {
  const page = record(raw)
  return {
    span: location(page.span), defaultPageSize: count(page.defaultPageSize),
    maxPageSize: count(page.maxPageSize),
  }
}

// 唯一性来自主键条件。即使 limit 为 1，返回的仍是列表。
function readBound(raw: unknown, base: ReturnType<typeof model>, uses: ApiUse[]) {
  const bound = record(raw)
  if (bound.kind === "limit") {
    return { kind: "limit" as const, limit: count(bound.limit), span: location(bound.span) }
  }
  if (bound.kind !== "one" && bound.kind !== "keySet") throw new Error("无法定位查询的读取范围")
  const key = record(bound.key)
  const field = required(base.key)
  if (field.name !== key.field) throw new Error("有界查询的条件未指向当前模型主键")
  const span = location(key.span)
  uses.push({
    role: "filter", path: "action.bound.key", field, span, ...requestInput(field, key),
    operator: bound.kind === "one" ? "equal" : "includes",
  })
  if (bound.kind === "one") return { kind: "one" as const, span }
  return { kind: "keySet" as const, span, minItems: count(bound.minItems), maxItems: count(bound.maxItems) }
}

export function model(value: Record<string, unknown>, index: number) {
  const origin = { ...declaration(value), moduleId: text(value.moduleId), table: text(value.table) }
  const fields = new Map<string, FieldOrigin>()
  const byId = new Map<string, FieldOrigin>()
  const details = new Map<string, FieldDetails>()
  let key: FieldOrigin | undefined
  const declarations = list(value.fields)
  if (declarations.length < 4 || declarations.length > 64) throw new Error("含主键和三个系统字段的模型须为 4 至 64 列")
  for (const item of declarations) {
    const data = record(item)
    const field: FieldOrigin = {
      ...declaration(data), moduleId: origin.moduleId, modelId: origin.id, model: origin.name,
      column: text(data.column), kind: text(data.kind), nullable: flag(data.nullable),
      references: data.references === null ? null : text(data.references),
    }
    constraints(field, data)
    if (field.kind === "decimal") field.decimal = decimalSpec(data.decimal, field.span)
    else if (data.decimal !== undefined) throw new Error("只有小数字段能声明小数精度和币种来源")
    if (fields.has(field.name) || byId.has(field.id)) throw new Error("模型中的字段名或身份重复")
    fields.set(field.name, field)
    byId.set(field.id, field)
    details.set(field.id, fieldDetails(field, data.enumValues))
    if (data.kind === "primaryKey") {
      if (key) throw new Error("模型只能有一个主键")
      key = field
    }
  }
  if (!key) throw new Error("模型缺少主键")
  const system = systemFields(origin, fields)
  const groups = keyGroups(value, origin.id, byId, key.id)
  // 值域可能跨多页，建索引时排好字段、成员和约束，续读只取本页。
  for (const group of groups) {
    for (const { field } of group.fields) required(details.get(field.id)).items.push(group)
    if (group.kind === "partialUnique") required(details.get(group.predicate.field.id)).items.push(group)
  }
  const bindings = currencyBindings(byId)
  for (const binding of bindings) {
    required(details.get(binding.amount.id)).items.push(binding)
    required(details.get(binding.currency.id)).items.push(binding)
  }
  return { index, origin, fields, key, byId, details, keyGroups: groups, currencyBindings: bindings, system }
}

export function required<T>(value: T | undefined): T {
  if (!value) throw new Error("当前计划无法定位所引用的模型或字段")
  return value
}

export function operation(value: Record<string, unknown>, models: Map<string, ReturnType<typeof model>>) {
  const action = record(value.action)
  const kind = action.kind
  if (kind !== "query" && kind !== "boundedQuery" && kind !== "groupedQuery" && kind !== "aggregateQuery" &&
    kind !== "command" && kind !== "create" && kind !== "delete") {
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
      const field = required(base.fields.get(text(item.field)))
      if (role === "key" && field.kind !== "primaryKey" || role === "version" && field.kind !== "version") {
        throw new Error("集合更新和删除须按本模型主键和旧版本匹配")
      }
      if (role === "write" && (field.system || field === base.key)) throw new Error("禁止给主键或系统字段赋值")
      uses.push({
        role, path, span: location(item.span), ...requestInput(field, item, role === "write"),
        permission: role === "write" ? "write" : "filter",
        field,
      })
    }
    assign(action.key, "key", "action.key")
    assign(action.version, "version", "action.version")
    if (kind === "command") list(action.set).forEach((item, i) => assign(item, "write", `action.set[${i}]`))
    const batch = {
      span: location(action.span), items: text(action.items), minItems: count(action.minItems),
      maxItems: count(action.maxItems), ...(kind === "command" ? { recovery: recovery(action.recovery) } : {}),
    }
    return { origin, uses, batch }
  }

  if (kind === "aggregateQuery") return { origin, ...aggregateQuery(action, base) }
  if (kind === "groupedQuery") {
    const child = required(models.get(text(action.childModel)))
    return { origin, paging: paging(action.page), ...grouped(action, base, child) }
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
      if (kind === "boundedQuery") throw new Error("有界查询的投影和排序需要当前模型的直接字段")
      use.join = { from: required(base.fields.get(text(ref.via))), to: required(target.key) }
      if (use.join.from.references !== target.origin.name) throw new Error("关联目标与外键引用不符")
    } else if (target !== base) throw new Error("跨模型读取缺少关联依据")
    if (role !== "filter" && item.inputConstraint !== undefined) throw new Error("投影和排序不能携带请求限制")
    if (role === "read") use.output = text(item.name)
    if (role === "filter") {
      Object.assign(use, requestInput(use.field, item, true))
      use.operator = text(item.operator)
    }
    if (role === "order") use.direction = text(item.direction)
    uses.push(use)
  }
  list(action.projection).forEach((item, i) => read(item, "read", `action.projection[${i}]`))
  if (kind === "query") {
    const filters = list(action.filters)
    const groups = action.exists === undefined ? [] : list(action.exists)
    let remaining = 64 - filters.length
    if (groups.length > remaining) throw new Error("分页筛选和关联存在条件合计不能超过 64 项")
    filters.forEach((item, i) => read(item, "filter", `action.filters[${i}]`))
    for (const [index, raw] of groups.entries()) {
      const predicate = record(raw)
      remaining -= list(predicate.conditions).length
      if (remaining < 0) throw new Error("分页筛选和关联存在条件合计不能超过 64 项")
      const child = required(models.get(text(record(predicate.foreignKey).model)))
      const { foreign, conditions } = childScope(predicate, base, child, `action.exists[${index}]`)
      const exists = {
        index, span: location(predicate.span), rowModelIds: { parent: base.origin.id, child: child.origin.id },
      }
      for (const use of [foreign, ...conditions]) {
        use.exists = exists
        uses.push(use)
      }
    }
  }
  list(action.orderBy).forEach((item, i) => read(item, "order", `action.orderBy[${i}]`))
  if (kind === "boundedQuery") {
    const bounded = {
      bound: readBound(action.bound, base, uses),
      result: text(action.result), resultSpan: location(action.resultSpan),
      resultMaxItems: action.resultMaxItems === null ? null : count(action.resultMaxItems),
    }
    return { origin, uses, bounded }
  }
  return { origin, uses, paging: paging(action.page) }
}
