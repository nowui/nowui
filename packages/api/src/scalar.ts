import { DateOnly, Decimal, Instant, Int64, LocalDateTime, TimeOnly } from "@nowui/core"
import type { Scalar } from "./fields.js"

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const exact = { dateOnly: DateOnly, timeOnly: TimeOnly, localDateTime: LocalDateTime,
  instant: Instant, createdAt: Instant, updatedAt: Instant, decimal: Decimal }

export function invalid(path: string, reason: string): never {
  throw new TypeError(path + " " + reason)
}

function decimal(raw: Decimal, precision: number, scale: number, path: string): string {
  const text = Decimal.prototype.toString.call(raw)
  const [integer = "", fraction = ""] = text.split(".")
  const magnitude = integer.startsWith("-") ? integer.slice(1) : integer
  const length = magnitude === "0" ? 0 : magnitude.length
  if (fraction.length > scale || length > precision - scale) invalid(path, "小数超出精度，编码时不能舍入")
  return scale === 0 ? integer : integer + "." + fraction.padEnd(scale, "0")
}

export function encodeScalar(rule: Scalar, value: unknown, path: string): string | number | boolean | null {
  if (value === null && rule.nullable) return null
  switch (rule.kind) {
    case "primaryKey":
    case "reference":
      if (typeof value !== "string" || !uuid.test(value)) invalid(path, "需要小写 UUID")
      return value
    case "int64":
    case "version":
      if (typeof value !== "bigint" || BigInt.asIntN(64, value) !== value) invalid(path, "需要 Int64 整数")
      if (rule.kind === "version" && value < 1n) invalid(path, "版本必须为正整数")
      return value.toString()
    case "boolean":
      if (typeof value !== "boolean") invalid(path, "需要布尔值")
      return value
    case "integer":
      if (typeof value !== "number" || !Number.isSafeInteger(value) ||
          value < (rule.min ?? Number.MIN_SAFE_INTEGER) || value > (rule.max ?? Number.MAX_SAFE_INTEGER)) {
        invalid(path, "整数超出范围")
      }
      return value
    case "text": {
      if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0")) invalid(path, "需要合法文本")
      if (value.length > rule.maxLength) {
        let length = 0
        for (const _ of value) if (++length > rule.maxLength) invalid(path, "文本过长")
      }
      return value
    }
    case "enum":
      if (typeof value !== "string" || !rule.values.includes(value)) invalid(path, "枚举键无效")
      return value
    case "currency":
      if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) invalid(path, "需要三位大写币种代码")
      return value
    case "decimal":
      if (!(value instanceof Decimal)) invalid(path, "需要 Decimal")
      return decimal(value, rule.precision, rule.scale, path)
    default: {
      const type = exact[rule.kind]
      if (!(value instanceof type)) invalid(path, "时间类型不匹配")
      return Reflect.apply(type.prototype.toString, value, [])
    }
  }
}

export function decodeScalar(rule: Scalar, raw: unknown, path: string): unknown {
  if (raw === null && rule.nullable) return null
  if (rule.kind === "int64" || rule.kind === "version" || Object.hasOwn(exact, rule.kind)) {
    if (typeof raw !== "string") invalid(path, "精确值必须按字符串传输")
    const type = rule.kind === "int64" || rule.kind === "version" ? Int64 : exact[rule.kind as keyof typeof exact]
    const parsed = type.parse(raw)
    if (!parsed.ok || encodeScalar(rule, parsed.value, path) !== raw) invalid(path, "需要规范编码")
    return parsed.value
  }
  return encodeScalar(rule, raw, path)
}
