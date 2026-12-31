import type { Contract } from "./contracts.js"
import { maxBatchItems, type Column } from "./fields.js"

type Request = Contract<"request" | "pageRequest">
type Rule = Column<unknown>["rule"]
const maxBytes = 256 * 1024
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const utf8 = new TextEncoder()

function invalid(path: string, reason: string): never {
  throw new TypeError(path + " " + reason)
}

// 不调用输入里的 getter、toJSON 或自定义迭代器。
function data(value: object, key: string, path: string): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key)
  if (!property?.enumerable || !("value" in property) || property.value === undefined) {
    invalid(path, "需要明确的值，缺项请省略该属性")
  }
  return property.value
}

class Input {
  #remainingItems = maxBatchItems
  #remainingText = maxBytes

  read(request: Request, raw: unknown, path: string, nested = false): Record<string, unknown> {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) invalid(path, "需要对象")
    const prototype = Object.getPrototypeOf(raw)
    if (prototype !== Object.prototype && prototype !== null) invalid(path, "需要普通对象")

    const fields = request.fields
    const keys = Reflect.ownKeys(raw)
    if (keys.length > 64) invalid(path, "字段过多")
    for (const key of keys) {
      if (typeof key !== "string" || !Object.hasOwn(fields, key)) invalid(path, "包含合同外字段")
    }

    const result: Record<string, unknown> = Object.create(null)
    for (const [key, field] of Object.entries(fields)) {
      const location = path + "." + key
      if (!Object.hasOwn(raw, key)) {
        if (field.isOptional) continue
        if (request.role === "pageRequest" && (key === "pageIndex" || key === "pageSize")) continue
        invalid(location, "缺少必填字段")
      }
      const value = data(raw, key, location)
      const rule = field.rule
      if (rule.kind === "array") {
        if (nested) invalid(location, "不支持嵌套更新数组")
        result[key] = this.#items(rule, value, location)
      } else {
        result[key] = this.#scalar(rule, value, location)
      }
    }
    if (request.role === "pageRequest") {
      const page = result.pageIndex ?? 1
      const size = result.pageSize ?? 20
      if (typeof page !== "number" || typeof size !== "number" || size > 100) {
        invalid(path, "页长不能超过 100")
      }
      if (BigInt(page - 1) * BigInt(size) > 100000n) invalid(path, "分页偏移超限")
    }
    return result
  }

  #items(rule: Extract<Rule, { kind: "array" }>, value: unknown, path: string) {
    if (!Array.isArray(value)) invalid(path, "需要数组")
    if (value.length < rule.minItems || value.length > rule.maxItems || value.length > this.#remainingItems) {
      invalid(path, "数组项数超出合同范围")
    }
    this.#remainingItems -= value.length
    if (Reflect.ownKeys(value).length !== value.length + 1) invalid(path, "不能有空洞或额外属性")

    // 当前只支持按主键和版本直接映射的更新。具体 set 与权限由编译器和 Server 核验。
    const columns = Object.entries(rule.item.fields)
    const key = columns.find(([, field]) => field.rule.kind === "primaryKey")?.[0]
    const version = columns.find(([, field]) => field.rule.kind === "version")?.[0]
    if (!key || !version) invalid(path, "更新项缺少主键或版本声明")
    const seen = new Set<string>()
    const rows = []
    for (let index = 0; index < value.length; index++) {
      const location = path + "[" + index + "]"
      const item = data(value, String(index), location)
      const row = this.read(rule.item, item, location, true)
      const id = row[key]
      if (typeof id !== "string" || !Object.hasOwn(row, version)) invalid(location, "需要主键和旧版本")
      if (seen.has(id)) invalid(location, "批量更新不能重复指定目标记录")
      seen.add(id)
      if (Object.keys(row).length === 2) invalid(location, "至少提供一个待修改字段")
      rows.push(row)
    }
    return rows
  }

  #scalar(rule: Exclude<Rule, { kind: "array" }>, value: unknown, path: string) {
    switch (rule.kind) {
      case "primaryKey":
      case "reference":
        if (typeof value !== "string" || !uuid.test(value)) invalid(path, "需要小写 UUID")
        return value
      case "version":
        if (typeof value !== "bigint" || value < 1n || value > 9223372036854775807n) {
          invalid(path, "版本应为正的 Int64")
        }
        return value.toString()
      case "boolean":
        if (typeof value !== "boolean") invalid(path, "需要布尔值")
        return value
      case "integer":
        if (typeof value !== "number" || !Number.isSafeInteger(value) ||
            (rule.min !== undefined && value < rule.min)) invalid(path, "整数超出范围")
        return value
      case "text": {
        if (value === null && rule.nullable) return null
        if (typeof value !== "string") invalid(path, "需要文本")
        // UTF-16 码元数是 UTF-8 字节数的下界，先限制序列化前的累计工作量。
        this.#remainingText -= value.length
        if (this.#remainingText < 0) invalid(path, "文本总量超限")
        if (!value.isWellFormed() || value.includes("\0")) invalid(path, "文本含非法字符")
        if (value.length > rule.maxLength) {
          let length = 0
          for (const _ of value) {
            if (++length > rule.maxLength) invalid(path, "文本过长")
          }
        }
        return value
      }
      case "via":
        return invalid(path, "关联投影不能作为输入字段")
    }
  }
}

export function encodeInput(request: Request, value: unknown): string {
  const body = JSON.stringify(new Input().read(request, value, "input"))
  if (utf8.encode(body).byteLength > maxBytes) invalid("input", "请求体超过 256 KiB")
  return body
}
