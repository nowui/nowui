import { authorizeCall, waitForHost, type Authorize, type Context, type Ticket } from "./authorization.js"
import { readBody } from "./body.js"
import type { CalendarKind, calendarDecoder } from "./calendar.js"
import type { decodeDecimal } from "./decimal.js"
import { checkSize, maxBytes, parseBody } from "./json.js"
import { booleanValue, currency, data, enumValue, integer, invalid, key, plain, queryErrors, text } from "./wire.js"

export type Filter = { name: string, optional: boolean } & (
  | { kind: "uuid", nullable: false }
  | { kind: "boolean", nullable: boolean }
  | { kind: "text", nullable: boolean, maxLength: number }
)

export type Page = {
  kind: "page", minPageIndex: number, defaultPageIndex: number, maxPageIndex: number,
  minPageSize: number, defaultPageSize: number, maxPageSize: number, maxOffset: number,
  fields: Filter[]
}

export type CursorPage = {
  kind: "cursorPage", minPageSize: number, defaultPageSize: number, maxPageSize: number
}

export type Input =
  | Page
  | CursorPage
  | { kind: "none" }
  | { kind: "uuid", name: string }
  | { kind: "uuidArray", name: string, minItems: number, maxItems: number }

export type Column = { name: string, nullable: boolean } & (
  | { kind: "uuid" | "version" | "boolean" | "currency" | CalendarKind }
  | { kind: "decimal", precision: number, scale: number, currency?: string }
  | { kind: "enum", values: string[] }
  | { kind: "int64", min: "-9223372036854775808" }
  | { kind: "integer", min: number, max?: number }
  | { kind: "text", maxLength: number }
)

type Count = { name: string, kind: "int64", nullable: false, min: "1" }
export type Field = Column | Count

export type CursorResult = {
  kind: "cursorPage", name: string, fields: Field[], maxItems: number,
  count: Count,
  sum: { name: string, kind: "int64", nullable: false, min: "-9223372036854775808" },
  preview: { name: string, maxItems: number, fields: Field[] },
  hasMore: { name: string, kind: "boolean", nullable: false },
  next: { name: "next", kind: "text", nullable: true, maxLength: 4096 }
}

export type Output = CursorResult | ({ name: string, fields: Field[] } & (
  | { kind: "object" }
  | { kind: "nullableObject" }
  | { kind: "list", maxItems: number }
  | { kind: "page", maxItems: number, total: { name: "total", kind: "int64", nullable: false, min: "0" } }
))

type Query = { operationId: string, input: Input, output: Output, declaredError?: string }
type Send = (ticket: Ticket, body: string) => Promise<Response>

const offsetLimit = Symbol()

type PageRange = { offset: bigint, size: bigint }
type Encoded = { body: string, page?: PageRange, cursorSize?: number }

function encodeCursor(input: CursorPage, value: object): Encoded {
  for (const name of Reflect.ownKeys(value)) {
    if (name !== "cursor" && name !== "pageSize") invalid("input", "包含未声明的字段")
  }
  const fields: { cursor?: string, pageSize?: number } = {}
  if (Object.hasOwn(value, "cursor")) fields.cursor = text(data(value, "cursor", "input"), "cursor", 4096)
  if (Object.hasOwn(value, "pageSize")) {
    fields.pageSize = integer(data(value, "pageSize", "input"), "pageSize", input.minPageSize, input.maxPageSize)
  }
  const body = JSON.stringify(fields)
  checkSize(body)
  return { body, cursorSize: fields.pageSize ?? input.defaultPageSize }
}

function encodePage(input: Page, value: object): Encoded {
  const allowed = new Set(["pageIndex", "pageSize", ...input.fields.map(field => field.name)])
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) invalid("input", "包含未声明的字段")
  }
  // 只用生效值计算范围，请求保留调用方确实提供的属性。
  const fields: Record<string, unknown> = {}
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
    // 仅可选字段缺项时跳过。显式 null 仍须核对可空性。
    if (field.optional && !Object.hasOwn(value, field.name)) continue
    fields[field.name] = scalar(field, data(value, field.name, "input"))
  }
  const body = JSON.stringify(fields)
  checkSize(body)
  return { body, page: { offset, size: BigInt(size) } }
}

