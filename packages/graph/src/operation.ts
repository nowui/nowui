import type { Declaration, SourceSpan } from "@nowui/compiler"
import type { AuthenticationSite } from "./authentication.js"
import { serviceCalls, type ServiceCall } from "./assembly.js"
import { count, flag, list, location, publicName, record, text } from "./evidence.js"
import { missingResult } from "./error-codes.js"
import { collectionQuery } from "./collection.js"
import { collectionSave } from "./collection-save.js"
import { aggregateQuery, childScope, grouped, totalQuery } from "./grouped.js"
import { creation } from "./creation.js"
import { batchCommand, deleteLock, updatePrecondition, variantCommand } from "./command.js"
import { commandResult } from "./command-result.js"
import { constraints, requestInput, type InputConstraint } from "./constraints.js"
import { currencyBindings, currencyUpdates, decimalSpec, type CurrencyBinding, type CurrencyUpdate, type DecimalSpec } from "./decimal.js"
import { keyGroups, uniqueBound, type KeyGroup } from "./keys.js"
import { ordered, spanKey } from "./locations.js"
import { checkOrder } from "./order.js"
import { maskedProjection, protectedInputs, sensitiveSource } from "./sensitive.js"
import { systemFields, type SystemWrite } from "./system-fields.js"

export interface FieldOrigin extends Declaration {
  moduleId: string
  modelId: string
  model: string
  column: string
  kind: string
  nullable: boolean
  references: string | null
  sensitive?: ReturnType<typeof sensitiveSource>
  system?: { readOnly: true; valueKind: "instant" | "int64" }
  targetKey?: { modelId: string; fieldId: string }
  decimal?: DecimalSpec
  maxLength?: number
  min?: number
  max?: number
  createDefault?: null | boolean | number | string
}

/** 键只在所属字段内有意义。位置随源码版本变化，不能用数组下标识别成员。 */
export interface EnumValue {
  field: FieldOrigin
  key: string
  span: SourceSpan
}

export type Lock = ReturnType<typeof deleteLock> | ReturnType<typeof collectionSave>["lock"]

export type FieldSite =
  | AuthenticationSite
  | { role: "use"; operation: OperationOrigin; use: ApiUse }
  | { role: "lockCandidate"; operation: OperationOrigin; lock: Lock; service?: ServiceCall }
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
  access?: { mode: "public" | "authenticated"; span: SourceSpan }
  moduleId: string
  kind: "query" | "boundedQuery" | "groupedQuery" | "aggregateQuery" | "totalQuery" | "collectionQuery"
    | "command" | "variantCommand" | "create" | "delete" | "collectionSave"
  model: Declaration & { moduleId: string; table: string }
  execute: SourceSpan
}

/** 每条关系指向本次 IR 的使用位置，权限用途只描述执行所需的条件。 */
export interface ApiUse {
  role: "read" | "masked" | "filter" | "order" | "write" | "key" | "version" | "join" | "aggregate" | "generatedKey" | "createDefault"
    | "collectionVersion"
  path: string
  span: SourceSpan
  field: FieldOrigin
  reference?: SourceSpan
  /** 事务内的读取及引用不属于请求字段或公开结果。 */
  localName?: string
  localSource?: { path: string; span: SourceSpan }
  join?: {
    from: FieldOrigin
    to: FieldOrigin
    /** 单值展示要求同一授权覆盖两端的行范围和关联键。判空读取不交付外键。 */
    projection?: {
      required: true
      nullable: boolean
      rowModelIds: { from: string; to: string }
      keyPermission: "join"
      nullCheck?: { fieldId: string; permission: "read" }
    }
  }
  /** 金额投影对应的币种投影路径，不能证明实际取值或授权。 */
  currencyPaths?: readonly string[]
  /** 提交此列时需要读原币种。共用金额按模型统计，包含不在 set 中的金额。 */
  currencyRead?: { field: FieldOrigin; permission: "read"; amountCount: number }
  /** 一次 whereExists 内共用同一子项，另一次调用可以命中不同子项。 */
  exists?: { index: number; span: SourceSpan; rowModelIds: { parent: string; child: string } }
  conditionIndex?: number
  input?: {
    name: string; span: SourceSpan; sourceSpan?: SourceSpan; optional?: boolean; items?: string
    /** 分页条件收到显式 null 时的规则。语句采用条件不证明本次传入了 null。 */
    whenNull?: "isNull" | "reject"
  }
  /** wherePresent 的局部声明和原输入属性。input.span 始终指向实际传参处。 */
  inputAlias?: { span: SourceSpan; sourceSpan: SourceSpan }
  inputConstraint?: InputConstraint
  branchIndex?: number
  protectedInput?: { fieldId: string; input: string; span: SourceSpan; sourceSpan: SourceSpan }
  masked?: ReturnType<typeof maskedProjection>
  /** 计划所需的字段用途，不能证明某次请求已获准。 */
  permission?: "masked" | "filter" | "write" | "read" | "order" | "aggregate"
  insert?: "insertParent" | "insertChild"
  keySource?: FieldOrigin
  /** 返回对象或数组的公开名称。output 是其中的公开字段名。 */
  resultName?: string
  output?: string
  operator?: string
  value?: number | boolean
  stages?: readonly ("parentPage" | "groupTotals" | "groupPreview")[]
  direction?: string
  /** 静态的排序规则。执行记录不含业务值，不能据此还原实际行序。 */
  nulls?: "last"
  orderSource?: string
}

