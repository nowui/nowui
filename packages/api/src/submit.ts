import { authorizeCall, waitForHost, type Authorize, type Context, type Ticket } from "./authorization.js"
import { readBody } from "./body.js"
import type { calendarEncoder } from "./calendar.js"
import { rejected, row, type Call, type Field } from "./client.js"
import type { encodeDecimal } from "./decimal.js"
import { commandErrors } from "./error-codes.js"
import { checkSize, maxBytes, parseBody } from "./json.js"
import { booleanValue, currency, data, encodeInt64, enumValue, integer, invalid, key, plain, text, validationPath } from "./wire.js"

export type Batch = {
  kind: "batchUpdate" | "batchDelete", name: string, minItems: number, maxItems: number,
  fields: (Field & { optional: boolean })[]
}
export type CommandInput = Batch | {
  kind: "variantUpdate", name: string, tag: string, branches: { name: string, input: Batch }[]
}
export type Result = { kind: "void" } | { kind: "list", name: string, maxItems: number, fields: Field[] }
type Command = { operationId: string, input: CommandInput, output: Result }
type Intent = { operationId: string, buildId: string, intentId: string }
type Submit = (ticket: Ticket, request: Readonly<Intent & { body: string }>) => Promise<unknown>
export type Encoders = { calendar?: ReturnType<typeof calendarEncoder>, decimal?: typeof encodeDecimal }

export const maxColumnGroups = 16
const limit = Symbol()

function change(field: Field, value: unknown, encoders: Encoders) {
  if (value === null && field.nullable) return null
  const path = field.name
  switch (field.kind) {
    case "integer": return integer(value, path, field.min, field.max)
    case "boolean": return booleanValue(value, path)
    case "text": return text(value, path, field.maxLength)
    case "int64": return encodeInt64(value, path, false)
    case "enum": return enumValue(value, path, field.values)
    case "decimal":
      if (!encoders.decimal) throw new TypeError("缺少小数编码器")
      return encoders.decimal(field, value, path)
    case "dateOnly":
    case "timeOnly":
    case "localDateTime":
    case "instant":
      if (!encoders.calendar) throw new TypeError("缺少日期时间编码器")
      return encoders.calendar(field.kind, value, path)
    case "currency": return currency(value, path)
    default: throw new TypeError("不支持该更新字段")
  }
}

type Cursor = { batch?: Batch, index: number }

function encodeBatch(batch: Batch, input: object, encoders: Encoders, cursor: Cursor) {
  const items = data(input, batch.name, batch.name)
  if (!Array.isArray(items)) invalid(batch.name, "需要数组")
  const length = items.length
  if (length > 100) throw limit
  if (length < batch.minItems || length > batch.maxItems) invalid(batch.name, "数组不符合合同")

  const [id, version, ...changes] = batch.fields
  if (!id || !version) invalid(batch.name, "缺少主键或版本")
  // 最多 32 个赋值列。非空组合总数本就不超预算时，无需维护集合。
  const groups = 2 ** changes.length - 1 > maxColumnGroups ? new Set<number>() : undefined
  const targets = new Map<string, bigint>()
  const rows = []
  let remaining = maxBytes
  // 只记原下标，整项错误用 [] 区别于任何合法列名。出错时才拼公开路径。
  cursor.batch = batch
  for (let i = 0; i < length; i++) {
    cursor.index = i
    const item = data(items, String(i), "[]")
    plain(item, "[]")
    const value = key(data(item, id.name, id.name), id.name)
    if (targets.has(value)) invalid(id.name, "重复目标")
    const previous = encodeInt64(data(item, version.name, version.name), version.name, true)
    targets.set(value, BigInt(previous))
    const encoded: Record<string, unknown> = { [id.name]: value, [version.name]: previous }
    let count = 0
    let mask = 0
    for (const field of changes) {
      mask *= 2
      if (field.optional && !Object.hasOwn(item, field.name)) continue
      const raw = data(item, field.name, field.name)
      if (typeof raw === "string") {
        remaining -= raw.length
        if (remaining < 0) throw limit
      }
      encoded[field.name] = change(field, raw, encoders)
      mask++
      count++
    }
    if (batch.kind === "batchUpdate" && !count) invalid("[]", "缺少更新字段")
    if (Reflect.ownKeys(item).length !== count + 2) invalid("[]", "存在未声明的字段")
    if (groups) {
      groups.add(mask)
      if (groups.size > maxColumnGroups) throw limit
    }
    rows.push(encoded)
  }
  cursor.index = -1
  if (Reflect.ownKeys(items).length !== length + 1) invalid(batch.name, "数组不符合合同")
  return { rows, targets }
}

function prepare(rule: CommandInput, input: unknown, encoders: Encoders, cursor: Cursor) {
  plain(input, "input")
  if (Reflect.ownKeys(input).length !== 1) invalid("input", "字段不符")
  let body: string
  let targets: Map<string, bigint>
  if (rule.kind === "variantUpdate") {
    const source = data(input, rule.name, rule.name)
    plain(source, rule.name)
    if (Reflect.ownKeys(source).length !== 2) invalid(rule.name, "分支字段不符")
    const tag = data(source, rule.tag, rule.tag)
    const branch = rule.branches.find(b => b.name === tag)
    if (!branch) invalid(rule.tag, "未知分支")
    const encoded = encodeBatch(branch.input, source, encoders, cursor)
    body = JSON.stringify({ [rule.name]: { [rule.tag]: tag, [branch.input.name]: encoded.rows } })
    targets = encoded.targets
  } else {
    const encoded = encodeBatch(rule, input, encoders, cursor)
    body = JSON.stringify({ [rule.name]: encoded.rows })
    targets = encoded.targets
  }
  try {
    checkSize(body)
  } catch {
    throw limit
  }
  return { body, targets }
}

