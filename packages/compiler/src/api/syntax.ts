import * as ts from "typescript/ast"
import type { ApiPageSite } from "../facts.js"
import type { Bindings } from "./bindings.js"
import { check, fail, location } from "./source.js"

export function identity(node: ts.Node): string {
  const tags = ts.getJSDocTags(node).filter(tag => tag.tagName.text === "nowuiId")
  check(tags.length === 1, node, "声明前需要且只能有一个 @nowuiId UUIDv4",
    "在声明前的 JSDoc 中保留原身份。新增声明请使用未占用的 UUIDv4。")
  return ts.getTextOfJSDocComment(tags[0]?.comment)?.trim().toLowerCase() ?? ""
}

export function call(node: ts.Node, count?: number) {
  check(ts.isCallExpression(node) && !node.questionDotToken && !node.typeArguments &&
    !node.arguments.some(ts.isSpreadElement), node, "需要普通调用，不支持可选调用、显式泛型或展开")
  if (count !== undefined) check(node.arguments.length === count, node, `需要 ${count} 个实参`)
  return node
}

export function method(node: ts.Node, name: string, count: number) {
  const invocation = call(node, count)
  const target = invocation.expression
  check(ts.isPropertyAccessExpression(target) && !target.questionDotToken && target.name.text === name,
    target, `此处需要 .${name}(...)`)
  return { receiver: target.expression, args: invocation.arguments, span: location(target.name) }
}

export function declaredError(errors: ts.Node) {
  check(ts.isArrayLiteralExpression(errors) && errors.elements.length, errors, "须声明结果缺失时返回的错误")
  const [declared, extra] = errors.elements
  check(!extra, extra ?? errors, "只允许声明一个错误码，不能重复或追加")
  check(declared && ts.isStringLiteral(declared) && declared.text.isWellFormed(), declared ?? errors,
    "错误码须为有效的字符串字面量")
  return declared
}

export function object(node: ts.Node, allowed?: string[]) {
  check(ts.isObjectLiteralExpression(node), node, "需要直接声明对象字面量")
  const values = new Map<string, { node: ts.ObjectLiteralElementLike, value: ts.Node }>()
  for (const item of node.properties) {
    check("name" in item && item.name && ts.isIdentifier(item.name), item,
      "请直接用标识符声明属性名，不支持引号键、计算属性或展开")
    const name = item.name.text
    check(!values.has(name) && (!allowed || allowed.includes(name)), item, `不支持重复或未知属性 ${name}`)
    if (ts.isPropertyAssignment(item)) values.set(name, { node: item, value: item.initializer })
    else if (ts.isShorthandPropertyAssignment(item) && !item.objectAssignmentInitializer) {
      values.set(name, { node: item, value: item.name })
    } else if (ts.isMethodDeclaration(item) && name === "execute") {
      values.set(name, { node: item, value: item })
    } else fail(item, "不支持此属性写法")
  }
  return values
}

export function literal(node: ts.Node): string | number | boolean | null {
  if (ts.isStringLiteral(node)) return node.text
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (node.kind === ts.SyntaxKind.NullKeyword) return null
  const negative = ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken
  const digits = negative ? node.operand : node
  if (ts.isNumericLiteral(digits)) {
    // 先核对原文。小数和指数可能在转成 number 时已经被舍入为整数。
    const raw = digits.getText().replaceAll("_", "")
    check(/^(0|[1-9][0-9]{0,15})$/.test(raw), node, "请直接写安全范围内的十进制整数")
    const magnitude = BigInt(raw)
    check(magnitude <= Number.MAX_SAFE_INTEGER, node, "整数必须在安全范围内")
    return Number(negative ? -magnitude : magnitude)
  }
  return fail(node, "此处仅允许字面量")
}

export function parameters(node: ts.ArrowFunction | ts.MethodDeclaration, count: number) {
  check(!node.modifiers?.length && !node.asteriskToken && !node.typeParameters && !node.type &&
    node.parameters.length === count, node, `需要 ${count} 个普通参数的同步回调`)
  return node.parameters.map(parameter => {
    check(ts.isIdentifier(parameter.name) && !parameter.type && !parameter.initializer &&
      !parameter.questionToken && !parameter.dotDotDotToken && !parameter.modifiers?.length,
      parameter, "回调参数须直接命名并使用推导类型")
    return parameter.name
  })
}

export function arrow(node: ts.Node, count: number) {
  check(ts.isArrowFunction(node), node, "需要直接声明箭头函数")
  const params = parameters(node, count)
  let body = node.body
  while (ts.isParenthesizedExpression(body)) body = body.expression
  check(!ts.isBlock(body), body, "此处仅允许单一表达式")
  return { params, body }
}

export interface Column {
  model: string
  field: string
  span: ReturnType<typeof location>
  via?: string
  viaModel?: string
}

export class Reader {
  readonly links = new Map<string, Column>()
  readonly constants = new Map<string, number>()
  readonly pages?: {
    declarations: Map<ts.Node, Pick<ApiPageSite, "requestSpan" | "maxPageSize" | "defaultPageSize">>
    requests: Map<string, ts.Node>
  }

  constructor(readonly bindings: Bindings, collectPages = false) {
    if (collectPages) this.pages = { declarations: new Map(), requests: new Map() }
  }

  limit(node: ts.Node) {
    const value = ts.isIdentifier(node) ? this.constants.get(this.bindings.local(node)) : literal(node)
    check(typeof value === "number" && value > 0 && value <= 0xffff_ffff, node, "数量上限必须是正整数常量")
    return value
  }

  sdkCall(node: ts.Node, expected: string, count: number) {
    const invocation = call(node, count)
    check(this.bindings.sdk(invocation.expression) === expected, invocation.expression, `需要 ${expected}`)
    return invocation.arguments
  }

  parameter(node: ts.Node, parameter: ts.Identifier) {
    check(ts.isIdentifier(node) && this.bindings.symbol(node) === this.bindings.symbol(parameter),
      node, `必须使用当前回调参数 ${parameter.text}，不能使用捕获值`,
      `将这一处引用改为当前作用域中绑定的 ${parameter.text}。`)
  }

  member(node: ts.Node, parameter: ts.Identifier) {
    check(ts.isPropertyAccessExpression(node) && !node.questionDotToken, node, "请直接读取参数的字段")
    this.parameter(node.expression, parameter)
    return node.name.text
  }

  direct(node: ts.Node): Column {
    check(ts.isPropertyAccessExpression(node) && !node.questionDotToken, node, "需要 Model.fields.field")
    const owner = node.expression
    check(ts.isPropertyAccessExpression(owner) && owner.name.text === "fields" && !owner.questionDotToken, owner, "请从模型的 fields 读取")
    return { model: this.bindings.local(owner.expression), field: node.name.text, span: location(node.name) }
  }

  linked(node: ts.Node): Column {
    const link = this.links.get(this.bindings.local(node))
    check(link, node, "此处须引用具名 Field.via 声明")
    return { ...link, span: location(node) }
  }

  queryField(node: ts.Node, model: string, row: ts.Identifier): Column {
    if (ts.isCallExpression(node)) {
      const args = this.sdkCall(node, "db.value", 2)
      this.parameter(args[0]!, row)
      return this.linked(args[1]!)
    }
    return { model, field: this.member(node, row), span: location(node) }
  }
}
