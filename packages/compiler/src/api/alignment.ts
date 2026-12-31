import * as ts from "typescript/ast"
import { constant, member, returned } from "./group-syntax.js"
import { check, fail, location } from "./source.js"
import { literal, method, object, parameters, type Reader } from "./syntax.js"

export function emptyPage(reader: Reader, node: ts.Statement, page: ts.Identifier) {
  check(ts.isIfStatement(node) && !node.elseStatement, node, "空页必须提前返回")
  const condition = node.expression
  check(ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    literal(condition.right) === 0 && ts.isPropertyAccessExpression(condition.left) &&
    !condition.left.questionDotToken && condition.left.name.text === "length", condition, "应核对当前页列表长度是否为零")
  member(reader, condition.left.expression, page, "list")
  const result = object(returned(node.thenStatement), ["list", "next"])
  const list = result.get("list")?.value
  const next = result.get("next")?.value
  check(list && ts.isArrayLiteralExpression(list) && !list.elements.length &&
    next?.kind === ts.SyntaxKind.NullKeyword, node.thenStatement, "空页必须返回空列表和空游标")
}

export function indexTotals(reader: Reader, create: ts.Statement, loop: ts.Statement, totals: ts.Identifier, row: string) {
  const map = constant(create)
  const expr = map.value
  check(ts.isNewExpression(expr) && reader.bindings.isBuiltinMap(expr.expression) &&
    expr.arguments?.length === 0 && expr.typeArguments?.length === 2 &&
    expr.typeArguments[0]?.kind === ts.SyntaxKind.StringKeyword, expr, "请使用空的原生 Map<string, 汇总行类型>")
  const type = expr.typeArguments[1]!
  check(ts.isTypeReferenceNode(type) && !type.typeArguments && reader.bindings.local(type.typeName) === row,
    type, "Map 的值必须来自当前汇总行")
  check(ts.isForOfStatement(loop) && !loop.awaitModifier && ts.isVariableDeclarationList(loop.initializer) &&
    loop.initializer.flags & ts.NodeFlags.Const && loop.initializer.declarations.length === 1 &&
    ts.isExpressionStatement(loop.statement), loop, "只允许按汇总键逐项建立本地索引")
  const binding = loop.initializer.declarations[0]!
  check(ts.isIdentifier(binding.name) && !binding.type && !binding.initializer, binding, "请直接绑定汇总行")
  reader.parameter(loop.expression, totals)
  const set = method(loop.statement.expression, "set", 2)
  reader.parameter(set.receiver, map.name)
  reader.parameter(set.args[1]!, binding.name)
  return { map: map.name, field: reader.member(set.args[0]!, binding.name), span: location(set.args[0]!) }
}

function lookup(reader: Reader, node: ts.Statement, map: ts.Identifier, parent: ts.Identifier, parentKey: string) {
  const { name, value } = constant(node)
  const get = method(value, "get", 1)
  reader.parameter(get.receiver, map)
  member(reader, get.args[0]!, parent, parentKey)
  return { name, span: location(value) }
}

function missing(reader: Reader, node: ts.Statement, total: ts.Identifier, preview: ts.Identifier, expected: string) {
  check(ts.isIfStatement(node) && !node.elseStatement && ts.isBinaryExpression(node.expression) &&
    node.expression.operatorToken.kind === ts.SyntaxKind.BarBarToken, node, "缺少汇总或预览时必须中止")
  for (const [value, expectedBinding] of [[node.expression.left, total], [node.expression.right, preview]] as const) {
    check(ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.ExclamationToken,
      value, "必须分别检查汇总和预览是否缺失")
    reader.parameter(value.operand, expectedBinding)
  }
  const expression = returned(node.thenStatement)
  const args = reader.sdkCall(expression, "api.fail", 1)
  check(literal(args[0]!) === expected, args[0]!, "错误必须与操作声明一致")
  return location(expression)
}

export function align(reader: Reader, statement: ts.Statement, end: ts.Statement, page: ts.Identifier,
  parentKey: string, totals: ts.Identifier, previews: ts.Identifier, error: string) {
  const list = constant(statement)
  const map = method(list.value, "map", 1)
  member(reader, map.receiver, page, "list")
  const callback = map.args[0]!
  check(ts.isArrowFunction(callback) && ts.isBlock(callback.body), callback, "需要按原父页顺序逐项组装结果")
  const parent = parameters(callback, 1)[0]!
  const steps = callback.body.statements
  check(steps.length === 4, callback.body, "映射只支持两次按键读取、缺失检查和结果构造")
  const total = lookup(reader, steps[0]!, totals, parent, parentKey)
  const preview = lookup(reader, steps[1]!, previews, parent, parentKey)
  const failure = missing(reader, steps[2]!, total.name, preview.name, error)
  const result = returned(steps[3]!)
  const mapping = [...object(result)].map(([name, { value }]) => {
    check(ts.isPropertyAccessExpression(value) && !value.questionDotToken && ts.isIdentifier(value.expression),
      value, "结果字段必须直接来自父行、汇总或预览")
    const source = reader.bindings.symbol(value.expression)
    const role = source === reader.bindings.symbol(parent) ? "header"
      : source === reader.bindings.symbol(total.name) ? "aggregate"
      : source === reader.bindings.symbol(preview.name) ? "preview"
      : fail(value, "不能从当前组以外的绑定构造结果")
    return { name, role, field: value.name.text, span: location(value) }
  })
  const output = object(returned(end), ["list", "next"])
  const rows = output.get("list")?.value
  const next = output.get("next")?.value
  check(rows && next, end, "返回值必须保留当前列表和原始游标")
  reader.parameter(rows, list.name)
  member(reader, next, page, "next")
  return {
    mapping,
    sites: { lookupTotal: total.span, lookupPreview: preview.span, fail: failure, result: location(result) },
  }
}
