import { flag, record } from "./evidence.js"
import type { FieldOrigin } from "./operation.js"

function integer(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("字段约束须为安全整数")
  return value
}

/** 原字段只保留实际声明的边界，核对取值和投影时才补上安全整数范围。 */
export function integerRange(field: FieldOrigin) {
  return { min: field.min ?? Number.MIN_SAFE_INTEGER, max: field.max ?? Number.MAX_SAFE_INTEGER }
}

export function constraints(field: FieldOrigin, data: Record<string, unknown>) {
  if (field.kind === "integer") {
    if (data.min !== null) field.min = integer(data.min)
    if (data.max !== undefined) field.max = integer(data.max)
    const { min, max } = integerRange(field)
    if (min > max) throw new Error("整数下限不能大于上限")
  } else if (data.min != null || data.max !== undefined) {
    throw new Error("只有普通整数列可以声明整数上下限")
  }

  // IR 的 null 表示没有默认值，字符串 "null" 才表示创建缺项时使用空值。
  if (data.default === null) return
  if (data.default === "null") {
    if (!field.nullable) throw new Error("非空列不能以 null 为创建默认值")
    field.createDefault = null
    return
  }
  const initial = record(data.default)
  if (Object.keys(initial).length !== 1) throw new Error("创建默认值须唯一")
  if (field.kind === "boolean") {
    field.createDefault = flag(initial.boolean)
  } else if (field.kind === "integer") {
    const value = integer(initial.integer)
    const { min, max } = integerRange(field)
    if (value < min || value > max) throw new Error("创建默认值超出整数范围")
    field.createDefault = value
  } else throw new Error("创建默认值与字段类型不符")
}
