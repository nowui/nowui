import * as ts from "typescript/ast"
import { keyGroups } from "./model-keys.js"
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

function nullableDefault(settings: ReturnType<typeof options>, node: ts.Node) {
  const nullable = settings.has("nullable") ? settings.get("nullable") : false
  check(typeof nullable === "boolean", node, "nullable 必须是布尔值")
  const initial = settings.get("default")
  check(initial === undefined || initial === null && nullable, node, "当前仅支持可空字段的 null 创建默认值")
  return { nullable, default: initial === null ? "null" : undefined }
}

function enumValues(node: ts.Node) {
  check(ts.isArrayLiteralExpression(node) && node.elements.length, node, "枚举需要非空的字符串字面量数组")
  return node.elements.map(item => {
    check(ts.isStringLiteral(item), item, "枚举键必须直接写成字符串字面量")
    check(item.text.isWellFormed(), item, "枚举键不能含孤立的代理码元")
    return { key: item.text, span: location(item) }
  })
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
      return { ...field, kind: "text", maxLength, ...nullableDefault(settings, value) }
    }
    case "Field.integer": {
      check(args.length <= 1, value, "整数仅支持一组约束")
      const min = options(args[0], ["min"]).get("min")
      check(min === undefined || typeof min === "number", value, "min 必须是安全整数")
      return { ...field, kind: "integer", min }
    }
    case "Field.enum": {
      check(args.length === 1 || args.length === 2, value, "枚举需要键数组和可选的一组约束")
      const settings = options(args[1], ["nullable", "default"])
      return { ...field, kind: "enum", enumValues: enumValues(args[0]!), ...nullableDefault(settings, value) }
    }
    case "Field.int64":
    case "Field.dateOnly":
    case "Field.timeOnly":
    case "Field.localDateTime":
    case "Field.instant": {
      check(args.length <= 1, value, "字段仅支持一组约束")
      const settings = options(args[0], ["nullable", "default"])
      return { ...field, kind: factory.slice("Field.".length), ...nullableDefault(settings, value) }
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
    const factory = reader.bindings.sdk(invocation.expression)
    if (factory === "Field.array") {
      const args = invocation.arguments
      check(args.length === 1 || args.length === 2, value, "数组需要元素定义和可选的数量限制")
      const settings = args[1] ? object(args[1], ["minItems", "maxItems"]) : undefined
      const min = settings?.get("minItems")
      const max = settings?.get("maxItems")
      const minItems = min ? literal(min.value) : 0
      const maxItems = max ? reader.limit(max.value) : undefined
      check(typeof minItems === "number" && minItems >= 0 && minItems <= (maxItems ?? 100) &&
        (maxItems === undefined || maxItems <= 100), value, "数组项数范围须在 0 至 100 之间")
      if (!response && ts.isPropertyAccessExpression(args[0]!)) {
        return { ...field, keys: { column: reader.direct(args[0]!), minItems, maxItems } }
      }
      return { ...field, array: { row: reader.bindings.local(args[0]!), minItems, maxItems } }
    }
    if (response) {
      if (factory === "Field.sum") {
        const column = reader.direct(call(value, 1).arguments[0]!)
        return { ...field, computed: { kind: "sum", column } }
      }
      if (factory === "Field.object") {
        const args = call(value, 2).arguments
        const row = reader.bindings.local(args[0]!)
        const nullable = object(args[1]!, ["nullable"]).get("nullable")
        check(nullable && literal(nullable.value) === true, args[1]!, "单行查询未命中时返回 null，请声明 nullable: true")
        return { ...field, computed: { kind: "nullableObject", row } }
      }
      check(["Field.int64", "Field.count", "Field.boolean"].includes(factory), value, "当前不支持此投影工厂")
      call(value, 0)
      return { ...field, computed: { kind: factory.slice("Field.".length) } }
    }
    return fail(value, "请求字段只支持声明的模型字段或有界数组")
  }
  const source = ts.isIdentifier(value) ? reader.linked(value) : reader.direct(value)
  return { ...field, source, optional: false }
}

export function pageOptions(reader: Reader, invocation: ts.CallExpression) {
  const node = invocation.arguments[1]
  call(invocation, node ? 2 : 1)
  if (!node) return { span: location(invocation) }
  const options = object(node, ["defaultPageSize", "maxPageSize"])
  const max = options.get("maxPageSize")
  const initial = options.get("defaultPageSize")
  check(max, node, "调整页长时须给出 maxPageSize")
  return {
    maxPageSize: reader.limit(max.value),
    defaultPageSize: initial && reader.limit(initial.value),
    span: location(node),
  }
}

export async function readClass(reader: Reader, node: ts.ClassDeclaration) {
  const clause = node.heritageClauses?.[0]
  check(node.name && node.members.length === 0 && !node.typeParameters &&
    node.heritageClauses?.length === 1 && clause?.token === ts.SyntaxKind.ExtendsKeyword &&
    clause.types.length === 1, node, "数据合同必须是直接继承 SDK 工厂的具名空类")
  const base = clause.types[0]!
  check(ts.isExpressionWithTypeArguments(base) && !base.typeArguments, base, "不支持额外类型参数")
  const invocation = call(base.expression)
  const factory = reader.bindings.sdk(invocation.expression)
  const page = factory === "Request.page" ? pageOptions(reader, invocation) : undefined
  const constraints = factory === "Model" ? invocation.arguments[1] : undefined
  if (!page) call(invocation, constraints ? 2 : 1)
  const entries = [...object(invocation.arguments[0]!)]
  if (page) check(entries.length, invocation, "没有自定义筛选时不能声明空分页请求类",
    "在操作中直接写 request: Request.page({})，如已配置页长，请保留第二个参数。")
  const name = node.name.text
  const span = location(node.name)
  if (factory === "Model") {
    const columns = new Map<string, string>()
    const fields = entries.map(([key, { node, value }]) => {
      const field = modelField(reader, key, node, value)
      if (constraints) {
        check(ts.isPropertyAssignment(node), node, "请直接声明持久字段")
        columns.set(reader.bindings.symbol(node.name), field.id)
      }
      return field
    })
    const groups = constraints ? await keyGroups(reader, constraints, columns) : { unique: [], indexes: [] }
    return { kind: "model" as const, model: { id: identity(node), name, span, fields, ...groups } }
  }
  check(["Request", "Request.page", "Response"].includes(factory), base, "未知合同类型")
  const fields = entries.map(([key, { node, value }]) => contractField(reader, key, node, value, factory === "Response"))
  return { kind: "contract" as const, contract: { name, span, factory, fields, page } }
}

export function readLink(reader: Reader, name: string, node: ts.Node) {
  const args = reader.sdkCall(node, "Field.via", 2)
  const key = reader.direct(args[0]!)
  const target = reader.direct(args[1]!)
  reader.links.set(name, { ...target, viaModel: key.model, via: key.field })
}
