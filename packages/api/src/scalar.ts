import { DateOnly, Instant, Int64, LocalDateTime, TimeOnly } from "@nowui/core"
import { calendarDecoder, calendarEncoder } from "./calendar.js"
import { decodeDecimal, encodeDecimal } from "./decimal.js"
import type { Scalar } from "./fields.js"
import { booleanValue, currency, encodeInt64, enumValue, integer, invalid, key, text } from "./wire.js"

const calendarTypes = { dateOnly: DateOnly, timeOnly: TimeOnly, localDateTime: LocalDateTime, instant: Instant }
const decodeCalendar = calendarDecoder(calendarTypes)
const encodeCalendar = calendarEncoder(calendarTypes)

export function encodeScalar(rule: Scalar, value: unknown, path: string): string | number | boolean | null {
  if (value === null && rule.nullable) return null
  switch (rule.kind) {
    case "primaryKey":
    case "reference":
      return key(value, path)
    case "int64":
    case "version":
      return encodeInt64(value, path, rule.kind === "version")
    case "boolean":
      return booleanValue(value, path)
    case "integer":
      return integer(value, path, rule.min, rule.max)
    case "text":
      return text(value, path, rule.maxLength)
    case "enum":
      return enumValue(value, path, rule.values)
    case "currency":
      return currency(value, path)
    case "decimal":
      return encodeDecimal(rule, value, path)
    case "createdAt":
    case "updatedAt":
      return encodeCalendar("instant", value, path)
    default:
      return encodeCalendar(rule.kind, value, path)
  }
}

export function decodeScalar(rule: Scalar, raw: unknown, path: string): unknown {
  if (raw === null && rule.nullable) return null
  if (rule.kind === "decimal") return decodeDecimal(rule, raw, path)
  if (rule.kind === "createdAt" || rule.kind === "updatedAt") return decodeCalendar("instant", raw, path)
  if (rule.kind === "dateOnly" || rule.kind === "timeOnly" || rule.kind === "localDateTime" || rule.kind === "instant") {
    return decodeCalendar(rule.kind, raw, path)
  }
  if (rule.kind === "int64" || rule.kind === "version") {
    if (typeof raw !== "string") invalid(path, "精确值必须按字符串传输")
    const parsed = Int64.parse(raw)
    if (!parsed.ok || encodeScalar(rule, parsed.value, path) !== raw) invalid(path, "需要规范编码")
    return parsed.value
  }
  return encodeScalar(rule, raw, path)
}
