import type { DateOnly, Instant, LocalDateTime, TimeOnly } from "@nowui/core"
import { invalid } from "./wire.js"

type CalendarTypes = {
  dateOnly: typeof DateOnly
  timeOnly: typeof TimeOnly
  localDateTime: typeof LocalDateTime
  instant: typeof Instant
}
export type CalendarKind = keyof CalendarTypes

// 生成包只绑定实际投影的类型。传输时不接受简写或等价的时区偏移。
export function calendarDecoder(types: Partial<CalendarTypes>) {
  return (kind: CalendarKind, raw: unknown, path: string) => {
    if (typeof raw !== "string") invalid(path, "精确值必须按字符串传输")
    const type = types[kind]
    if (!type) invalid(path, "缺少时间类型")
    const parsed = type.parse(raw)
    if (!parsed.ok || Reflect.apply(type.prototype.toString, parsed.value, []) !== raw) invalid(path, "需要规范编码")
    return parsed.value
  }
}
