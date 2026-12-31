import { createHash } from "node:crypto"
import type { CalendarKind } from "./calendar.js"
import { errors, type Field, type Filter, type Input, type Output, type Page } from "./client.js"
import { maxBytes, parseBody } from "./json.js"
import { integer, isText } from "./wire.js"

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
  check(optional === true && nullable === false, "当前分页筛选只接受可省略且不可空的字段")
  if (kind === "boolean") {
    exact(value, "name", "kind", "optional", "nullable")
    return { name, kind, nullable, optional }
  }
  check(kind === "text", "不支持此筛选类型")
  exact(value, "name", "kind", "optional", "nullable", "maxLength")
  return { name, kind, nullable, optional, maxLength: integer(value.maxLength, "maxLength", 1) }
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

function fieldOf(value: unknown): Field {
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

function outputOf(value: unknown, input: Input): Output {
  object(value)
  const name = nameOf(value.name)
  const { kind } = value
  check(Array.isArray(value.fields) && value.fields.length > 0 && value.fields.length <= 64, "输出字段数无效")
  const fields = value.fields.map(fieldOf)
  const columns = new Map(fields.map(field => [field.name, field]))
  check(columns.size === fields.length, "输出字段重复")
  // 编译器已核实币种的持久字段身份。客户端只按同一行的公开别名绑定，允许币种后置。
  for (const field of fields) {
    if (field.kind !== "decimal" || field.currency === undefined) continue
    const unit = columns.get(field.currency)
    check(unit?.kind === "currency" && !unit.nullable, "金额需要同一行明确的币种列")
  }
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
    check(kind === "nullableObject", "单键读取需要可空对象")
    return { kind, name, fields }
  }
  exact(value, "kind", "name", "maxItems", "fields")
  check(kind === "list", "集合读取需要列表")
  const maxItems = integer(value.maxItems, "maxItems", 1, 100)
  if (input.kind === "uuidArray") check(maxItems === input.maxItems, "键集和列表上限不符")
  return { kind, name, maxItems, fields }
}

function operationOf(value: unknown) {
  object(value)
  exact(value, "operationId", "name", "kind", "input", "output", "errors")
  check(value.kind === "query", "只接受已支持的读取候选")
  const name = nameOf(value.name)
  check(!["request", "InputOf", "OutputOf", "ErrorOf", "isApiError", "default", "then"].includes(name),
    "操作名称与公开入口冲突")
  const codes = value.errors
  const known = Object.keys(errors)
  check(Array.isArray(codes) && codes.length === known.length && known.every((code, i) => codes[i] === code),
    "错误合同与当前客户端不符")
  const input = inputOf(value.input)
  return { operationId: id(value.operationId), name, input, output: outputOf(value.output, input), errors: known }
}

export function candidate(source: string) {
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
