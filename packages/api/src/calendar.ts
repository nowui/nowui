import type { DateOnly, Instant, LocalDateTime, TimeOnly } from "@nowui/core"
import { invalid } from "./wire.js"

type CalendarTypes = {
  dateOnly: typeof DateOnly
  timeOnly: typeof TimeOnly
  localDateTime: typeof LocalDateTime
  instant: typeof Instant
}
export type CalendarKind = keyof CalendarTypes

export function calendarEncoder(types: Partial<CalendarTypes>) {
  return (kind: CalendarKind, value: unknown, path: string): string => {
    const type = types[kind]
    if (!type || !(value instanceof type)) invalid(path, "时间类型不匹配")
    return Reflect.apply(type.prototype.toString, value, [])
  }
}

// 生成包只绑定实际投影的类型。传输时不接受简写或等价的时区偏移。
export function calendarDecoder(types: Partial<CalendarTypes>) {
  const encode = calendarEncoder(types)
  return (kind: CalendarKind, raw: unknown, path: string) => {
    if (typeof raw !== "string") invalid(path, "精确值必须按字符串传输")
    const type = types[kind]
    if (!type) invalid(path, "缺少时间类型")
    const parsed = type.parse(raw)
    if (!parsed.ok || encode(kind, parsed.value, path) !== raw) invalid(path, "需要规范编码")
    return parsed.value
  }
}
