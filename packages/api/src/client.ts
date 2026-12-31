import type { CalendarKind, calendarDecoder } from "./calendar.js"
import type { decodeDecimal } from "./decimal.js"
import { checkSize, readResponse } from "./json.js"
import { booleanValue, currency, data, enumValue, integer, invalid, key, plain, text } from "./wire.js"

export type Filter = { name: string, optional: true, nullable: false } & (
  | { kind: "boolean" }
  | { kind: "text", maxLength: number }
)

export type Page = {
  kind: "page", minPageIndex: number, defaultPageIndex: number, maxPageIndex: number,
  minPageSize: number, defaultPageSize: number, maxPageSize: number, maxOffset: number,
  fields: Filter[]
}

export type Input =
  | Page
  | { kind: "none" }
  | { kind: "uuid", name: string }
  | { kind: "uuidArray", name: string, minItems: number, maxItems: number }

export type Field = { name: string, nullable: boolean } & (
  | { kind: "uuid" | "version" | "boolean" | "currency" | CalendarKind }
  | { kind: "decimal", precision: number, scale: number, currency?: string }
  | { kind: "enum", values: string[] }
  | { kind: "int64", min: "-9223372036854775808" }
  | { kind: "integer", min: number, max?: number }
  | { kind: "text", maxLength: number }
)

export type Output = { name: string, fields: Field[] } & (
  | { kind: "nullableObject" }
  | { kind: "list", maxItems: number }
  | { kind: "page", maxItems: number, total: { name: "total", kind: "int64", nullable: false, min: "0" } }
)

type Query = { operationId: string, input: Input, output: Output }
type Send = (operationId: string, buildId: string, body: string) => Promise<Response>

export const errors = {
  INVALID_INPUT: 400, LIMIT: 413, FORBIDDEN: 403, BUILD_MISMATCH: 409,
  DATABASE_UNVERIFIED: 503, OVERLOADED: 503, EXECUTION_FAILED: 500
}

const offsetLimit = Symbol()

type PageRange = { offset: bigint, size: bigint }
type Encoded = { body: string, page?: PageRange }

function encodePage(input: Page, value: object): Encoded {
  const allowed = new Set(["pageIndex", "pageSize", ...input.fields.map(field => field.name)])
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) invalid("input", "包含未声明的字段")
  }
  // 只用生效值计算范围，请求保留调用方确实提供的属性。
  const fields: Record<string, number | boolean | string> = {}
  let index = input.defaultPageIndex
  let size = input.defaultPageSize
  if (Object.hasOwn(value, "pageIndex")) {
    index = integer(data(value, "pageIndex", "input"), "pageIndex", input.minPageIndex, input.maxPageIndex)
    fields.pageIndex = index
  }
  if (Object.hasOwn(value, "pageSize")) {
    size = integer(data(value, "pageSize", "input"), "pageSize", input.minPageSize, input.maxPageSize)
    fields.pageSize = size
  }
  const offset = BigInt(index - 1) * BigInt(size)
  if (offset > BigInt(input.maxOffset)) throw offsetLimit
  for (const field of input.fields) {
    if (!Object.hasOwn(value, field.name)) continue
    const raw = data(value, field.name, "input")
    fields[field.name] = field.kind === "boolean"
      ? booleanValue(raw, field.name)
      : text(raw, field.name, field.maxLength)
  }
  const body = JSON.stringify(fields)
  checkSize(body)
  return { body, page: { offset, size: BigInt(size) } }
}

function encode(input: Input, value: unknown): Encoded {
  plain(value, "input")
  if (input.kind === "page") return encodePage(input, value)
  if (Reflect.ownKeys(value).length !== (input.kind === "none" ? 0 : 1)) invalid("input", "字段不符")
  if (input.kind === "none") return { body: "{}" }
  const raw = data(value, input.name, "input")
  if (input.kind === "uuid") return { body: JSON.stringify({ [input.name]: key(raw, input.name) }) }
  if (!Array.isArray(raw) || raw.length < input.minItems || raw.length > input.maxItems ||
      Reflect.ownKeys(raw).length !== raw.length + 1) invalid(input.name, "数组不符合合同")
  const keys = []
  for (let i = 0; i < raw.length; i++) keys.push(key(data(raw, String(i), input.name), input.name))
  const body = JSON.stringify({ [input.name]: keys })
  checkSize(body)
  return { body }
}

function int64(value: unknown, name: string, min: bigint) {
  if (typeof value !== "string" || !/^(0|-?[1-9]\d{0,18})$/.test(value)) invalid(name, "整数编码无效")
  const number = BigInt(value)
  if (number < min || number > 9223372036854775807n) invalid(name, "整数越界")
  return number
}

type Decoders = { calendar?: ReturnType<typeof calendarDecoder>, decimal?: typeof decodeDecimal }

