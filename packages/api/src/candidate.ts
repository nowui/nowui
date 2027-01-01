import { createHash } from "node:crypto"
import type { CalendarKind } from "./calendar.js"
import type { Column, CursorPage, CursorResult, Field, Filter, Input, Output, Page } from "./client.js"
import { commandErrors, isDeclaredError } from "./error-codes.js"
import { maxBytes, parseBody } from "./json.js"
import type { CreateInput, CreateOutput, CreateRows } from "./creation.js"
import type { Batch, CommandInput, Result } from "./submit.js"
import { validHistory, type Installation, type ReceiptType, type ServiceHistory } from "./receipt.js"
import { integer, isText, queryErrors } from "./wire.js"

export const calendarNames = {
  dateOnly: "DateOnly", timeOnly: "TimeOnly", localDateTime: "LocalDateTime", instant: "Instant"
} satisfies Record<CalendarKind, string>

export function isCalendarKind(kind: unknown): kind is CalendarKind {
  return typeof kind === "string" && Object.hasOwn(calendarNames, kind)
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function object(value: unknown): asserts value is Record<string, unknown> {
  check(value !== null && typeof value === "object" && !Array.isArray(value), "候选需要对象")
}

function exact(value: Record<string, unknown>, ...keys: string[]) {
  check(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
    "候选字段不完整或包含未支持的字段")
}

function id(value: unknown) {
  check(typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value),
    "候选身份需要规范 UUIDv4")
  return value
}

function nameOf(value: unknown) {
  check(typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(value) &&
    !["prototype", "constructor"].includes(value), "公开名称无效")
  return value
}

function filterOf(value: unknown): Filter {
  object(value)
  const name = nameOf(value.name)
  const { kind, nullable, optional } = value
  check(name !== "cursor", "分页筛选不得占用游标字段")
  check(typeof optional === "boolean" && typeof nullable === "boolean", "筛选字段须声明可选性和可空性")
  const common = ["name", "kind", "optional", "nullable"]
  if (kind === "text") {
    exact(value, ...common, "maxLength")
    return { name, kind, nullable, optional, maxLength: integer(value.maxLength, "maxLength", 1) }
  }
  exact(value, ...common)
  if (kind === "boolean") return { name, kind, nullable, optional }
  check(kind === "uuid", "不支持此筛选类型")
  check(!nullable, "分页 UUID 筛选字段不可空")
  return { name, kind, nullable, optional }
}

function pageOf(value: Record<string, unknown>): Page {
  exact(value, "kind", "minPageIndex", "defaultPageIndex", "maxPageIndex", "minPageSize",
    "defaultPageSize", "maxPageSize", "maxOffset", "fields")
  const { minPageIndex, defaultPageIndex, maxPageIndex, minPageSize, maxOffset } = value
  check(minPageIndex === 1 && defaultPageIndex === 1 && maxPageIndex === Number.MAX_SAFE_INTEGER &&
    minPageSize === 1 && maxOffset === 100000, "分页边界与当前协议不符")
  const maxPageSize = integer(value.maxPageSize, "maxPageSize", 1, 100)
  const defaultPageSize = integer(value.defaultPageSize, "defaultPageSize", 1, maxPageSize)
  check(Array.isArray(value.fields) && value.fields.length <= 62, "筛选字段数无效")
  const fields = value.fields.map(filterOf)
  const names = ["pageIndex", "pageSize", ...fields.map(field => field.name)]
  check(new Set(names).size === names.length, "分页输入字段重复")
  return { kind: "page", minPageIndex, defaultPageIndex, maxPageIndex, minPageSize,
    defaultPageSize, maxPageSize, maxOffset, fields }
}

