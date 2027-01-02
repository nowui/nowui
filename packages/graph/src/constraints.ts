import type { SourceSpan } from "@nowui/compiler"
import { flag, location, record, text } from "./evidence.js"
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
  if (field.kind === "text") {
    field.maxLength = integer(data.maxLength)
    if (field.maxLength < 1 || field.maxLength > 4096) throw new Error("文本长度上限须在 1 至 4096 之间")
  } else if (data.maxLength != null) throw new Error("只有文本列可以声明长度上限")
  if (field.kind === "integer") {
    if (data.min !== null) field.min = integer(data.min)
    if (data.max !== undefined) field.max = integer(data.max)
    const { min, max } = integerRange(field)
    if (min > max) throw new Error("整数下限不能大于上限")
  } else if (data.min != null || data.max !== undefined) {
    throw new Error("只有普通整数列可以声明整数上下限")
  }

  // IR 的 null 表示未声明，"null" 表示空值，{ text: "null" } 保留原文本。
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
  } else if (field.kind === "text" && field.maxLength !== undefined) {
    const value = initial.text
    if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0")) {
      throw new Error("文本创建默认值须为有效字符串且不能含 U+0000")
    }
    if (value.length > field.maxLength) {
      let length = 0
      for (const _ of value) if (++length > field.maxLength) throw new Error("文本创建默认值超出字段长度上限")
    }
    field.createDefault = value
  } else throw new Error("创建默认值与字段类型不符")
}

export interface InputConstraint {
  fieldId: string
  sourceSpan: SourceSpan
  span: SourceSpan
  maxLength?: number
  min?: number
  max?: number
  nullable?: false
}

/** 只保留请求字段 .with 中显式写出的限制。缺项、空值和模型的创建默认各有独立来源。 */
export function requestInput(field: FieldOrigin, data: Record<string, unknown>, optional?: boolean) {
  if (data.inputAlias !== undefined) throw new Error("只有 wherePresent 可以使用输入别名")
  const input = { name: text(data.input), span: location(data.inputSpan), ...(optional !== undefined && { optional }) }
  if (data.inputConstraint === undefined) return { input }
  if (field.kind !== "text" && field.kind !== "integer" && field.kind !== "boolean") {
    throw new Error("只有文本、普通整数和布尔输入支持局部限制")
  }
  const { fieldId, sourceSpan: source, span: object, ...settings } = record(data.inputConstraint)
  if (fieldId !== field.id) throw new Error("请求限制与实际用途的字段身份不符")
  const sourceSpan = location(source)
  const span = location(object)
  if (sourceSpan.file !== span.file || sourceSpan.end > span.start) {
    throw new Error("请求字段和局部限制须按声明顺序指向同一文件")
  }
  const constraint: InputConstraint = { fieldId, sourceSpan, span }
  const keys = Object.keys(settings)
  if (!keys.length) throw new Error("请求限制缺少显式设置")
  for (const key of keys) {
    if (key === "nullable" && settings.nullable === false) constraint.nullable = false
    else if (key === "maxLength" && field.kind === "text") constraint.maxLength = integer(settings.maxLength)
    else if ((key === "min" || key === "max") && field.kind === "integer") constraint[key] = integer(settings[key])
    else throw new Error("请求限制与字段类型不符或包含不支持的设置")
  }
  if (constraint.maxLength !== undefined &&
    (constraint.maxLength < 1 || field.maxLength === undefined || constraint.maxLength > field.maxLength)) {
    throw new Error("请求文本长度须在模型范围内")
  }
  if (field.kind === "integer") {
    const original = integerRange(field)
    const min = constraint.min ?? original.min
    const max = constraint.max ?? original.max
    if (min < original.min || max > original.max || min > max) throw new Error("请求整数范围放宽或为空")
  }
  return { input, inputConstraint: constraint }
}