function scalar(field: Field, value: unknown, decoders: Decoders) {
  if (value === null && field.nullable) return null
  switch (field.kind) {
    case "uuid": return key(value, field.name)
    case "enum": return enumValue(value, field.name, field.values)
    case "int64": return int64(value, field.name, BigInt(field.min))
    case "integer": return integer(value, field.name, field.min, field.max)
    case "boolean": return booleanValue(value, field.name)
    case "currency": return currency(value, field.name)
    case "decimal":
      if (!decoders.decimal) invalid(field.name, "缺少小数解码器")
      return decoders.decimal(field, value, field.name)
    case "text": return text(value, field.name, field.maxLength)
    case "version": return int64(value, field.name, 1n)
    case "dateOnly":
    case "timeOnly":
    case "localDateTime":
    case "instant":
      if (!decoders.calendar) invalid(field.name, "缺少日期时间解码器")
      return decoders.calendar(field.kind, value, field.name)
  }
}

export function row(fields: Field[], value: unknown, decoders: Decoders = {}) {
  plain(value, "row")
  if (Object.keys(value).length !== fields.length) invalid("row", "字段不符")
  const result: Record<string, unknown> = {}
  for (const field of fields) result[field.name] = scalar(field, data(value, field.name, field.name), decoders)
  return Object.freeze(result)
}

function decode(output: Output, body: unknown, page: PageRange | undefined, decoders: Decoders) {
  plain(body, "output")
  if (Object.keys(body).length !== (output.kind === "page" ? 2 : 1)) invalid("output", "字段不符")
  const value = data(body, output.name, "output")
  if (output.kind === "nullableObject") {
    return Object.freeze({ [output.name]: value === null ? null : row(output.fields, value, decoders) })
  }
  if (!Array.isArray(value) || value.length > output.maxItems) invalid(output.name, "结果条数越界")
  let total: bigint | undefined
  if (output.kind === "page") {
    if (!page) invalid("output", "缺少请求的分页范围")
    total = int64(data(body, output.total.name, "output"), output.total.name, 0n)
    const remaining = total > page.offset ? total - page.offset : 0n
    const count = remaining < page.size ? remaining : page.size
    if (BigInt(value.length) !== count) invalid(output.name, "本页行数与总数不符")
  }
  const list = Object.freeze(value.map(item => row(output.fields, item, decoders)))
  return total === undefined ? Object.freeze({ [output.name]: list }) : Object.freeze({ list, total })
}

export function rejected<Code extends string>(codes: Record<Code, number>, status: number, body: unknown) {
  plain(body, "error")
  if (Object.keys(body).length !== 1) invalid("error", "字段不符")
  const code = data(body, "code", "error")
  if (typeof code !== "string" || !knownCode(codes, code) || codes[code] !== status) invalid("error", "错误合同不符")
  return code
}

function knownCode<Code extends string>(codes: Record<Code, number>, code: string): code is Code {
  return Object.hasOwn(codes, code)
}

type Failure = (code: keyof typeof errors | "CONFLICT" | "COMMIT_UNKNOWN", outcome?: "committed") => Error
export type Call = (input: unknown, failure: Failure) => Promise<unknown>

export function queries(buildId: string, send: Send, decoders: Decoders = {}) {
  if (typeof send !== "function") throw new TypeError("缺少可信查询宿主")
  return (query: Query): Call => async (input, failure) => {
    let encoded: Encoded
    try {
      encoded = encode(query.input, input)
    } catch (error) {
      throw failure(error === offsetLimit ? "LIMIT" : "INVALID_INPUT")
    }
    let code: keyof typeof errors
    try {
      const response = await send(query.operationId, buildId, encoded.body)
      const body = await readResponse(response)
      if (response.status === 200) return decode(query.output, body, encoded.page, decoders)
      code = rejected(errors, response.status, body)
    } catch {
      code = "EXECUTION_FAILED"
    }
    throw failure(code)
  }
}

// 每个操作只在装配时决定传输和编解码方式，调用者不能替换宿主。
export function createClient() {
  const calls = new WeakMap<object, Call>()
  const owners = new WeakMap<object, object>()
  function isApiError(handle: object, value: unknown) {
    return calls.has(handle) && value !== null && typeof value === "object" && owners.get(value) === handle
  }
  function operation(call: Call) {
    const handle = Object.freeze({})
    calls.set(handle, call)
    return handle
  }
  async function request(handle: object, input: unknown) {
    const failure: Failure = (code, outcome) => {
      const error = Object.freeze(Object.assign(new Error(code), outcome ? { code, outcome } : { code }))
      owners.set(error, handle)
      return error
    }
    const call = calls.get(handle)
    if (!call) throw failure("FORBIDDEN")
    return call(input, failure)
  }
  return { operation, request, isApiError }
}