function inputOf(value: unknown): Input {
  object(value)
  const { kind } = value
  if (kind === "page") return pageOf(value)
  if (kind === "cursorPage") {
    exact(value, "kind", "minPageSize", "defaultPageSize", "maxPageSize")
    check(value.minPageSize === 1, "游标页长下限无效")
    const maxPageSize = integer(value.maxPageSize, "maxPageSize", 1, 100)
    const defaultPageSize = integer(value.defaultPageSize, "defaultPageSize", 1, maxPageSize)
    return { kind, minPageSize: 1, defaultPageSize, maxPageSize }
  }
  if (kind === "none") {
    exact(value, "kind")
    return { kind }
  }
  const name = nameOf(value.name)
  if (kind === "uuid") {
    exact(value, "kind", "name")
    return { kind, name }
  }
  check(kind === "uuidArray", "不支持此输入合同")
  exact(value, "kind", "name", "minItems", "maxItems")
  const maxItems = integer(value.maxItems, "maxItems", 1, 100)
  return { kind, name, minItems: integer(value.minItems, "minItems", 0, maxItems), maxItems }
}

function enumValues(values: unknown): string[] {
  check(Array.isArray(values) && values.length > 0, "枚举至少需要一个键")
  // 按编译器的 UTF-8 字节顺序核对。JS 默认排序使用 UTF-16 码元。
  let previous: Buffer | undefined
  for (const key of values) {
    check(isText(key) && key.length > 0, "枚举键必须为非空合法文本")
    const bytes = Buffer.from(key)
    check(!previous || previous.compare(bytes) < 0, "枚举键必须按 UTF-8 升序且不能重复")
    previous = bytes
  }
  return values
}

function fieldOf(value: unknown): Column {
  object(value)
  const name = nameOf(value.name)
  const { kind, nullable } = value
  check(typeof nullable === "boolean", "缺少字段可空性")
  const common = ["name", "kind", "nullable"]
  if (kind === "decimal") {
    const precision = integer(value.precision, "precision", 1, 1000)
    const scale = integer(value.scale, "scale", 0, precision)
    if (Object.hasOwn(value, "currency")) {
      exact(value, ...common, "precision", "scale", "currency")
      return { name, kind, nullable, precision, scale, currency: nameOf(value.currency) }
    }
    exact(value, ...common, "precision", "scale")
    return { name, kind, nullable, precision, scale }
  }
  if (kind === "enum") {
    exact(value, ...common, "values")
    return { name, kind, nullable, values: enumValues(value.values) }
  }
  if (kind === "int64") {
    exact(value, ...common, "min")
    check(value.min === "-9223372036854775808", "长整数下界与当前协议不符")
    return { name, kind, nullable, min: value.min }
  }
  if (kind === "text") {
    exact(value, ...common, "maxLength")
    return { name, kind, nullable, maxLength: integer(value.maxLength, "maxLength", 1) }
  }
  if (kind === "integer") {
    const min = integer(value.min, "min")
    if (Object.hasOwn(value, "max")) {
      exact(value, ...common, "min", "max")
      const max = integer(value.max, "max", min)
      check(max < Number.MAX_SAFE_INTEGER, "安全整数上界应省略 max")
      return { name, kind, nullable, min, max }
    }
    exact(value, ...common, "min")
    return { name, kind, nullable, min }
  }
  exact(value, ...common)
  check(kind === "uuid" || kind === "version" || kind === "boolean" || kind === "currency" || isCalendarKind(kind), "不支持此字段类型")
  if (kind === "version") check(!nullable, "版本字段不可空")
  return { name, kind, nullable }
}

function checkFields(fields: Field[]) {
  const columns = new Map(fields.map(field => [field.name, field]))
  check(columns.size === fields.length, "合同字段重复")
  // 编译器已核实币种的持久字段身份。客户端只按同一行的公开别名绑定，允许币种后置。
  for (const field of fields) {
    if (field.kind !== "decimal" || field.currency === undefined) continue
    const unit = columns.get(field.currency)
    check(unit?.kind === "currency" && !unit.nullable, "金额需要同一行明确的币种列")
  }
}

