import { checkInput, format, range, type Parsed } from "./parse.js"

const datePattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/
const clockPattern = /^[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,6})?)?$/
const instantPattern = /^[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/

function validDate(text: string): boolean {
  if (text.startsWith("0000")) return false
  // JS 会把 2 月 30 日自动进位，必须与原日历逐字核对。
  const day = new Date(text + "T00:00:00Z")
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === text
}

function validClock(text: string): boolean {
  const hours = text.slice(0, 2)
  const minutes = text.slice(3, 5)
  const seconds = text.length === 5 ? "00" : text.slice(6, 8)
  return hours < "24" && minutes < "60" && seconds < "60"
}

function fullClock(text: string): string {
  const seconds = text.length === 5 ? text + ":00" : text.slice(0, 8)
  return seconds + "." + text.slice(9).padEnd(6, "0")
}

function validOffset(offset: string): boolean {
  if (offset === "Z") return true
  return offset !== "-00:00" && offset.slice(4) < "60" && offset.slice(1) <= "14:00"
}

// 四种值都按定长的规范文本排序。只有 Instant 换算到 UTC。
function compare(left: string, right: string): -1 | 0 | 1 {
  return left < right ? -1 : left > right ? 1 : 0
}

const create = Symbol("time")

function checkedText(key: symbol, text: string): string {
  if (key !== create) throw new TypeError("请用对应类型的 parse 创建时间值")
  return text
}

export class DateOnly {
  readonly #text: string

  private constructor(key: symbol, text: string) {
    this.#text = checkedText(key, text)
    Object.freeze(this)
  }

  static parse(text: string): Parsed<DateOnly> {
    const error = checkInput(text)
    if (error) return error
    if (!datePattern.test(text)) return format
    if (!validDate(text)) return range
    return { ok: true, value: new DateOnly(create, text) }
  }

  compare(this: DateOnly, other: DateOnly): -1 | 0 | 1 {
    return compare(this.#text, other.#text)
  }

  toString(this: DateOnly): string {
    return this.#text
  }
}

export class TimeOnly {
  readonly #text: string

  private constructor(key: symbol, text: string) {
    this.#text = checkedText(key, text)
    Object.freeze(this)
  }

  static parse(text: string): Parsed<TimeOnly> {
    const error = checkInput(text)
    if (error) return error
    if (!clockPattern.test(text)) return format
    if (!validClock(text)) return range
    return { ok: true, value: new TimeOnly(create, fullClock(text)) }
  }

  compare(this: TimeOnly, other: TimeOnly): -1 | 0 | 1 {
    return compare(this.#text, other.#text)
  }

  toString(this: TimeOnly): string {
    return this.#text
  }
}

export class LocalDateTime {
  readonly #text: string

  private constructor(key: symbol, text: string) {
    this.#text = checkedText(key, text)
    Object.freeze(this)
  }

  static parse(text: string): Parsed<LocalDateTime> {
    const error = checkInput(text)
    if (error) return error
    const day = text.slice(0, 10)
    const clock = text.slice(11)
    if (text[10] !== "T" || !datePattern.test(day) || !clockPattern.test(clock)) return format
    if (!validDate(day) || !validClock(clock)) return range
    return { ok: true, value: new LocalDateTime(create, day + "T" + fullClock(clock)) }
  }

  compare(this: LocalDateTime, other: LocalDateTime): -1 | 0 | 1 {
    return compare(this.#text, other.#text)
  }

  toString(this: LocalDateTime): string {
    return this.#text
  }
}

export class Instant {
  readonly #text: string

  private constructor(key: symbol, text: string) {
    this.#text = checkedText(key, text)
    Object.freeze(this)
  }

  static parse(text: string): Parsed<Instant> {
    const error = checkInput(text)
    if (error) return error
    const day = text.slice(0, 10)
    if (text[10] !== "T" || !datePattern.test(day) || !instantPattern.test(text.slice(11))) {
      return format
    }

    const offset = text.endsWith("Z") ? "Z" : text.slice(-6)
    const clock = text.slice(11, -offset.length)
    if (!validDate(day) || !validClock(clock) || !validOffset(offset)) return range

    // 偏移精确到分钟。Date 只换算整秒，六位微秒原样接回。
    const utc = new Date(text.slice(0, 19) + offset)
    if (utc.getUTCFullYear() < 1 || utc.getUTCFullYear() > 9999) return range
    const fraction = clock.slice(9).padEnd(6, "0")
    const canonical = utc.toISOString().slice(0, 19) + "." + fraction + "Z"
    return { ok: true, value: new Instant(create, canonical) }
  }

  compare(this: Instant, other: Instant): -1 | 0 | 1 {
    return compare(this.#text, other.#text)
  }

  toString(this: Instant): string {
    return this.#text
  }
}
