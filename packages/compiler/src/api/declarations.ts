import * as ts from "typescript/ast"
import { keyGroups } from "./model-keys.js"
import { check, fail, location } from "./source.js"
import { arrow, call, identity, literal, method, object, type Reader } from "./syntax.js"

type Properties = ReturnType<typeof object>

function options(node: ts.Node | undefined, allowed: string[]): Properties {
  return node ? object(node, allowed) : new Map()
}

function option(settings: Properties, key: string) {
  const property = settings.get(key)
  return property && literal(property.value)
}

function positive(value: unknown, node: ts.Node): number {
  check(typeof value === "number" && value > 0 && value <= 0xffff_ffff, node, "需要正整数上限")
  return value
}

function allowsNull(settings: Properties) {
  const node = settings.get("nullable")?.value
  if (!node) return false
  const nullable = literal(node)
  check(typeof nullable === "boolean", node, "nullable 必须是布尔值")
  return nullable
}

function nullableDefault(settings: Properties, node: ts.Node, textLimit?: number) {
  const nullable = allowsNull(settings)
  const initial = option(settings, "default")
  if (textLimit !== undefined && typeof initial === "string") {
    const site = settings.get("default")!.value
    check(initial.isWellFormed() && !initial.includes("\0"), site, "文本创建默认值不能含孤立代理码元或 U+0000")
    if (initial.length > textLimit) {
      let length = 0
      for (const _ of initial) if (++length > textLimit) fail(site, "文本创建默认值超出字段长度上限")
    }
    return { nullable, default: { text: initial } }
  }
  check(initial === undefined || initial === null && nullable, node, "当前仅支持可空字段的 null 创建默认值")
  return { nullable, default: initial === null ? "null" : undefined }
}

function bound(settings: Properties, name: "min" | "max") {
  const node = settings.get(name)?.value
  if (!node) return undefined
  const value = literal(node)
  check(typeof value === "number", node, `${name} 必须是安全整数`)
  return value
}

function scalarOptions(node: ts.Node | undefined, kind: "integer" | "boolean") {
  const settings = options(node, kind === "integer" ? ["min", "max", "nullable", "default"] : ["nullable", "default"])
  const nullable = allowsNull(settings)
  const min = bound(settings, "min")
  const max = bound(settings, "max")
  if (min !== undefined && max !== undefined) {
    check(min <= max, settings.get("max")!.value, "整数上限 max 不能小于下限 min")
  }
  const field = { kind, nullable, min, max }
  const initial = settings.get("default")?.value
  if (!initial) return field
  const value = literal(initial)
  if (value === null) {
    check(nullable, initial, "只有可空字段可以声明 null 创建默认值")
    return { ...field, default: "null" }
  }
  if (kind === "boolean") {
    check(typeof value === "boolean", initial, "布尔默认值必须是布尔字面量")
    return { ...field, default: { boolean: value } }
  }
  check(typeof value === "number", initial, "整数默认值必须是安全整数")
  check((min === undefined || value >= min) && (max === undefined || value <= max),
    initial, "整数创建默认值超出字段范围")
  return { ...field, default: { integer: value } }
}

function decimalField(node: ts.Node, members: Properties) {
  const settings = object(node, ["precision", "scale", "currency", "nullable", "default"])
  function digits(name: string, min: number, max: number) {
    const item = settings.get(name)?.value
    const message = `${name} 须为 ${min} 至 ${max} 的十进制整数常量`
    check(item && ts.isNumericLiteral(item), item ?? node, message)
    // 先核对原文字面量，防止小数或指数经 Number 转换后碰巧成为整数。
    const raw = item.getText().replaceAll("_", "")
    check(/^(0|[1-9][0-9]{0,3})$/.test(raw), item, message)
    const value = Number(raw)
    check(value >= min && value <= max, item, message)
    return value
  }
  const precision = digits("precision", 1, 1000)
  const scale = digits("scale", 0, precision)
  const source = settings.get("currency")?.value
  let currency
  if (source) {
    check(ts.isStringLiteral(source), source, "currency 须直接写本模型的币种字段名")
    const member = members.get(source.text)
    check(member, source, "找不到本模型的币种字段")
    currency = { fieldId: identity(member.node), span: location(source) }
  }
  return { decimal: { precision, scale, currency }, ...nullableDefault(settings, node) }
}

function enumValues(node: ts.Node) {
  check(ts.isArrayLiteralExpression(node) && node.elements.length, node, "枚举需要非空的字符串字面量数组")
  return node.elements.map(item => {
    check(ts.isStringLiteral(item), item, "枚举键必须直接写成字符串字面量")
    check(item.text.isWellFormed(), item, "枚举键不能含孤立的代理码元")
    return { key: item.text, span: location(item) }
  })
}

