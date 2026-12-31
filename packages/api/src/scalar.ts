import { DateOnly, Decimal, Instant, Int64, LocalDateTime, TimeOnly } from "@nowui/core"
import { calendarDecoder } from "./calendar.js"
import type { Scalar } from "./fields.js"
import { booleanValue, integer, invalid, isText, key, text } from "./wire.js"

const calendarTypes = { dateOnly: DateOnly, timeOnly: TimeOnly, localDateTime: LocalDateTime, instant: Instant }
const decodeCalendar = calendarDecoder(calendarTypes)
const exact = { ...calendarTypes, createdAt: Instant, updatedAt: Instant, decimal: Decimal }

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
      return key(value, path)
    case "int64":
    case "version":
      if (typeof value !== "bigint" || BigInt.asIntN(64, value) !== value) invalid(path, "需要 Int64 整数")
      if (rule.kind === "version" && value < 1n) invalid(path, "版本必须为正整数")
      return value.toString()
    case "boolean":
      return booleanValue(value, path)
    case "integer":
      return integer(value, path, rule.min, rule.max)
    case "text":
      return text(value, path, rule.maxLength)
    case "enum":
      if (!isText(value) || !rule.values.includes(value)) invalid(path, "枚举键无效")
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
  if (rule.kind === "dateOnly" || rule.kind === "timeOnly" || rule.kind === "localDateTime" || rule.kind === "instant") {
    return decodeCalendar(rule.kind, raw, path)
  }
  if (rule.kind === "int64" || rule.kind === "version" || Object.hasOwn(exact, rule.kind)) {
    if (typeof raw !== "string") invalid(path, "精确值必须按字符串传输")
    const type = rule.kind === "int64" || rule.kind === "version" ? Int64 : exact[rule.kind as keyof typeof exact]
    const parsed = type.parse(raw)
    if (!parsed.ok || encodeScalar(rule, parsed.value, path) !== raw) invalid(path, "需要规范编码")
    return parsed.value
  }
  return encodeScalar(rule, raw, path)
}
