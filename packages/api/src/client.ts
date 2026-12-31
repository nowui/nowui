import { checkSize, readResponse } from "./json.js"
import { data, integer, invalid, key, plain, text } from "./wire.js"

export type Input =
  | { kind: "none" }
  | { kind: "uuid", name: string }
  | { kind: "uuidArray", name: string, minItems: number, maxItems: number }

export type Field = { name: string, nullable: boolean } & (
  | { kind: "uuid" | "version" }
  | { kind: "integer", min: number }
  | { kind: "text", maxLength: number }
)

export type Output = { name: string, fields: Field[] } & (
  | { kind: "nullableObject" }
  | { kind: "list", maxItems: number }
)

type Query = { operationId: string, input: Input, output: Output }
type Send = (operationId: string, buildId: string, body: string) => Promise<Response>

export const errors = {
  INVALID_INPUT: 400, LIMIT: 413, FORBIDDEN: 403, BUILD_MISMATCH: 409,
  DATABASE_UNVERIFIED: 503, OVERLOADED: 503, EXECUTION_FAILED: 500
}

class RequestError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(code)
    Object.freeze(this)
  }
}

function encode(input: Input, value: unknown) {
  plain(value, "input")
  if (Reflect.ownKeys(value).length !== (input.kind === "none" ? 0 : 1)) invalid("input", "字段不符")
  if (input.kind === "none") return "{}"
  const raw = data(value, input.name, "input")
  if (input.kind === "uuid") return JSON.stringify({ [input.name]: key(raw, input.name) })
  if (!Array.isArray(raw) || raw.length < input.minItems || raw.length > input.maxItems ||
      Reflect.ownKeys(raw).length !== raw.length + 1) invalid(input.name, "数组不符合合同")
  const keys = []
  for (let i = 0; i < raw.length; i++) keys.push(key(data(raw, String(i), input.name), input.name))
  const body = JSON.stringify({ [input.name]: keys })
  checkSize(body)
  return body
}

function scalar(field: Field, value: unknown) {
  if (value === null && field.nullable) return null
  switch (field.kind) {
    case "uuid": return key(value, field.name)
    case "integer": return integer(value, field.name, field.min)
    case "text": return text(value, field.name, field.maxLength)
    case "version": {
      if (typeof value !== "string" || !/^[1-9]\d{0,18}$/.test(value)) invalid(field.name, "版本编码无效")
      const version = BigInt(value)
      if (version > 9223372036854775807n) invalid(field.name, "版本越界")
      return version
    }
  }
}

function row(fields: Field[], value: unknown) {
  plain(value, "row")
  if (Object.keys(value).length !== fields.length) invalid("row", "字段不符")
  const result: Record<string, unknown> = {}
  for (const field of fields) result[field.name] = scalar(field, data(value, field.name, field.name))
  return Object.freeze(result)
}

function decode(output: Output, body: unknown) {
  plain(body, "output")
  if (Object.keys(body).length !== 1) invalid("output", "字段不符")
  const value = data(body, output.name, "output")
  if (output.kind === "nullableObject") {
    return Object.freeze({ [output.name]: value === null ? null : row(output.fields, value) })
  }
  if (!Array.isArray(value) || value.length > output.maxItems) invalid(output.name, "结果条数越界")
  const list = value.map(item => row(output.fields, item))
  return Object.freeze({ [output.name]: Object.freeze(list) })
}

function rejected(status: number, body: unknown) {
  plain(body, "error")
  if (Object.keys(body).length !== 1) invalid("error", "字段不符")
  const code = data(body, "code", "error")
  if (typeof code === "string" && isPublicCode(code) && errors[code] === status) return new RequestError(code)
  return new RequestError("EXECUTION_FAILED")
}

function isPublicCode(code: string): code is keyof typeof errors {
  return Object.hasOwn(errors, code)
}

// 生成入口在模块初始化时绑定一次。操作只按本实例的对象身份查找。
export function createClient(buildId: string, send: Send) {
  if (typeof send !== "function") throw new RequestError("FORBIDDEN")
  const queries = new WeakMap<object, Query>()
  function operation(query: Query) {
    const handle = Object.freeze({})
    queries.set(handle, query)
    return handle
  }
  async function request(handle: object, input: unknown) {
    const query = queries.get(handle)
    if (!query) throw new RequestError("FORBIDDEN")
    let encoded: string
    try {
      encoded = encode(query.input, input)
    } catch {
      throw new RequestError("INVALID_INPUT")
    }
    let error: RequestError
    try {
      const response = await send(query.operationId, buildId, encoded)
      const body = await readResponse(response)
      if (response.status === 200) return decode(query.output, body)
      error = rejected(response.status, body)
    } catch {
      throw new RequestError("EXECUTION_FAILED")
    }
    throw error
  }
  return { operation, request }
}