function totalsOf(count: unknown, total: unknown): Pick<CursorResult, "count" | "sum"> {
  object(count)
  exact(count, "name", "kind", "nullable", "min")
  check(count.kind === "int64" && count.min === "1" && count.nullable === false, "分组计数需要正长整数")
  const sum = fieldOf(total)
  check(sum.kind === "int64" && !sum.nullable, "分组合计需要非空长整数")
  return {
    count: { name: nameOf(count.name), kind: "int64", nullable: false, min: "1" },
    sum: { ...sum, nullable: false }
  }
}

function outputFields(input: Input, kind: unknown, fields: unknown[]): Field[] {
  // 只有无输入的分组键、计数、合计三列列表允许正计数。普通长整数列始终保留完整范围。
  if (input.kind === "none" && kind === "list" && fields.length === 3) {
    const [first, second, third] = fields
    object(second)
    if (second.min === "1") {
      const key = fieldOf(first)
      check(key.kind === "uuid" && !key.nullable, "分组键需要非空 UUID")
      const { count, sum } = totalsOf(second, third)
      return [key, count, sum]
    }
  }
  return fields.map(fieldOf)
}

function cursorResult(value: Record<string, unknown>, input: CursorPage, fields: Field[]): CursorResult {
  exact(value, "kind", "name", "maxItems", "fields", "count", "sum", "preview", "hasMore", "next")
  check(value.kind === "cursorPage" && value.name === "list" && value.maxItems === input.maxPageSize,
    "游标结果形状或页长不符")
  const { count, sum } = totalsOf(value.count, value.sum)
  const { preview } = value
  const hasMore = fieldOf(value.hasMore)
  check(hasMore.kind === "boolean" && !hasMore.nullable, "预览标志需要非空布尔值")
  const next = fieldOf(value.next)
  check(next.kind === "text" && next.name === "next" && next.nullable && next.maxLength === 4096,
    "父页游标合同不符")
  object(preview)
  exact(preview, "name", "maxItems", "fields")
  const previewName = nameOf(preview.name)
  const names = [...fields.map(field => field.name), count.name, sum.name, previewName, hasMore.name]
  check(names.length <= 32 && new Set(names).size === names.length, "父行字段名重复或过多")
  check(Array.isArray(preview.fields) && preview.fields.length > 0 && preview.fields.length <= 32, "预览字段数无效")
  const items = preview.fields.map(fieldOf)
  checkFields(items)
  return {
    kind: "cursorPage", name: "list", maxItems: input.maxPageSize, fields,
    count, sum,
    preview: { name: previewName, maxItems: integer(preview.maxItems, "maxItems", 1, 100), fields: items },
    hasMore: { name: hasMore.name, kind: "boolean", nullable: false },
    next: { name: "next", kind: "text", nullable: true, maxLength: 4096 }
  }
}

function outputOf(value: unknown, input: Input): Output {
  object(value)
  const name = nameOf(value.name)
  const { kind } = value
  check(Array.isArray(value.fields) && value.fields.length > 0 && value.fields.length <= 64, "输出字段数无效")
  const fields = outputFields(input, kind, value.fields)
  checkFields(fields)
  if (input.kind === "cursorPage") return cursorResult(value, input, fields)
  if (input.kind === "page") {
    exact(value, "kind", "name", "maxItems", "fields", "total")
    check(kind === "page" && name === "list" && value.maxItems === input.maxPageSize, "分页结果形状或上限不符")
    object(value.total)
    exact(value.total, "kind", "name", "nullable", "min")
    const total = value.total
    check(total.kind === "int64" && total.name === "total" && total.nullable === false && total.min === "0",
      "分页总数必须是非负长整数")
    return { kind, name, fields, maxItems: input.maxPageSize,
      total: { kind: total.kind, name: total.name, nullable: total.nullable, min: total.min } }
  }
  if (input.kind === "uuid") {
    exact(value, "kind", "name", "fields")
    check(kind === "object" || kind === "nullableObject", "单键读取需要单行对象")
    return { kind, name, fields }
  }
  exact(value, "kind", "name", "maxItems", "fields")
  check(kind === "list", "集合读取需要列表")
  const maxItems = integer(value.maxItems, "maxItems", 1, 100)
  if (input.kind === "uuidArray") check(maxItems === input.maxItems, "键集和列表上限不符")
  return { kind, name, maxItems, fields }
}