function modelField(reader: Reader, members: Properties, name: string, node: ts.Node, value: ts.Node) {
  const invocation = call(value)
  const args = invocation.arguments
  const field = { name, id: identity(node), span: location(node) }
  const factory = reader.bindings.sdk(invocation.expression)
  switch (factory) {
    case "Field.primaryKey":
      call(value, 0)
      return { ...field, kind: "primaryKey" }
    case "Field.reference": {
      check(args.length === 1 || args.length === 2, value, "外键需要目标模型函数和可选的可空性声明")
      const target = arrow(args[0]!, 0)
      const nullable = allowsNull(options(args[1], ["nullable"]))
      if (args[1]) check(nullable, args[1], "非空外键请省略第二个参数，可空外键请声明 nullable: true")
      return { ...field, kind: "reference", references: reader.bindings.local(target.body), nullable }
    }
    case "Field.text": {
      call(value, 1)
      const settings = options(args[0], ["maxLength", "nullable", "default", "sensitive"])
      const marker = settings.get("sensitive")
      if (marker) {
        check(marker.value.kind === ts.SyntaxKind.TrueKeyword, marker.value, "保护标记只能声明 sensitive: true")
        const initial = settings.get("default")
        check(!initial, initial?.node ?? value, "受保护文本不能声明默认值")
      }
      const sensitive = marker && { span: location(marker.node) }
      const maxLength = positive(option(settings, "maxLength"), value)
      return { ...field, kind: "text", maxLength, sensitive, ...nullableDefault(settings, value, maxLength) }
    }
    case "Field.integer":
    case "Field.boolean": {
      check(args.length <= 1, value, "字段仅支持一组约束")
      return { ...field, ...scalarOptions(args[0], factory === "Field.integer" ? "integer" : "boolean") }
    }
    case "Field.enum": {
      check(args.length === 1 || args.length === 2, value, "枚举需要键数组和可选的一组约束")
      const settings = options(args[1], ["nullable", "default"])
      return { ...field, kind: "enum", enumValues: enumValues(args[0]!), ...nullableDefault(settings, value) }
    }
    case "Field.currency":
      call(value, 0)
      return { ...field, kind: "currency" }
    case "Field.decimal":
      call(value, 1)
      return { ...field, kind: "decimal", ...decimalField(args[0]!, members) }
    case "Field.int64":
    case "Field.dateOnly":
    case "Field.timeOnly":
    case "Field.localDateTime":
    case "Field.instant": {
      check(args.length <= 1, value, "字段仅支持一组约束")
      const settings = options(args[0], ["nullable", "default"])
      return { ...field, kind: factory.slice("Field.".length), ...nullableDefault(settings, value) }
    }
    default: return fail(value, `当前不支持模型字段 ${factory}`)
  }
}

function requestSource(reader: Reader, expression: ts.Node, optional: boolean) {
  if (!ts.isCallExpression(expression)) return { source: reader.direct(expression), optional }
  const { receiver, args } = method(expression, "with", 1)
  check(!ts.isCallExpression(receiver), receiver, "请直接在模型字段上调用一次 with，需要省略时在末尾接 optional()")
  const source = reader.direct(receiver)
  const node = args[0]!
  const settings = object(node, ["maxLength", "min", "max", "nullable"])
  check(settings.size, node, "with 需要至少一项局部限制")
  const length = settings.get("maxLength")?.value
  const nullable = settings.get("nullable")?.value
  if (nullable) check(literal(nullable) === false, nullable, "with 只能用 nullable: false 排除空值")
  const constraint = {
    span: location(node),
    maxLength: length && positive(literal(length), length),
    min: bound(settings, "min"),
    max: bound(settings, "max"),
    nullable: nullable ? false : undefined,
  }
  return { source, optional, constraint }
}

function variant(reader: Reader, value: ts.Node) {
  const [tag, branches] = call(value, 2).arguments
  check(tag && ts.isStringLiteral(tag) && tag.text.length > 0, tag ?? value, "判别字段名必须是非空字符串字面量")
  const members = object(branches!)
  check(members.size === 2, branches!, "当前互斥命令需要两个具名分支")
  const choices = [...members].map(([name, entry]) => {
    check(ts.isPropertyAssignment(entry.node) && name !== "__proto__", entry.node, "请直接声明分支键和对应的请求类")
    return { name, span: location(entry.node.name), request: reader.bindings.local(entry.value) }
  })
  return { tag: tag.text, tagSpan: location(tag), span: location(value), branches: choices }
}

