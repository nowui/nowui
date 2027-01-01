import type { Contract } from "./contracts.js"
import { isScalar, maxBatchItems, type Rule, type Scalar } from "./fields.js"
import { checkSize, maxBytes, maxDepth, maxResponseItems, parseBody } from "./json.js"
import { decodeScalar, encodeScalar } from "./scalar.js"
import { data, invalid, key, plain } from "./wire.js"

export type Input = Contract<"request" | "pageRequest" | "cursorRequest">
export type Output = Contract<"response">
type Direction = "query" | "command" | "response"

const int64 = { kind: "int64" } as const
const positiveVersion = { kind: "version" } as const
const aggregates = ["count", "sum", "min", "max"]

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
  readonly #branchArrays: readonly Rule[]

  constructor(direction: Direction, arrays: readonly Rule[] = []) {
    this.#direction = direction
    this.#remainingItems = direction === "response" ? maxResponseItems : maxBatchItems
    this.#branchArrays = arrays
  }

  read(contract: Input | Output | Contract<"codeResponse"> | undefined, raw: unknown, path: string, depth = 1, tag?: string) {
    if (depth > maxDepth) invalid(path, "嵌套过深")
    plain(raw, path)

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
    if (contract && contract.role !== "codeResponse") pagination(contract, result, path)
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
      case "password":
      case "verificationCode":
        invalid(path, "普通编解码不接受认证输入")
      case "verificationId":
        if (this.#direction !== "response") invalid(path, "申请标识仅通过专属认证提交")
        return key(value, path)
      case "masked": {
        if (this.#direction !== "response") invalid(path, "脱敏投影不能作为输入")
        const { maxLength, nullable } = rule.source.rule
        return this.#scalar({ kind: "text", maxLength, nullable: nullable === true }, value, path)
      }
      case "collectionVersion":
        if (this.#direction !== "response") invalid(path, "集合版本只能用于响应投影")
        return this.#scalar(positiveVersion, value, path)
      case "count":
      case "sum":
      case "min":
      case "max": {
        if (this.#direction !== "response") invalid(path, "聚合字段不能作为输入")
        if (rule.kind === "count") {
          const count = this.#scalar(int64, value, path)
          if (typeof count !== "bigint" || count < 0n) invalid(path, "计数不能为负")
          return count
        }
        const source = rule.source.rule
        if (source.kind !== "integer") invalid(path, "当前仅支持普通整数的合计和极值")
        if (value === null && rule.nullable) return null
        // 合计可能超过原列范围，极值仍须满足原列上下限。
        return this.#scalar(rule.kind === "sum" ? int64 : source, value, path)
      }
      case "via":
        if (this.#direction !== "response") invalid(path, "关联投影不能作为输入字段")
        if (aggregates.includes(rule.target.kind)) invalid(path, "关联投影不能借用聚合字段")
        if (value === null && rule.reference.rule.kind === "reference" && rule.reference.rule.nullable) return null
        return this.#field(rule.target.rule, value, path, depth)
      default:
        return this.#scalar(rule, value, path)
    }
  }

  #scalar(rule: Scalar, value: unknown, path: string) {
    if (rule.kind === "text" && rule.sensitive && this.#direction === "response") {
      invalid(path, "未核准敏感原文输出")
    }
    if (typeof value === "string") {
      this.#remainingText -= value.length
      if (this.#remainingText < 0) invalid(path, "文本总量超限")
    }
    return this.#direction === "response" ? decodeScalar(rule, value, path) : encodeScalar(rule, value, path)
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
    if (this.#direction === "command" && (depth === 2 || this.#branchArrays.includes(rule)) && "fields" in item) {
      checkDirectWrites(item, rows, path)
    }
    return Object.freeze(rows)
  }
}

// 只对根命令两支同一数组路径、同一主键的单列更新检查重复目标。
// 实际赋值由编译器核对。普通嵌套数组即使带键和版本，也可能允许重复引用。
export function branchArrays(request: Input): Rule[] {
  const [source, ...others] = Object.values(request.fields)
  if (!source || others.length || source.isOptional || source.rule.kind !== "variant") return []
  const [first, second, ...more] = Object.values(source.rule.branches)
  if (!first || !second || more.length) return []
  const left = branchBatch(first)
  const right = branchBatch(second)
  if (!left || !right || left.name !== right.name || left.key !== right.key) return []
  return [left.array, right.array]
}

function branchBatch(branch: Contract<"request">) {
  const [entry, ...extra] = Object.entries(branch.fields)
  if (!entry || extra.length) return
  const [name, batch] = entry
  if (batch.isOptional || batch.rule.kind !== "array") return
  const { item, minItems } = batch.rule
  if (!minItems || !("fields" in item) || item.role !== "request") return
  const fields = Object.values(item.fields)
  if (fields.length !== 3 || fields.some(f => f.isOptional || !isScalar(f.rule) ||
      f.kind === "reference" || f.kind === "createdAt" || f.kind === "updatedAt")) return
  const [key, ...others] = fields.filter(f => f.kind === "primaryKey")
  if (!key || others.length || fields.filter(f => f.kind === "version").length !== 1) return
  return { name, key, array: batch.rule }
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

export function encodeInput(kind: "query" | "command", request: Input | undefined, value: unknown, arrays: readonly Rule[]) {
  const body = JSON.stringify(new Codec(kind, arrays).read(request, value, "input"))
  checkSize(body)
  return body
}

export function decodeOutput(response: Output | Contract<"codeResponse"> | undefined, text: string): unknown {
  if (!response) {
    if (text !== "") invalid("output", "只确认的命令不能返回内容")
    return
  }
  return new Codec("response").read(response, parseBody(text), "output")
}