function declaration(value: Record<string, unknown>): Declaration {
  return { id: text(value.id), name: text(value.name), span: location(value.span) }
}

function paging(raw: unknown) {
  const page = record(raw)
  return {
    span: location(page.span), defaultPageSize: count(page.defaultPageSize),
    maxPageSize: count(page.maxPageSize),
  }
}

function pageFilter(use: ApiUse, { inputAlias, ...item }: Record<string, unknown>) {
  const { field, join } = use
  const optional = item.required === undefined || !flag(item.required)
  const operator = text(item.operator)
  if (field.kind === "decimal" || field.kind === "currency") throw new Error("分页暂不支持小数或币种筛选")
  if (join?.from.nullable) throw new Error("分页暂不支持沿可空外键筛选")
  if ((!optional || field.nullable) && (join || operator !== "equal")) {
    throw new Error("必填或可空筛选只支持当前模型直接字段的严格等值")
  }
  if (operator !== "equal" && !(operator === "includes" && field.kind === "text")) {
    throw new Error("分页筛选只支持等值或非空文本包含")
  }
  const { input, inputConstraint } = requestInput(field, item, optional)
  const nullable = inputConstraint?.nullable ?? field.nullable
  use.operator = operator
  use.input = { ...input, whenNull: nullable ? "isNull" : "reject" }
  if (inputAlias !== undefined) {
    const alias = record(inputAlias)
    if (!optional || Object.keys(alias).some(key => key !== "span" && key !== "sourceSpan")) {
      throw new Error("只有 wherePresent 可以记录局部别名的声明和原输入位置")
    }
    use.inputAlias = { span: location(alias.span), sourceSpan: location(alias.sourceSpan) }
  }
  if (inputConstraint) use.inputConstraint = inputConstraint
}

