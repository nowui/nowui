import { createHash } from "node:crypto"
import { errors, type Field, type Input, type Output } from "./client.js"
import { maxBytes, parseBody } from "./json.js"
import { integer } from "./wire.js"

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function object(value: unknown): asserts value is Record<string, unknown> {
  check(value !== null && typeof value === "object" && !Array.isArray(value), "候选需要对象")
}

function exact(value: Record<string, unknown>, ...keys: string[]) {
  check(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
    "候选字段不完整或包含未支持的字段")
}

function id(value: unknown) {
  check(typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value),
    "候选身份需要规范 UUIDv4")
  return value
}

function nameOf(value: unknown) {
  check(typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(value) &&
    !["prototype", "constructor"].includes(value), "公开名称无效")
  return value
}

function inputOf(value: unknown): Input {
  object(value)
  const { kind } = value
  if (kind === "none") {
    exact(value, "kind")
    return { kind }
  }
  const name = nameOf(value.name)
  if (kind === "uuid") {
    exact(value, "kind", "name")
    return { kind, name }
  }
  check(kind === "uuidArray", "不支持此输入合同")
  exact(value, "kind", "name", "minItems", "maxItems")
  const maxItems = integer(value.maxItems, "maxItems", 1, 100)
  return { kind, name, minItems: integer(value.minItems, "minItems", 0, maxItems), maxItems }
}

function fieldOf(value: unknown): Field {
  object(value)
  const name = nameOf(value.name)
  const { kind, nullable } = value
  check(typeof nullable === "boolean", "缺少字段可空性")
  const common = ["name", "kind", "nullable"]
  if (kind === "text") {
    exact(value, ...common, "maxLength")
    return { name, kind, nullable, maxLength: integer(value.maxLength, "maxLength", 1) }
  }
  if (kind === "integer") {
    exact(value, ...common, "min")
    return { name, kind, nullable, min: integer(value.min, "min") }
  }
  exact(value, ...common)
  check(kind === "uuid" || kind === "version", "不支持此字段类型")
  return { name, kind, nullable }
}

function outputOf(value: unknown, input: Input): Output {
  object(value)
  const name = nameOf(value.name)
  const { kind } = value
  check(Array.isArray(value.fields) && value.fields.length > 0 && value.fields.length <= 64, "输出字段数无效")
  const fields = value.fields.map(fieldOf)
  check(new Set(fields.map(field => field.name)).size === fields.length, "输出字段重复")
  if (input.kind === "uuid") {
    exact(value, "kind", "name", "fields")
    check(kind === "nullableObject", "单键读取需要可空对象")
    return { kind, name, fields }
  }
  exact(value, "kind", "name", "maxItems", "fields")
  check(kind === "list", "集合读取需要列表")
  const maxItems = integer(value.maxItems, "maxItems", 1, 100)
  if (input.kind === "uuidArray") check(maxItems === input.maxItems, "键集和列表上限不符")
  return { kind, name, maxItems, fields }
}

function operationOf(value: unknown) {
  object(value)
  exact(value, "operationId", "name", "kind", "input", "output", "errors")
  check(value.kind === "query", "只接受有界读取候选")
  const name = nameOf(value.name)
  check(!["request", "InputOf", "OutputOf", "ErrorOf", "isApiError", "default", "then"].includes(name),
    "操作名称与公开入口冲突")
  const codes = value.errors
  const known = Object.keys(errors)
  check(Array.isArray(codes) && codes.length === known.length && known.every(code => codes.includes(code)),
    "错误合同与当前客户端不符")
  const input = inputOf(value.input)
  return { operationId: id(value.operationId), name, input, output: outputOf(value.output, input) }
}

export function candidate(source: string) {
  const value = parseBody(source)
  object(value)
  exact(value, "formatVersion", "candidateId", "providerApplicationId", "consumerProjectId",
    "target", "buildId", "maxRequestBytes", "maxResponseBytes", "operations")
  check(value.formatVersion === 1 && value.maxRequestBytes === maxBytes && value.maxResponseBytes === maxBytes,
    "候选版本或正文上限不符")
  const { target, buildId, candidateId } = value
  check(target === "web" || target === "app", "缺少明确的客户端目标")
  check(typeof buildId === "string" && /^[0-9a-f]{64}$/.test(buildId), "构建标识无效")
  const bytes = JSON.stringify({ ...value, candidateId: "" })
  check(typeof candidateId === "string" && createHash("sha256").update(bytes).digest("hex") === candidateId,
    "候选摘要不符")
  const context = {
    providerApplicationId: id(value.providerApplicationId), consumerProjectId: id(value.consumerProjectId),
    target, buildId, candidateId
  }
  check(Array.isArray(value.operations) && value.operations.length > 0, "没有获准操作")
  const operations = value.operations.map(operationOf)
  check(new Set(operations.map(op => op.operationId)).size === operations.length &&
    new Set(operations.map(op => op.name)).size === operations.length, "操作身份或导出名称重复")
  return { context, operations }
}