function creationRows(value: Record<string, unknown>, minimum: number): CreateRows {
  const maxItems = integer(value.maxItems, "maxItems", 1, 100)
  const minItems = integer(value.minItems, "minItems", minimum, maxItems)
  check(Array.isArray(value.fields) && value.fields.length >= 1 && value.fields.length <= 32, "创建字段数无效")
  const fields = value.fields.map(raw => {
    object(raw)
    const { optional, ...rule } = raw
    const field = fieldOf(rule)
    check(typeof optional === "boolean", "创建字段缺少可选性")
    if (field.kind === "boolean") return { ...field, kind: field.kind, optional }
    check(field.kind === "text" || field.kind === "integer", "不支持此创建字段")
    return { ...field, optional }
  })
  checkFields(fields)
  return { name: nameOf(value.name), minItems, maxItems, fields }
}

// 仅核对公开形状。独立核对资格和存储版本由受信装配另验。
export function creationContract(value: unknown, result: unknown): { input: CreateInput, output: CreateOutput } {
  object(value)
  exact(value, "kind", "name", "minItems", "maxItems", "maxTotalItems", "fields", "child")
  check(value.kind === "batchCreate" && value.maxTotalItems === 100, "创建类型或总量上限不符")
  const parent = creationRows(value, 1)
  object(value.child)
  exact(value.child, "name", "minItems", "maxItems", "fields")
  const child = creationRows(value.child, 0)
  check(!parent.fields.some(field => field.name === child.name), "父项字段与子数组重名")
  check(parent.minItems * (1 + child.minItems) <= value.maxTotalItems, "创建最少项数超出总量")
  object(result)
  exact(result, "kind", "name", "maxItems", "fields")
  const maxItems = parent.maxItems
  check(result.maxItems === maxItems, "创建结果上限须与父项一致")
  check(result.kind === "list" && Array.isArray(result.fields) && result.fields.length === 1,
    "创建结果只允许一个父项主键")
  const field = fieldOf(result.fields[0])
  check(field.kind === "uuid" && !field.nullable, "创建结果需要非空主键")
  return {
    input: { kind: "batchCreate", ...parent, maxTotalItems: value.maxTotalItems, child },
    output: { kind: "list", name: nameOf(result.name), maxItems,
      fields: [{ name: field.name, kind: "uuid", nullable: false }] }
  }
}

function batchOf(value: unknown, branch = false): Batch {
  object(value)
  exact(value, "kind", "name", "minItems", "maxItems", "fields")
  const { kind } = value
  check(kind === "batchUpdate" || (!branch && kind === "batchDelete"), "不支持此集合命令")
  const maxItems = integer(value.maxItems, "maxItems", 1, 100)
  const minItems = integer(value.minItems, "minItems", 1, maxItems)
  check(Array.isArray(value.fields), "命令需要字段合同")
  if (kind === "batchDelete") check(value.fields.length === 2, "删除只能提供主键和旧版本")
  else if (branch) check(value.fields.length === 3, "互斥分支需要主键、版本和一个赋值列")
  else check(value.fields.length >= 3 && value.fields.length <= 34, "更新需要主键、版本和一至三十二个赋值列")
  const fields = value.fields.map((raw: unknown, index) => {
    object(raw)
    const { optional, ...rule } = raw
    const field = fieldOf(rule)
    check(optional === (!branch && index >= 2), "命令字段的可选性不符")
    if (index < 2) {
      check(field.kind === (index === 0 ? "uuid" : "version") && !field.nullable, "需要非空主键与旧版本")
    } else {
      check(field.kind !== "uuid" && field.kind !== "version", "不支持给主键、外键或版本赋值")
      if (field.kind === "decimal" && field.currency !== undefined) check(!field.nullable, "不支持更新可空金额")
    }
    return { ...field, optional }
  })
  checkFields(fields)
  return { kind, name: nameOf(value.name), minItems, maxItems, fields }
}