function encode(input: Input, value: unknown): Encoded {
  plain(value, "input")
  if (input.kind === "page") return encodePage(input, value)
  if (input.kind === "cursorPage") return encodeCursor(input, value)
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

function scalar(field: Field, value: unknown, decoders?: Decoders) {
  if (value === null && field.nullable) return null
  switch (field.kind) {
    case "uuid": return key(value, field.name)
    case "enum": return enumValue(value, field.name, field.values)
    case "int64": return int64(value, field.name, BigInt(field.min))
    case "integer": return integer(value, field.name, field.min, field.max)
    case "boolean": return booleanValue(value, field.name)
    case "currency": return currency(value, field.name)
    case "decimal":
      if (!decoders?.decimal) invalid(field.name, "缺少小数解码器")
      return decoders.decimal(field, value, field.name)
    case "text": return text(value, field.name, field.maxLength)
    case "version": return int64(value, field.name, 1n)
    case "dateOnly":
    case "timeOnly":
    case "localDateTime":
    case "instant":
      if (!decoders?.calendar) invalid(field.name, "缺少日期时间解码器")
      return decoders.calendar(field.kind, value, field.name)
  }
}

function columns(fields: Field[], value: unknown, decoders: Decoders, extra = 0) {
  plain(value, "row")
  if (Object.keys(value).length !== fields.length + extra) invalid("row", "字段不符")
  const result: Record<string, unknown> = {}
  for (const field of fields) result[field.name] = scalar(field, data(value, field.name, field.name), decoders)
  return result
}

export function row(fields: Field[], value: unknown, decoders: Decoders = {}) {
  return Object.freeze(columns(fields, value, decoders))
}

function group(output: CursorResult, value: unknown, decoders: Decoders) {
  plain(value, "row")
  const result = columns(output.fields, value, decoders, 4)
  const { count, sum, preview, hasMore } = output
  const size = int64(data(value, count.name, count.name), count.name, 1n)
  const total = int64(data(value, sum.name, sum.name), sum.name, BigInt(sum.min))
  const items = data(value, preview.name, preview.name)
  const more = booleanValue(data(value, hasMore.name, hasMore.name), hasMore.name)
  const max = BigInt(preview.maxItems)
  if (!Array.isArray(items) || BigInt(items.length) !== (size < max ? size : max) || more !== (size > max)) {
    invalid(preview.name, "预览数量或后续标志与计数不符")
  }
  result[count.name] = size
  result[sum.name] = total
  result[preview.name] = Object.freeze(items.map(item => row(preview.fields, item, decoders)))
  result[hasMore.name] = more
  return Object.freeze(result)
}

function decode(output: Output, body: unknown, encoded: Encoded, decoders: Decoders) {
  plain(body, "output")
  const paged = output.kind === "page" || output.kind === "cursorPage"
  if (Object.keys(body).length !== (paged ? 2 : 1)) invalid("output", "字段不符")
  const value = data(body, output.name, "output")
  if (output.kind === "object" || output.kind === "nullableObject") {
    const item = output.kind === "nullableObject" && value === null ? null : row(output.fields, value, decoders)
    return Object.freeze({ [output.name]: item })
  }
  if (!Array.isArray(value) || value.length > output.maxItems) invalid(output.name, "结果条数越界")
  if (output.kind === "cursorPage") {
    if (!encoded.cursorSize || value.length > encoded.cursorSize) invalid(output.name, "结果超过本次页长")
    // 父页的游标与各组预览独立，交由服务端核实其内容。
    const next = scalar(output.next, data(body, "next", "output"), decoders)
    if (!value.length && next !== null) invalid("next", "空页不能有下一页")
    return Object.freeze({ list: Object.freeze(value.map(item => group(output, item, decoders))), next })
  }
  let total: bigint | undefined
  if (output.kind === "page") {
    const { page } = encoded
    if (!page) invalid("output", "缺少请求的分页范围")
    total = int64(data(body, output.total.name, "output"), output.total.name, 0n)
    const remaining = total > page.offset ? total - page.offset : 0n
    const count = remaining < page.size ? remaining : page.size
    if (BigInt(value.length) !== count) invalid(output.name, "本页行数与总数不符")
  }
  const list = Object.freeze(value.map(item => row(output.fields, item, decoders)))
  return total === undefined ? Object.freeze({ [output.name]: list }) : Object.freeze({ list, total })
}

export function rejected(codes: Record<string, number>, status: number, body: unknown, declared?: string) {
  plain(body, "error")
  if (Object.keys(body).length !== 1) invalid("error", "字段不符")
  const code = data(body, "code", "error")
  if (typeof code !== "string") invalid("error", "错误码无效")
  if (code === declared && status === 409) return code
  if (!Object.hasOwn(codes, code) || codes[code] !== status) invalid("error", "错误合同不符")
  return code
}

type Failure = (code: string, detail?: "committed" | { inputIndex: number, fieldPath?: string }) => Error
export type Call = (input: unknown, failure: Failure) => Promise<unknown>

export function queries(context: Context, { authorize, send }: { authorize: Authorize, send: Send },
  decoders: Decoders = {}) {
  if (typeof authorize !== "function" || typeof send !== "function") throw new TypeError("缺少可信查询宿主")
  return (query: Query): Call => async (input, failure) => {
    const access = authorizeCall(context, query.operationId, authorize)
    if (!access) throw failure("FORBIDDEN")
    let encoded: Encoded
    try {
      encoded = encode(query.input, input)
    } catch (error) {
      if (!access.active()) throw failure("FORBIDDEN")
      throw failure(error === offsetLimit ? "LIMIT" : "INVALID_INPUT")
    }
    if (!access.active()) throw failure("FORBIDDEN")
    let code, value
    try {
      const response = await waitForHost(send(access.ticket, encoded.body), access.signal)
      if (access.active()) {
        const body = await readBody(response, maxBytes, parseBody, access)
        if (response.status === 200) value = decode(query.output, body, encoded, decoders)
        else code = rejected(queryErrors, response.status, body, query.declaredError)
      }
    } catch {
      code = "EXECUTION_FAILED"
    }
    if (!access.active()) throw failure("FORBIDDEN")
    if (code) throw failure(code)
    return value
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
  function request(handle: object, input: unknown) {
    const failure: Failure = (code, detail) => {
      const evidence = detail === "committed" ? { outcome: detail } : detail
      const error = Object.freeze(Object.assign(new Error(code), { code }, evidence))
      owners.set(error, handle)
      return error
    }
    const call = calls.get(handle)
    if (!call) return Promise.reject(failure("FORBIDDEN"))
    return call(input, failure)
  }
  return { operation, request, isApiError }
}
