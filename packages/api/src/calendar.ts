import { DateOnly, LocalDateTime, TimeOnly } from "@nowui/core"
import { invalid } from "./wire.js"

export const calendarTypes = Object.freeze({ dateOnly: DateOnly, timeOnly: TimeOnly, localDateTime: LocalDateTime })
export type CalendarKind = keyof typeof calendarTypes

// 基础库允许输入简写，传输必须已经是规范原文。
export function decodeCalendar(kind: CalendarKind, raw: unknown, path: string) {
  if (typeof raw !== "string") invalid(path, "精确值必须按字符串传输")
  const type = calendarTypes[kind]
  const parsed = type.parse(raw)
  if (!parsed.ok || Reflect.apply(type.prototype.toString, parsed.value, []) !== raw) invalid(path, "需要规范编码")
  return parsed.value
}
