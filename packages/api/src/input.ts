import type { Contract } from "./contracts.js"
import { isScalar, maxBatchItems, type Rule } from "./fields.js"
import { checkSize, maxBytes, maxDepth, maxResponseItems, parseBody } from "./json.js"
import { decodeScalar, encodeScalar, invalid } from "./scalar.js"

export type Input = Contract<"request" | "pageRequest" | "cursorRequest">
export type Output = Contract<"response">
type Direction = "query" | "command" | "response"

function data(value: object, key: string, path: string): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key)
  if (!property?.enumerable || !("value" in property) || property.value === undefined) {
    invalid(path, "需要明确的值，缺项请省略该属性")
  }
  return property.value
}

function pagination(request: Input | Output, values: Record<string, unknown>, path: string) {
  if (!request.page) return
  const size = values.pageSize ?? request.page.defaultPageSize
  if (typeof size !== "number" || size > request.page.maxPageSize) invalid(path, "页长超限")
  if (request.role === "pageRequest") {
    const page = values.pageIndex ?? 1
    if (typeof page !== "number" || BigInt(page - 1) * BigInt(size) > 100000n) invalid(path, "分页偏移超限")
  }
}

class Codec {
  #remainingItems: number
  #remainingText = maxBytes
  readonly #direction: Direction

  constructor(direction: Direction) {
    this.#direction = direction
    this.#remainingItems = direction === "response" ? maxResponseItems : maxBatchItems
  }

  read(contract: Input | Output | undefined, raw: unknown, path: string, depth = 1, tag?: string) {
    if (depth > maxDepth) invalid(path, "嵌套过深")
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) invalid(path, "需要对象")
    const prototype = Object.getPrototypeOf(raw)
    if (prototype !== Object.prototype && prototype !== null) invalid(path, "需要普通对象")

    const fields = contract?.fields ?? {}
    const keys = Reflect.ownKeys(raw)
    if (keys.length > 64) invalid(path, "字段过多")
    for (const key of keys) {
      if (key === tag) continue
      if (typeof key !== "string" || !Object.hasOwn(fields, key)) invalid(path, "包含合同外字段")
    }

    const result: Record<string, unknown> = Object.create(null)
    if (tag) result[tag] = data(raw, tag, path)
    for (const [key, field] of Object.entries(fields)) {
      const location = path + "." + key
      if (!Object.hasOwn(raw, key)) {
        if (field.isOptional) continue
        if (contract?.page && (key === "pageIndex" || key === "pageSize")) continue
        invalid(location, "缺少必填字段")
      }
      result[key] = this.#field(field.rule, data(raw, key, location), location, depth + 1)
    }
    if (contract) pagination(contract, result, path)
    return Object.freeze(result)
  }

  #field(rule: Rule, value: unknown, path: string, depth: number): unknown {
    if (depth > maxDepth) invalid(path, "嵌套过深")
    switch (rule.kind) {
      case "array":
        return this.#array(rule, value, path, depth)
      case "object":
        if (value === null && rule.nullable) return null
        return this.read(rule.item, value, path, depth)
      case "variant": {
        if (!value || typeof value !== "object") invalid(path, "需要互斥分支")
        const branch = data(value, rule.tag, path + "." + rule.tag)
        if (typeof branch !== "string" || !Object.hasOwn(rule.branches, branch)) invalid(path, "未知分支")
        return this.read(rule.branches[branch], value, path, depth, rule.tag)
      }
      case "count":
      case "sum":
      case "min":
      case "max":
        return invalid(path, "内部汇总表达式不能替代公开值字段")
      case "via":
        if (this.#direction !== "response") invalid(path, "关联投影不能作为输入字段")
        if (value === null && rule.reference.rule.kind === "reference" && rule.reference.rule.nullable) return null
        return this.#field(rule.target.rule, value, path, depth)
      default:
        if (typeof value === "string") {
          this.#remainingText -= value.length
          if (this.#remainingText < 0) invalid(path, "文本总量超限")
        }
        return this.#direction === "response" ? decodeScalar(rule, value, path) : encodeScalar(rule, value, path)
    }
  }

  #array(rule: Extract<Rule, { kind: "array" }>, value: unknown, path: string, depth: number) {
    if (!Array.isArray(value)) invalid(path, "需要数组")
    if (value.length < rule.minItems || value.length > rule.maxItems || value.length > this.#remainingItems) {
      invalid(path, "数组项数超出合同范围")
    }
    this.#remainingItems -= value.length
    if (Reflect.ownKeys(value).length !== value.length + 1) invalid(path, "不能有空洞或额外属性")
    const rows = []
    const item = rule.item
    for (let i = 0; i < value.length; i++) {
      const location = path + "[" + i + "]"
      const raw = data(value, String(i), location)
      rows.push("rule" in item ? this.#field(item.rule, raw, location, depth + 1)
        : this.read(item, raw, location, depth + 1))
    }
    if (this.#direction === "command" && depth === 2 && "fields" in item) {
      checkDirectWrites(item, rows, path)
    }
    return Object.freeze(rows)
  }
}

// 当前直接映射由编译器保证：主键和版本必填，增量输入与 set 一一对应。
// 仅匹配的删除合同没有增量输入。嵌套创建项不参与目标去重。
function checkDirectWrites(item: Contract<"request" | "response">, rows: unknown[], path: string) {
  const fields = Object.entries(item.fields)
  const key = fields.find(([, field]) => field.kind === "primaryKey" && !field.isOptional)?.[0]
  const version = fields.find(([, field]) => field.kind === "version" && !field.isOptional)?.[0]
  if (!key || !version) return
  const changes = fields.filter(([, field]) => field.isOptional && isScalar(field.rule) &&
    !["primaryKey", "version", "createdAt", "updatedAt"].includes(field.kind))
  const seen = new Set<string>()
  for (const [i, row] of rows.entries()) {
    const location = path + "[" + i + "]"
    if (!row || typeof row !== "object") invalid(location, "需要写入项")
    const id = data(row, key, location)
    if (typeof id !== "string" || !Object.hasOwn(row, version)) invalid(location, "需要主键和旧版本")
    if (seen.has(id)) invalid(location, "批量写入不能重复指定目标记录")
    seen.add(id)
    if (changes.length && !changes.some(([name]) => Object.hasOwn(row, name))) {
      invalid(location, "至少提供一个待修改字段")
    }
  }
}

export function encodeInput(kind: "query" | "command", request: Input | undefined, value: unknown): string {
  const body = JSON.stringify(new Codec(kind).read(request, value, "input"))
  checkSize(body)
  return body
}

export function decodeOutput(response: Output | undefined, text: string): unknown {
  if (!response) {
    if (text !== "") invalid("output", "只确认的命令不能返回内容")
    return
  }
  return new Codec("response").read(response, parseBody(text), "output")
}