function checkPage(origin: OperationOrigin, page: ReturnType<typeof paging>, uses: ApiUse[]) {
  if (origin.span.file !== origin.execute.file || spanKey(page.span) !== spanKey(origin.execute)) {
    throw new Error("分页须指向根操作的执行点")
  }
  if (page.defaultPageSize < 1 || page.defaultPageSize > page.maxPageSize || page.maxPageSize > 100) {
    throw new Error("分页默认页长须为正数且不能超过页长上限，最多 100 项")
  }
  const names = new Set(["pageIndex", "pageSize", "cursor"])
  const firstOrder = uses.find(use => use.role === "order")?.span.start ?? page.span.start
  const aliases: NonNullable<ApiUse["inputAlias"]>[] = []
  let firstFilter = firstOrder
  let end = origin.span.end
  let existsEnd = end
  for (const use of uses) {
    // 具名谓词可能另处声明，只核对当前链上的 whereExists 和外键位置。
    if (use.role === "join" && use.exists) {
      const site = use.exists.span
      firstFilter = Math.min(firstFilter, site.start)
      if (site.file !== page.span.file || use.span.file !== site.file || site.start < existsEnd ||
        site.end > use.span.start || use.span.end > firstOrder) throw new Error("关联存在筛选须位于声明和排序之间")
      existsEnd = use.span.end
    }
    if (use.role !== "filter" || use.exists) continue
    firstFilter = Math.min(firstFilter, use.span.start)
    if (use.inputAlias) aliases.push(use.inputAlias)
    const input = required(use.input)
    const name = publicName(input.name, "筛选输入")
    if (names.has(name)) throw new Error("筛选输入重复或占用了公共分页字段")
    names.add(name)
    // where 先取行字段，wherePresent 先取请求输入。每次调用必须在上一条件之后。
    const field = required(use.reference)
    const positions = input.optional ? [use.span, input.span, field] : [use.span, field, input.span]
    for (const span of positions) {
      if (span.file !== page.span.file || span.start < end || span.start >= span.end || span.end > firstOrder) {
        throw new Error("分页筛选的调用、输入和原列位置与 where 或 wherePresent 不符")
      }
      end = span.end
    }
  }
  // 声明顺序可以不同于筛选顺序。每个别名从声明到原输入都要独占一段位置。
  let previous = origin.span.end
  for (const { span, sourceSpan } of aliases.sort((a, b) => a.span.start - b.span.start)) {
    if (span.file !== page.span.file || sourceSpan.file !== span.file ||
      span.start < previous || span.start >= span.end || span.end > sourceSpan.start ||
      sourceSpan.start >= sourceSpan.end || sourceSpan.end > firstFilter) {
      throw new Error("wherePresent 别名的声明和原输入位置须在根声明之后、首次筛选之前且不重叠")
    }
    previous = sourceSpan.end
  }
}

/** 编译器已核对同一绑定。只连接本次单行查询的静态位置，不推断错误已发生。 */
function checkMissingPositions(branch: ReturnType<typeof missingResult>, origin: OperationOrigin,
  where: SourceSpan, result: SourceSpan) {
  if (!ordered(origin.span, branch.declarationSpan, branch.bindingSpan, where, origin.execute,
    branch.testSpan, branch.failSpan, result)) {
    throw new Error("未命中分支的错误声明、绑定、读取、判空、失败调用和返回位置须依次对应同一操作")
  }
  const response = branch.responseSpan
  if (response.start >= response.end || response.file === origin.span.file && response.end > origin.span.start) {
    throw new Error("同文件的非空响应字段须在读取操作之前声明")
  }
}