function contractField(reader: Reader, name: string, node: ts.Node, value: ts.Node, response: boolean) {
  const field = { name, span: location(node) }
  if (ts.isPropertyAccessExpression(value) && reader.bindings.sdkExport(value.expression) === "authentication") {
    check(!value.questionDotToken && value.name.text === "verificationId", value, "须直接引用 SDK 验证申请标识")
    return { ...field, computed: { kind: "verificationId", span: location(value) } }
  }
  if (ts.isCallExpression(value)) {
    const invocation = call(value)
    if (ts.isPropertyAccessExpression(invocation.expression)) {
      const member = invocation.expression.name.text
      if (member === "optional" || member === "with") {
        check(!response, value, "响应必须直接投影原字段，不能用请求限制推断读回值域")
        const optional = member === "optional"
        const expression = optional ? method(value, "optional", 0).receiver : value
        return { ...field, ...requestSource(reader, expression, optional) }
      }
    }
    const factory = reader.bindings.sdk(invocation.expression)
    if (factory === "Field.password" || factory === "Field.verificationCode") {
      check(!response, value, "秘密输入不能作为响应")
      call(value, 0)
      return { ...field, computed: { kind: factory.slice("Field.".length), span: location(value) } }
    }
    if (factory === "Field.variant") {
      check(!response, value, "Field.variant 仅可用于请求")
      return { ...field, variant: variant(reader, value) }
    }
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
      if (factory === "Field.masked") {
        const args = call(value, 2).arguments
        const column = reader.direct(args[0]!)
        const rule = args[1]!
        check(ts.isStringLiteral(rule) && rule.text === "phone", rule, "脱敏规则须直接声明为受支持的字符串字面量")
        const masked = { mask: rule.text, span: location(value), ruleSpan: location(rule) }
        return { ...field, computed: { kind: "masked", column, masked } }
      }
      if (factory === "Field.collectionVersion") {
        const column = reader.direct(call(value, 1).arguments[0]!)
        return { ...field, computed: { kind: "collectionVersion", column } }
      }
      if (factory === "Field.sum") {
        const args = invocation.arguments
        check(args.length === 1 || args.length === 2, value, "合计需要原列和可选的可空性声明")
        const column = reader.direct(args[0]!)
        const nullable = allowsNull(options(args[1], ["nullable"]))
        if (args[1]) check(nullable, args[1], "无分组总计须声明 nullable: true，分组合计请省略第二个参数")
        return { ...field, computed: { kind: "sum", column, nullable, span: location(value) } }
      }
      if (factory === "Field.min" || factory === "Field.max") {
        const column = reader.direct(call(value, 1).arguments[0]!)
        return { ...field, computed: { kind: "extremum", operation: factory.slice("Field.".length), column } }
      }
      if (factory === "Field.object") {
        const args = invocation.arguments
        check(args.length === 1 || args.length === 2, value, "对象需要行声明和可选的可空性声明")
        const row = reader.bindings.local(args[0]!)
        const nullable = allowsNull(options(args[1], ["nullable"]))
        if (args[1]) check(nullable, args[1], "可空对象请声明 nullable: true，必须命中时省略第二个参数")
        return { ...field, computed: { kind: "object", row, nullable } }
      }
      check(["Field.int64", "Field.count", "Field.boolean"].includes(factory), value, "当前不支持此投影工厂")
      call(value, 0)
      return { ...field, computed: { kind: factory.slice("Field.".length) } }
    }
    if (factory === "Field.int64" || factory === "Field.boolean") {
      call(value, 0)
      return { ...field, computed: { kind: factory.slice("Field.".length) } }
    }
    return fail(value, "请求字段须直接复用原字段，或声明受支持的标量或数组")
  }
  const source = ts.isIdentifier(value) ? reader.linked(value) : reader.direct(value)
  return { ...field, source, optional: false }
}

export function pageOptions(reader: Reader, invocation: ts.CallExpression, declaration: ts.Node = invocation) {
  const node = invocation.arguments[1]
  call(invocation, node ? 2 : 1)
  const options = node && object(node, ["defaultPageSize", "maxPageSize"])
  const max = options?.get("maxPageSize")
  const initial = options?.get("defaultPageSize")
  if (node) check(max, node, "调整页长时须给出 maxPageSize")
  const limit = (value: ts.Node) => ({ value: reader.limit(value), span: location(value) })
  const maxPageSize = max && limit(max.value)
  const defaultPageSize = initial && limit(initial.value)
  const span = location(node ?? invocation)
  reader.pages?.declarations.set(declaration, {
    requestSpan: node ? location(invocation) : span,
    ...(maxPageSize && { maxPageSize }),
    ...(defaultPageSize && { defaultPageSize }),
  })
  return { maxPageSize: maxPageSize?.value, defaultPageSize: defaultPageSize?.value, span }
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
  const page = factory === "Request.page" ? pageOptions(reader, invocation, node.name) : undefined
  const constraints = factory === "Model" ? invocation.arguments[1] : undefined
  if (!page) call(invocation, constraints ? 2 : 1)
  const members = object(invocation.arguments[0]!)
  const entries = [...members]
  if (page) check(entries.length, invocation, "没有自定义筛选时不能声明空分页请求类",
    "在操作中直接写 request: Request.page({})，如已配置页长，请保留第二个参数。")
  const name = node.name.text
  const span = location(node.name)
  if (factory === "Model") {
    const columns = new Map<string, string>()
    const fields = entries.map(([key, { node, value }]) => {
      const field = modelField(reader, members, key, node, value)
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