function commandInput(value: unknown): CommandInput {
  object(value)
  if (value.kind !== "variantUpdate") return batchOf(value)
  exact(value, "kind", "name", "tag", "branches")
  const tag = nameOf(value.tag)
  check(Array.isArray(value.branches) && value.branches.length === 2, "互斥更新需要两个分支")
  const branches = value.branches.map(branch => {
    object(branch)
    exact(branch, "name", "input")
    const input = batchOf(branch.input, true)
    check(tag !== input.name, "判别字段不能与集合重名")
    return { name: nameOf(branch.name), input }
  })
  const [first, second] = branches
  check(first && second && first.name !== second.name, "分支名称重复")
  check(first.input.name === second.input.name, "分支需要同一集合路径")
  return { kind: value.kind, name: nameOf(value.name), tag, branches }
}

function resultOf(value: unknown, batch: CommandInput): Result {
  object(value)
  if (value.kind === "void") {
    exact(value, "kind")
    return { kind: "void" }
  }
  check(batch.kind === "batchUpdate", "删除和互斥更新只交付空确认")
  exact(value, "kind", "name", "maxItems", "fields")
  check(value.kind === "list" && value.maxItems === batch.maxItems, "命令结果容量须与原批次一致")
  check(Array.isArray(value.fields) && value.fields.length === 2, "更新结果只能交付主键与新版本")
  const fields = value.fields.map(fieldOf)
  checkFields(fields)
  check(fields.some(f => f.kind === "uuid" && !f.nullable) && fields.some(f => f.kind === "version"),
    "更新结果需要非空主键与新版本")
  return { kind: value.kind, name: nameOf(value.name), maxItems: value.maxItems, fields }
}

function operationOf(value: unknown) {
  object(value)
  const properties = ["operationId", "name", "kind", "input", "output", "errors"]
  const operationId = id(value.operationId)
  const name = nameOf(value.name)
  check(!["request", "InputOf", "OutputOf", "ErrorOf", "isApiError", "default", "then"].includes(name),
    "操作名称与公开入口冲突")
  const codes = value.errors
  const known = Object.keys(value.kind === "command" ? commandErrors : queryErrors)
  check(Array.isArray(codes) && known.every((code, i) => codes[i] === code),
    "错误合同与当前客户端不符")
  if (value.kind === "command") {
    check(codes.length === known.length, "命令错误合同不符")
    exact(value, ...properties, "recovery")
    check(value.recovery === null || value.recovery === "receipt", "不支持承诺恢复的命令")
    object(value.input)
    if (value.recovery === "receipt" && value.input.kind === "batchCreate") {
      return { operationId, name, kind: "command" as const, recovery: "receipt" as const,
        ...creationContract(value.input, value.output), errors: known }
    }
    const input = commandInput(value.input)
    const output = resultOf(value.output, input)
    if (value.recovery === "receipt") {
      check(input.kind === "batchUpdate" && output.kind === "void" &&
        input.fields.every(field => field.kind !== "currency" && !(field.kind === "decimal" && field.currency)),
        "回执只支持不含币种的无输出更新")
      return { operationId, name, kind: "command" as const, recovery: "receipt" as const,
        input: { ...input, kind: input.kind }, output, errors: known }
    }
    return { operationId, name, kind: "command" as const, input, output, errors: known }
  }
  exact(value, ...properties)
  check(value.kind === "query", "操作类型无效")
  const input = inputOf(value.input)
  const query = { operationId, name, kind: "query" as const, input, output: outputOf(value.output, input) }
  if (query.output.kind === "cursorPage" || query.output.kind === "object") {
    const declaredError = codes[known.length]
    check(codes.length === known.length + 1 && isDeclaredError(declaredError), "该查询须声明一个合法的额外错误")
    return { ...query, errors: [...known, declaredError], declaredError }
  }
  check(codes.length === known.length, "查询错误合同不符")
  return { ...query, errors: known }
}

