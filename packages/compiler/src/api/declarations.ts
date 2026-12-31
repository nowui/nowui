import * as ts from "typescript/ast"
import { check, fail, location } from "./source.js"
import { arrow, call, identity, literal, method, object, type Reader } from "./syntax.js"

function options(node: ts.Node | undefined, allowed: string[]) {
  const values = new Map<string, ReturnType<typeof literal>>()
  if (node) {
    for (const [name, { value }] of object(node, allowed)) values.set(name, literal(value))
  }
  return values
}

function positive(value: unknown, node: ts.Node): number {
  check(typeof value === "number" && value > 0 && value <= 0xffff_ffff, node, "需要正整数上限")
  return value
}

function modelField(reader: Reader, name: string, node: ts.Node, value: ts.Node) {
  const invocation = call(value)
  const args = invocation.arguments
  const field = { name, id: identity(node), span: location(node) }
  const factory = reader.bindings.sdk(invocation.expression)
  switch (factory) {
    case "Field.primaryKey":
      call(value, 0)
      return { ...field, kind: "primaryKey" }
    case "Field.reference": {
      call(value, 1)
      const target = arrow(args[0]!, 0)
      return { ...field, kind: "reference", references: reader.bindings.local(target.body) }
    }
    case "Field.text": {
      call(value, 1)
      const settings = options(args[0], ["maxLength", "nullable", "default"])
      const maxLength = positive(settings.get("maxLength"), value)
      const nullable = settings.has("nullable") ? settings.get("nullable") : false
      check(typeof nullable === "boolean", value, "nullable 必须是布尔值")
      const initial = settings.get("default")
      check(initial === undefined || initial === null && nullable, value, "当前仅支持可空文本默认 null")
      return { ...field, kind: "text", maxLength, nullable, default: initial === null ? "null" : undefined }
    }
    case "Field.integer": {
      check(args.length <= 1, value, "整数仅支持一组约束")
      const min = options(args[0], ["min"]).get("min")
      check(min === undefined || typeof min === "number", value, "min 必须是安全整数")
      return { ...field, kind: "integer", min }
    }
    case "Field.boolean": {
      check(args.length <= 1, value, "布尔字段仅支持一组约束")
      const initial = options(args[0], ["default"]).get("default")
      check(initial === undefined || typeof initial === "boolean", value, "布尔默认值必须是布尔字面量")
      return { ...field, kind: "boolean", default: initial === undefined ? undefined : { boolean: initial } }
    }
    default: return fail(value, `当前不支持模型字段 ${factory}`)
  }
}

function contractField(reader: Reader, name: string, node: ts.Node, value: ts.Node, response: boolean) {
  const field = { name, span: location(node) }
  if (ts.isCallExpression(value)) {
    const invocation = call(value)
    if (ts.isPropertyAccessExpression(invocation.expression) && invocation.expression.name.text === "optional") {
      const { receiver } = method(value, "optional", 0)
      return { ...field, source: reader.direct(receiver), optional: true }
    }
    if (response) {
      const factory = reader.bindings.sdk(invocation.expression)
      if (factory === "Field.sum") {
        const column = reader.direct(call(value, 1).arguments[0]!)
        return { ...field, computed: { kind: "sum", column } }
      }
      if (factory === "Field.array") {
        if (invocation.arguments.length === 1) {
          return { ...field, array: { row: reader.bindings.local(invocation.arguments[0]!), minItems: 0 } }
        }
        const args = call(value, 2).arguments
        const row = reader.bindings.local(args[0]!)
        const limit = object(args[1]!, ["maxItems"]).get("maxItems")
        check(limit, args[1]!, "预览数组须声明 maxItems")
        return { ...field, computed: { kind: "preview", row, limit: reader.limit(limit.value) } }
      }
      check(["Field.int64", "Field.count", "Field.boolean"].includes(factory), value, "当前不支持此投影工厂")
      call(value, 0)
      return { ...field, computed: { kind: factory.slice("Field.".length) } }
    }
    check(invocation.arguments.length === 1 || invocation.arguments.length === 2, value, "数组需要行类型和可选的数量限制")
    const args = reader.sdkCall(value, "Field.array", invocation.arguments.length)
    const settings = options(args[1], ["minItems", "maxItems"])
    const minItems = settings.has("minItems") ? settings.get("minItems") : 0
    check(typeof minItems === "number" && minItems >= 0 && minItems <= 100, value, "数组下限须在 0 至 100 之间")
    const maxItems = settings.has("maxItems") ? positive(settings.get("maxItems"), value) : undefined
    return { ...field, array: { row: reader.bindings.local(args[0]!), minItems, maxItems } }
  }
  const source = ts.isIdentifier(value) ? reader.linked(value) : reader.direct(value)
  return { ...field, source, optional: false }
}

export function readClass(reader: Reader, node: ts.ClassDeclaration) {
  const clause = node.heritageClauses?.[0]
  check(node.name && node.members.length === 0 && !node.typeParameters &&
    node.heritageClauses?.length === 1 && clause?.token === ts.SyntaxKind.ExtendsKeyword &&
    clause.types.length === 1, node, "数据合同必须是直接继承 SDK 工厂的具名空类")
  const base = clause.types[0]!
  check(ts.isExpressionWithTypeArguments(base) && !base.typeArguments, base, "不支持额外类型参数")
  const invocation = call(base.expression, 1)
  const factory = reader.bindings.sdk(invocation.expression)
  const entries = [...object(invocation.arguments[0]!)]
  const name = node.name.text
  const span = location(node.name)
  if (factory === "Model") {
    const fields = entries.map(([key, { node, value }]) => modelField(reader, key, node, value))
    return { kind: "model" as const, model: { id: identity(node), name, span, fields } }
  }
  check(["Request", "Request.page", "Response"].includes(factory), base, "未知合同类型")
  const fields = entries.map(([key, { node, value }]) => contractField(reader, key, node, value, factory === "Response"))
  return { kind: "contract" as const, contract: { name, span, factory, fields } }
}

export function readLink(reader: Reader, name: string, node: ts.Node) {
  const args = reader.sdkCall(node, "Field.via", 2)
  const key = reader.direct(args[0]!)
  const target = reader.direct(args[1]!)
  reader.links.set(name, { ...target, viaModel: key.model, via: key.field })
}
