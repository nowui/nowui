import { row, type Column } from "./client.js"
import { maxColumnGroups } from "./submit.js"
import { checkSize, maxBytes, parseBody } from "./json.js"
import { booleanValue, data, integer, invalid, key, plain, text } from "./wire.js"

export type CreateRows = {
  name: string, minItems: number, maxItems: number,
  fields: (Column & { optional: boolean, kind: "boolean" | "text" | "integer" })[]
}
export type CreateInput = CreateRows & { kind: "batchCreate", maxTotalItems: number, child: CreateRows }
export type CreateOutput = {
  kind: "list", name: string, maxItems: number,
  fields: [{ name: string, kind: "uuid", nullable: false }]
}

export const creationLimit = Symbol()

// 父子共享项数和列组合预算。同一层按实际出现的列分组，不补默认，不改变输入次序。
export function encodeCreation(input: CreateInput, value: unknown) {
  let remaining = input.maxTotalItems
  let budget = maxBytes
  const combinations = new Set<string>()

  function encodeRows(owner: object, rule: CreateRows, path: string, child?: CreateRows): object[] {
    const items = data(owner, rule.name, path)
    if (!Array.isArray(items)) invalid(path, "需要数组")
    if (items.length > 100) throw creationLimit
    if (items.length < rule.minItems || items.length > rule.maxItems ||
        Reflect.ownKeys(items).length !== items.length + 1) invalid(path, "数组不符合合同")
    remaining -= items.length
    if (remaining < 0) throw creationLimit
    const rows = []
    for (let i = 0; i < items.length; i++) {
      const location = path + "[" + i + "]"
      const item = data(items, String(i), location)
      plain(item, location)
      const encoded: Record<string, unknown> = {}
      let mask = child ? "p" : "c"
      for (const field of rule.fields) {
        const name = field.name
        if (field.optional && !Object.hasOwn(item, name)) {
          mask += "0"
          continue
        }
        mask += "1"
        const fieldPath = location + "." + name
        const raw = data(item, name, fieldPath)
        if (raw === null && field.nullable) {
          encoded[name] = null
        } else if (field.kind === "text") {
          if (typeof raw === "string") budget -= raw.length
          if (budget < 0) throw creationLimit
          encoded[name] = text(raw, fieldPath, field.maxLength)
        } else if (field.kind === "integer") {
          encoded[name] = integer(raw, fieldPath, field.min, field.max)
        } else {
          encoded[name] = booleanValue(raw, fieldPath)
        }
      }
      combinations.add(mask)
      if (combinations.size > maxColumnGroups) throw creationLimit
      if (child) encoded[child.name] = encodeRows(item, child, location + "." + child.name)
      if (Reflect.ownKeys(item).length !== Object.keys(encoded).length) invalid(location, "存在未声明的字段")
      rows.push(encoded)
    }
    return rows
  }

  plain(value, "input")
  if (Reflect.ownKeys(value).length !== 1) invalid("input", "创建输入字段不符")
  const parents = encodeRows(value, input, input.name, input.child)
  const body = JSON.stringify({ [input.name]: parents })
  try {
    checkSize(body)
  } catch {
    throw creationLimit
  }
  return { body, parentCount: parents.length }
}

// 受信宿主按本次提交的独立记录提供原父项与键。不能用响应自身或数据库返回顺序补证。
export function decodeCreation(output: CreateOutput, body: string, parentCount: number,
  parentKeys: readonly (readonly [number, string])[], canReadAll: (ids: readonly string[]) => boolean) {
  integer(parentCount, "count", 1, output.maxItems)
  if (!Array.isArray(parentKeys) || parentKeys.length !== parentCount) invalid("output", "缺少原父项依据")
  const assigned = new Map<number, string>()
  for (const entry of parentKeys) {
    if (!Array.isArray(entry) || entry.length !== 2) invalid("output", "父项位置不符")
    const index = integer(entry[0], "index", 0, parentCount - 1)
    if (assigned.has(index)) invalid("output", "父项位置重复")
    assigned.set(index, key(entry[1], "key"))
  }
  if (new Set(assigned.values()).size !== parentCount) invalid("output", "父项主键重复")

  const result = parseBody(body)
  plain(result, "output")
  const list = data(result, output.name, "output")
  if (Object.keys(result).length !== 1 || !Array.isArray(list) || list.length !== parentCount) {
    invalid("output", "创建结果数量或字段不符")
  }
  const rows = list.map((value, index) => {
    const decoded = row(output.fields, value)
    if (decoded[output.fields[0].name] !== assigned.get(index)) invalid("output", "创建结果与原父项不符")
    return decoded
  })
  const ids = Object.freeze(rows.map((_, index) => assigned.get(index)!))
  if (canReadAll(ids) !== true) invalid("output", "创建结果不可交付")
  return Object.freeze({ [output.name]: Object.freeze(rows) })
}