// 主键等值与声明的唯一组合分别核对。即使 limit 为 1，返回的仍是列表。
function readBound(raw: unknown, base: ReturnType<typeof model>, uses: ApiUse[], origin: OperationOrigin,
  response?: SourceSpan) {
  const bound = record(raw)
  if (bound.kind === "uniqueOne" || bound.kind === "uniqueSet") return uniqueBound(bound, base, uses, origin, response)
  if (bound.kind === "limit") {
    return { kind: "limit" as const, limit: count(bound.limit), span: location(bound.span) }
  }
  if (bound.kind !== "one" && bound.kind !== "keySet") throw new Error("无法定位查询的读取范围")
  const key = record(bound.key)
  const field = required(base.key)
  if (field.name !== key.field) throw new Error("有界查询的条件未指向当前模型主键")
  const span = location(key.span)
  const source = requestInput(field, key)
  publicName(source.input.name, "主键输入")
  if (bound.kind === "one") {
    const input = source.input.span
    if (Object.keys(bound).some(k => k !== "kind" && k !== "key") ||
      Object.keys(key).some(k => !["field", "input", "span", "inputSpan"].includes(k))) {
      throw new Error("主键单行读取只允许一个原键等值条件")
    }
    if (input.file !== span.file || input.start <= span.start || input.start >= input.end || input.end > span.end) {
      throw new Error("单行查询的输入位置须在本次主键等值条件内")
    }
  }
  uses.push({
    role: "filter", permission: "filter", path: "action.bound.key", field, span, ...source,
    operator: bound.kind === "one" ? "equal" : "includes",
  })
  if (bound.kind === "one") return { kind: "one" as const, span }
  const minItems = count(bound.minItems), maxItems = count(bound.maxItems)
  if (maxItems < 1 || maxItems > 100 || minItems > maxItems) {
    throw new Error("主键数组上限须在 1 至 100 之间，且不得小于下限")
  }
  return { kind: "keySet" as const, span, minItems, maxItems }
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
    if ("sensitive" in data) field.sensitive = sensitiveSource(field, data.sensitive)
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
    if (group.fields.some(member => member.field.sensitive) && (group.kind !== "unique" || group.fields.length !== 1) ||
      group.kind === "partialUnique" && group.predicate.field.sensitive) {
      throw new Error("受保护文本仅支持非空单列无条件唯一声明")
    }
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

export function operation(value: Record<string, unknown>, models: Map<string, ReturnType<typeof model>>,
  calls = serviceCalls(value.serviceCalls), updates: CurrencyUpdate[] = []) {
  const action = record(value.action)
  const kind = action.kind
  if ("intent" in action || "access" in action || "accessSpan" in action || "parameterSpan" in action) {
    throw new Error("普通操作不能携带认证入口或意图")
  }
  const service = calls.at(-1)?.declaration
  if ("protectedInputs" in action && kind !== "command" && kind !== "query") {
    throw new Error("受保护输入只支持根集合更新和精确分页筛选")
  }
  if (kind !== "query" && kind !== "boundedQuery" && kind !== "groupedQuery" && kind !== "aggregateQuery" &&
    kind !== "totalQuery" && kind !== "collectionQuery" && kind !== "collectionSave" && kind !== "command" &&
    kind !== "variantCommand" && kind !== "create" && kind !== "delete") {
    throw new Error("无法解释此操作种类")
  }
  if (kind !== "delete" && kind !== "collectionSave" && (action.lock !== undefined || calls.some(call => call.lock))) {
    throw new Error("参数锁仅支持集合删除和整组保存")
  }
  if (kind === "delete" && service && (calls.length !== 1 || !calls[0]?.lock || !action.lock)) {
    throw new Error("服务删除须由根操作一次同步传入已锁资源")
  }
  if (action.precondition !== undefined && (kind !== "command" || service || action.recovery !== null ||
    action.result !== undefined)) {
    throw new Error("前置条件只支持无回执且无读回的普通根更新")
  }
  if (action.onMissing !== undefined && kind !== "boundedQuery" && kind !== "collectionQuery") {
    throw new Error("未命中分支只支持根操作按完整键读取单行")
  }
  if (action.missingError !== undefined && kind !== "groupedQuery") throw new Error("分组缺失错误不能用于其他操作")
  if (action.extrema !== undefined && kind !== "aggregateQuery") throw new Error("极值只支持分组限量读取")
  if ((kind === "aggregateQuery" || kind === "groupedQuery") && "extrema" in record(action.aggregate)) {
    throw new Error("极值须属于分组限量查询，不能附加到共用的计数与合计定义")
  }
  const variant = kind === "variantCommand" ? variantCommand(action, models) : undefined
  const modelName = variant?.modelName ?? text(kind === "create" ? record(action.parent).model
    : kind === "collectionQuery" ? record(record(action.key).field).model
    : kind === "collectionSave" ? record(record(action.version).field).model : action.model)
  const base = required(models.get(modelName))
  const origin: OperationOrigin = {
    ...declaration(value), moduleId: text(value.moduleId), kind, model: base.origin, execute: location(value.execute),
  }
  if (kind === "create" && (action.recovery !== "receipt" || !action.recoverySpan)) throw new Error("创建须声明回执及位置")
  if ("recoverySpan" in action && (kind !== "command" && kind !== "create" || action.recovery !== "receipt")) {
    throw new Error("未承诺回执的操作不能携带回执位置")
  }
  if (kind === "collectionQuery") {
    if (service) throw new Error("整组读取须由根操作直接执行")
    const child = required(models.get(text(record(record(action.version).field).model)))
    return { origin, ...collectionQuery(action, origin, base, child) }
  }
  if (kind === "collectionSave") {
    if (service) throw new Error("整组保存须由根操作直接执行")
    const parent = required(models.get(text(record(record(action.key).field).model)))
    return { origin, ...collectionSave(action, origin, parent, base) }
  }
  if (kind === "create") {
    const child = required(models.get(text(record(action.child).model)))
    return { origin, ...creation(action, base, child, origin.execute) }
  }
  if (variant) {
    // 两支可以写同一列，各自按本支赋值核对模型上的全部金额约束。
    for (const branch of variant.variant.branches) {
      updates.push(...currencyUpdates(base.currencyBindings, variant.uses.filter(use => use.branchIndex === branch.index)))
    }
    return { origin, uses: variant.uses, variant: variant.variant }
  }
  if (kind === "command" || kind === "delete") {
    const { batch, uses } = batchCommand(action, base, kind)
    if (kind === "command" && service && batch.recovery !== null) throw new Error("转调更新不支持回执")
    if (action.lock !== undefined) {
      return { origin, batch, uses, lock: deleteLock(action.lock, models, origin, batch, uses, calls[0]) }
    }
    if (action.precondition !== undefined) {
      uses.push(updatePrecondition(action.precondition, base, origin, batch, uses))
    }
    if (kind === "command") updates.push(...currencyUpdates(base.currencyBindings, uses))
    if (kind === "command" && action.result !== undefined) {
      if (batch.recovery !== null) throw new Error("带结果的集合更新不能声明回执")
      const result = commandResult(action.result, base, kind, batch.maxItems, uses)
      return { origin, uses, batch, result }
    }
    return { origin, uses, batch }
  }
  const uses: ApiUse[] = []

  if (kind === "aggregateQuery") return { origin, ...aggregateQuery(action, base) }
  if (kind === "totalQuery") return { origin, ...totalQuery(action, base, origin.span, origin.execute) }
  if (kind === "groupedQuery") {
    const child = required(models.get(text(action.childModel)))
    const page = paging(action.page)
    if (page.defaultPageSize !== 20 || page.maxPageSize !== 100) {
      throw new Error("分组游标页长须默认 20，最多 100")
    }
    return { origin, paging: page, ...grouped(action, base, child, origin.span) }
  }

  // 展示、筛选和排序各保留一次使用，关联两侧的键都需要 join 权限。
  function read(raw: unknown, role: "read" | "filter" | "order", path: string) {
    const item = record(raw)
    const ref = record(item.field)
    const target = required(models.get(text(ref.model)))
    const use: ApiUse = {
      role, permission: role, path, span: location(item.span), reference: location(ref.span),
      field: required(target.fields.get(text(ref.field))),
    }
    if (ref.via != null) {
      if (kind === "boundedQuery") throw new Error("有界查询的投影和排序需要当前模型的直接字段")
      const from = required(base.fields.get(text(ref.via)))
      const to = target.key
      if (from.targetKey?.modelId !== target.origin.id || from.targetKey.fieldId !== to.id) {
        throw new Error("关联目标与外键引用不符")
      }
      use.join = { from, to }
      if (role === "read") {
        use.join.projection = {
          required: true, nullable: from.nullable || use.field.nullable,
          rowModelIds: { from: from.modelId, to: to.modelId }, keyPermission: "join",
        }
        if (from.nullable) use.join.projection.nullCheck = { fieldId: from.id, permission: "read" }
      }
    } else if (target !== base) throw new Error("跨模型读取缺少关联依据")
    if (role !== "filter" && item.inputConstraint !== undefined) throw new Error("投影和排序不能携带请求限制")
    if (role !== "filter" && item.inputAlias !== undefined) throw new Error("投影和排序不能携带输入别名")
    if (role === "read") {
      if (kind === "query" && Object.keys(item).some(key => !["name", "field", "span", "masked"].includes(key))) {
        throw new Error("分页投影只能指定公开名、来源和位置，可空字段也必须返回键")
      }
      if (Boolean(use.field.sensitive) !== ("masked" in item)) {
        throw new Error("脱敏投影必须对应受保护原列，当前不支持交付原文")
      }
      if ("masked" in item) {
        use.masked = maskedProjection(item.masked, use.span, use.reference!)
        use.role = "masked"
        use.permission = "masked"
      }
      use.output = text(item.name)
    }
    if (role === "filter") pageFilter(use, item)
    if (role === "order") {
      if (Object.keys(item).some(key => !["field", "direction", "span"].includes(key)) ||
        Object.keys(ref).some(key => !["model", "field", "via", "span"].includes(key))) {
        throw new Error("排序不能添加计划以外的设置")
      }
      use.direction = text(item.direction)
    }
    uses.push(use)
    return use
  }
  const projection = list(action.projection)
  if (kind === "query" && (!projection.length || projection.length > 32)) {
    throw new Error("分页需要 1 至 32 个投影字段")
  }
  projection.forEach((item, i) => read(item, "read", `action.projection[${i}]`))
  if (kind === "query") {
    if (new Set(uses.map(use => publicName(use.output))).size !== uses.length) {
      throw new Error("分页投影名称不能重复")
    }
    const filters = list(action.filters)
    const groups = action.exists === undefined ? [] : list(action.exists)
    let remaining = 64 - filters.length
    if (groups.length > remaining) throw new Error("分页筛选和关联存在条件合计不能超过 64 项")
    if (filters.length > 62) throw new Error("分页请求除页码和页长外最多支持 62 个筛选输入")
    filters.forEach((item, i) => read(item, "filter", `action.filters[${i}]`))
    protectedInputs(action, uses)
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
  const terms = list(action.orderBy)
  if (terms.length > 32) throw new Error("排序最多支持 32 项")
  const order = terms.map((item, i) => read(item, "order", `action.orderBy[${i}]`))
  if (kind === "boundedQuery") {
    const onMissing = action.onMissing === undefined ? undefined : missingResult(action.onMissing)
    const bound = readBound(action.bound, base, uses, origin, onMissing?.responseSpan)
    const resultSpan = location(action.resultSpan)
    // 组合唯一和条件唯一都以完整 where 为准，声明键序不代表源码中的比较顺序。
    const singleWhere = bound.kind === "one" ? bound.span : bound.kind === "uniqueOne" ? bound.whereSpan : undefined
    if (onMissing) {
      if (!singleWhere || service) throw new Error("未命中分支只支持根操作按完整键读取单行")
      checkMissingPositions(onMissing, origin, singleWhere, resultSpan)
    }
    const bounded = {
      bound, result: publicName(action.result), resultSpan,
      resultMaxItems: action.resultMaxItems === null ? null : count(action.resultMaxItems),
      ...(singleWhere && { resultNullable: !onMissing }),
      ...(onMissing && { onMissing }),
    }
    if (bound.kind === "keySet") {
      const capacity = bounded.resultMaxItems
      if (capacity === null || capacity < bound.maxItems || capacity > 100) {
        throw new Error("主键集合结果容量须覆盖全部请求项且不能超过 100")
      }
    }
    if (bound.kind === "one" || "group" in bound) {
      const keys = ["kind", "model", "projection", "orderBy", "bound", "result", "resultSpan", "resultMaxItems", "onMissing"]
      if (Object.keys(action).some(key => !keys.includes(key)) || base.key.nullable ||
        !projection.length || projection.length > 32 ||
        new Set(uses.filter(use => use.role === "read").map(use => publicName(use.output))).size !== projection.length) {
        throw new Error("按键读取须使用非空主键、同一模型的直接投影和完整键条件")
      }
      if (bound.kind === "uniqueSet") {
        const capacity = bounded.resultMaxItems
        if (capacity === null || capacity < bound.maxItems || capacity > 100 ||
          order.length !== 1 || order[0]?.field !== base.key || order[0].direction !== "asc") {
          throw new Error("复合键集合须能容纳输入上限并按本模型主键升序读取")
        }
      } else if (order.length || bounded.resultMaxItems !== null) {
        throw new Error("单行读取不支持数组容量或排序")
      }
    }
    if (bound.kind === "limit") {
      if (bound.span.file !== origin.execute.file || bound.span.end > origin.execute.start) {
        throw new Error("限量位置须在同一列表执行点之前")
      }
      checkOrder(order, base.key, service ?? origin.span, bound.span)
    } else if (order.length) {
      const start = service ?? origin.span
      const where = bound.kind === "keySet" ? bound.span : bound.kind === "uniqueSet" ? bound.whereSpan : undefined
      if (where && (where.file !== start.file || where.start < start.end || where.end > order[0]!.span.start)) {
        throw new Error("集合筛选须在实际声明之后、排序之前")
      }
      checkOrder(order, base.key, start, origin.execute)
    }
    return { origin, uses, bounded }
  }
  const page = paging(action.page)
  checkOrder(order, base.key, origin.span, page.span)
  checkPage(origin, page, uses)
  return { origin, uses, paging: page }
}