function parseCandidate(source: string) {
  const value = parseBody(source)
  object(value)
  exact(value, "formatVersion", "candidateId", "providerApplicationId", "consumerProjectId",
    "target", "buildId", "maxRequestBytes", "maxResponseBytes", "operations")
  check(value.formatVersion === 1 && value.maxRequestBytes === maxBytes && value.maxResponseBytes === maxBytes,
    "候选版本或正文上限不符")
  const { target, buildId, candidateId } = value
  check(target === "web" || target === "app", "缺少明确的客户端目标")
  check(typeof buildId === "string" && /^[0-9a-f]{64}$/.test(buildId), "构建标识无效")
  const bytes = JSON.stringify({ ...value, candidateId: "" })
  check(typeof candidateId === "string" && createHash("sha256").update(bytes).digest("hex") === candidateId,
    "候选摘要不符")
  const context = {
    providerApplicationId: id(value.providerApplicationId), consumerProjectId: id(value.consumerProjectId),
    target, buildId, candidateId
  }
  check(Array.isArray(value.operations) && value.operations.length > 0, "没有获准操作")
  const operations = value.operations.map(operationOf)
  check(new Set(operations.map(op => op.operationId)).size === operations.length &&
    new Set(operations.map(op => op.name)).size === operations.length, "操作身份或导出名称重复")
  return { context, operations }
}

export function candidate(source: string) {
  const { context, operations } = parseCandidate(source)
  return { context, operations: operations.map(op => {
    check(op.recovery !== "receipt", "不支持承诺恢复的命令")
    return op
  }) }
}

// 受信装配专用。候选摘要不能代替同版操作批准、独立核对批准和连续历史证明。
type Context = Readonly<ReturnType<typeof candidate>["context"]>
type ReceiptAuthority = {
  // 两项分别核准，不用命令的批准代替只读核对。宿主只在绑定本次候选与根时返回同一对象。
  approve: (context: Context) => Context | undefined
  approveCheck: (context: Context, type: ReceiptType) => ReceiptType | undefined
  history: (context: Context, type: ReceiptType) => ServiceHistory | undefined
}

export function receiptCandidate(source: string, authority: ReceiptAuthority) {
  const { context, operations } = parseCandidate(source)
  Object.freeze(context)
  check(authority.approve(context) === context, "缺少同版候选批准")
  const receipts = new Map<string, Installation>()
  for (const op of operations) {
    if (op.recovery !== "receipt") continue
    const type = Object.freeze({ providerApplicationId: context.providerApplicationId, operationId: op.operationId })
    check(authority.approveCheck(context, type) === type, "缺少独立核对批准")
    const history = authority.history(context, type)
    check(history && validHistory(history, op), "缺少同版独立核对批准或服务历史")
    const { domain, environment, targetDigest, epoch, normalization } = history
    const service = Object.freeze({ domain, environment, targetDigest, epoch, normalization,
      capability: Object.freeze({ ...history.capability }) })
    if (op.input.kind === "batchCreate") {
      op.input.child.fields.forEach(Object.freeze)
      Object.freeze(op.input.child.fields)
      Object.freeze(op.input.child)
    }
    if (op.output.kind === "list") {
      Object.freeze(op.output.fields[0])
      Object.freeze(op.output.fields)
    }
    for (const field of op.input.fields) {
      if (field.kind === "enum") Object.freeze(field.values)
      Object.freeze(field)
    }
    Object.freeze(op.input.fields)
    Object.freeze(op.input)
    Object.freeze(op.output)
    Object.freeze(op.errors)
    receipts.set(op.operationId, Object.freeze({ context, command: Object.freeze(op), service }))
  }
  check(receipts.size > 0, "缺少回执命令")
  return { context, operations, installation: (operationId: string) => receipts.get(operationId) }
}
