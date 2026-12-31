import { Decimal } from "@nowui/core"
import { invalid } from "./wire.js"

type Precision = { precision: number, scale: number }

export function encodeDecimal({ precision, scale }: Precision, value: unknown, path: string): string {
  if (!(value instanceof Decimal)) invalid(path, "需要 Decimal")
  const text = Decimal.prototype.toString.call(value)
  const [integer = "", fraction = ""] = text.split(".")
  const magnitude = integer.startsWith("-") ? integer.slice(1) : integer
  const length = magnitude === "0" ? 0 : magnitude.length
  if (fraction.length > scale || length > precision - scale) invalid(path, "小数超出精度，编码时不能舍入")
  return scale === 0 ? integer : integer + "." + fraction.padEnd(scale, "0")
}

export function decodeDecimal(rule: Precision, raw: unknown, path: string): Decimal {
  if (typeof raw !== "string") invalid(path, "精确值必须按字符串传输")
  const parsed = Decimal.parse(raw)
  // Decimal 省略末尾的零。按字段位数回编码，既拒绝简写也拒绝多余精度。
  if (!parsed.ok || encodeDecimal(rule, parsed.value, path) !== raw) invalid(path, "需要规范编码")
  return parsed.value
}