// 不按输入位置配对。核实实际返回的键、顺序和推进后的版本，不推算新值。
function result(output: Result, response: Response, body: unknown, targets: Map<string, bigint>) {
  if (output.kind === "void") {
    if (response.status !== 204 || response.body !== null) invalid("output", "需要空提交确认")
    return
  }
  plain(body, "output")
  if (response.status !== 200 || Object.keys(body).length !== 1) invalid("output", "提交结果形状不符")
  const list = data(body, output.name, "output")
  if (!Array.isArray(list) || list.length !== targets.size || list.length > output.maxItems) {
    invalid(output.name, "结果数量与原批不符")
  }
  const keyField = output.fields.find(f => f.kind === "uuid")
  const version = output.fields.find(f => f.kind === "version")
  if (!keyField || !version) invalid(output.name, "缺少结果主键或版本")
  let last = ""
  const rows = list.map(value => {
    const decoded = row(output.fields, value)
    const id = decoded[keyField.name]
    const current = decoded[version.name]
    if (typeof id !== "string" || id <= last) invalid(keyField.name, "结果主键必须严格递增")
    const previous = targets.get(id)
    if (previous === undefined || typeof current !== "bigint" || current <= previous) {
      invalid(output.name, "结果与原批的键或版本不符")
    }
    last = id
    return decoded
  })
  return Object.freeze({ [output.name]: Object.freeze(rows) })
}

function verify(intent: Intent, evidence: unknown) {
  plain(evidence, "evidence")
  for (const name of ["operationId", "buildId", "intentId"] as const) {
    if (data(evidence, name, name) !== intent[name]) invalid(name, "提交证据与本次意图不符")
  }
  const outcome = data(evidence, "outcome", "outcome")
  if (outcome !== "committed" && outcome !== "rejected" && outcome !== "rolledBack") {
    invalid("outcome", "未确认提交结果")
  }
  return { outcome, evidence }
}

export function prepareSubmission(context: Context, command: Command, input: unknown, encoders: Encoders,
  active: () => boolean, failure: Parameters<Call>[1]) {
  const cursor: Cursor = { index: -1 }
  let batch
  try {
    batch = prepare(command.input, input, encoders, cursor)
  } catch (error) {
    if (!active()) throw failure("FORBIDDEN")
    if (error === limit) throw failure("LIMIT")
    const { batch, index: inputIndex } = cursor
    const name = validationPath(error)
    if (inputIndex >= 0 && batch && name !== undefined) {
      if (batch.fields.some(field => field.name === name)) {
        const prefix = command.input.kind === "variantUpdate" ? command.input.name + "." : ""
        throw failure("INVALID_INPUT", { inputIndex, fieldPath: prefix + batch.name + "." + name })
      }
      throw failure("INVALID_INPUT", { inputIndex })
    }
    throw failure("INVALID_INPUT")
  }
  let intentId
  try {
    intentId = crypto.randomUUID()
  } catch {
    throw failure("EXECUTION_FAILED")
  }
  const intent = Object.freeze({ operationId: command.operationId, buildId: context.buildId, intentId, body: batch.body })
  if (!active()) throw failure("FORBIDDEN")
  return { intent, targets: batch.targets }
}

export function commands(context: Context, { authorize, submit }: { authorize: Authorize, submit: Submit },
  encoders: Encoders = {}) {
  if (typeof authorize !== "function" || typeof submit !== "function") throw new TypeError("缺少可信命令宿主")
  return (command: Command): Call => async (input, failure) => {
    // 普通入口只接受生成器交付的三项。专用命令不能在这里静默丢弃额外约定。
    const fields = Reflect.ownKeys(command)
    if (Object.getPrototypeOf(command) !== Object.prototype || fields.length !== 3 ||
        !fields.includes("operationId") || !fields.includes("input") || !fields.includes("output")) {
      throw failure("FORBIDDEN")
    }
    const access = authorizeCall(context, command.operationId, authorize)
    if (!access) throw failure("FORBIDDEN")
    const { intent, targets } = prepareSubmission(context, command, input, encoders, access.active, failure)
    let confirmed
    try {
      confirmed = verify(intent, await waitForHost(submit(access.ticket, intent), access.signal))
    } catch {
      throw failure("COMMIT_UNKNOWN")
    }
    // 只有绑定本次意图的宿主证据能确认提交。交付失败不能改写已经确认的提交。
    const committed = confirmed.outcome === "committed"
    let code, value
    try {
      if (access.active()) {
        const response = data(confirmed.evidence, "response", "response")
        if (!(response instanceof Response) || response.bodyUsed) invalid("response", "需要原始响应")
        const body = await readBody(response, maxBytes, parseBody, access)
        if (committed) value = result(command.output, response, body, targets)
        else code = rejected(commandErrors, response.status, body)
      }
    } catch {
      code = "EXECUTION_FAILED"
    }
    if (!access.active()) code = committed ? "EXECUTION_FAILED" : "FORBIDDEN"
    if (code) throw failure(code, committed ? "committed" : undefined)
    return value
  }
}
