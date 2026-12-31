import * as ts from "typescript/ast"
import { align, emptyPage, indexTotals } from "./alignment.js"
import { constant, field, key, member, ordered, select, Statements, typedFunction } from "./group-syntax.js"
import { check, location } from "./source.js"
import { arrow, call, literal, method, object, type Reader } from "./syntax.js"

function conditions(reader: Reader, predicate: ReturnType<typeof typedFunction>) {
  const pending = [predicate.expression]
  const terms = []
  while (pending.length) {
    const expression = pending.pop()!
    if (ts.isBinaryExpression(expression)) {
      const operator = expression.operatorToken.kind
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken) {
        pending.push(expression.right, expression.left)
        continue
      }
      check(operator === ts.SyntaxKind.EqualsEqualsEqualsToken || operator === ts.SyntaxKind.GreaterThanToken,
        expression.operatorToken, "条件只支持严格相等、大于和同一行的逻辑与")
      const comparison = operator === ts.SyntaxKind.GreaterThanToken ? "greaterThan" : "equal"
      const value = literal(expression.right)
      check(typeof value === "number" || typeof value === "boolean", expression.right, "条件只支持整数或布尔常量")
      terms.push({
        field: field(reader, expression.left, predicate.parameter, predicate.model),
        comparison, value, span: location(expression),
      })
    } else {
      terms.push({
        field: field(reader, expression, predicate.parameter, predicate.model),
        comparison: "equal", value: true, span: location(expression),
      })
    }
  }
  return terms
}

function parentPage(reader: Reader, statement: ts.Statement, input: ts.Identifier) {
  const page = constant(statement)
  const cursor = method(page.value, "cursorPage", 2)
  member(reader, cursor.args[0]!, input, "cursor")
  member(reader, cursor.args[1]!, input, "pageSize")
  const order = ordered(reader, cursor.receiver)
  const exists = method(order.source, "whereExists", 2)
  const parent = select(reader, exists.receiver)
  const foreignKey = reader.direct(exists.args[0]!)
  const callback = exists.args[1]!
  reader.bindings.local(callback)
  const fn = reader.bindings.declaration(callback)?.parent
  check(fn && ts.isFunctionDeclaration(fn), callback, "关联存在条件必须引用具名纯函数")
  const predicate = typedFunction(reader, fn)
  reader.bindings.usedFunctions.add(fn)
  check(predicate.model === foreignKey.model, fn, "关联条件的形参必须是外键所属的子模型")
  return {
    name: page.name, model: parent.model, header: parent.row, predicate, foreignKey,
    orderBy: order.bind(parent.model), exists: exists.span, span: cursor.span,
  }
}

function keyScope(reader: Reader, collect: ts.Statement, scope: ts.Statement, page: ReturnType<typeof parentPage>) {
  const ids = constant(collect)
  const map = method(ids.value, "map", 1)
  member(reader, map.receiver, page.name, "list")
  const selector = arrow(map.args[0]!, 1)
  const parentKey = reader.member(selector.body, selector.params[0]!)
  const filter = typedFunction(reader, scope)
  const expression = filter.expression
  check(filter.model === page.predicate.model && ts.isBinaryExpression(expression) &&
    expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken,
    expression, "必须同时按页内父键和原关联条件筛选同一子项")
  const includes = method(expression.left, "includes", 1)
  reader.parameter(includes.receiver, ids.name)
  member(reader, includes.args[0]!, filter.parameter, page.foreignKey.field)
  const test = call(expression.right, 1)
  reader.parameter(test.expression, page.predicate.name)
  reader.parameter(test.arguments[0]!, filter.parameter)
  return { parentKey, filter: filter.name, collectKeys: location(selector.body), inPage: location(expression) }
}

function children(reader: Reader, node: ts.Node, predicate: ts.Identifier, model: string) {
  const where = method(node, "where", 1)
  reader.parameter(where.args[0]!, predicate)
  const child = select(reader, where.receiver)
  check(child.model === model, where.receiver, "页内读取必须使用关联条件的子模型")
  return { row: child.row, span: where.span }
}

export function grouped(reader: Reader, input: ts.Identifier, body: ts.Block, request: ts.Node,
  response: ts.Node, errors: ts.Node) {
  const args = reader.sdkCall(request, "Request.cursorPage", 1)
  object(args[0]!, [])
  const output = reader.bindings.local(reader.sdkCall(response, "Response.cursorPage", 1)[0]!)
  check(ts.isArrayLiteralExpression(errors) && errors.elements.length === 1, errors, "须声明分组结果缺失时返回的错误")
  const missingError = literal(errors.elements[0]!)
  check(typeof missingError === "string" && missingError.length, errors, "需要具名错误")

  // 按语句依赖检查。每次链式调用必须被消费，禁止在行映射或循环内读库。
  const steps = new Statements(body)
  const page = parentPage(reader, steps.next(), input)
  emptyPage(reader, steps.next(), page.name)
  const scope = keyScope(reader, steps.next(), steps.next(), page)
  const child = page.foreignKey.model

  const totals = constant(steps.next())
  const list = method(totals.value, "list", 0)
  const groupBy = method(list.receiver, "groupBy", 1)
  const aggregate = children(reader, groupBy.receiver, scope.filter, child)
  const index = indexTotals(reader, steps.next(), steps.next(), totals.name, aggregate.row)
  const previews = constant(steps.next())
  const take = method(previews.value, "takePer", 2)
  const order = ordered(reader, take.receiver)
  const preview = children(reader, order.source, scope.filter, child)
  const result = align(reader, steps.next(), steps.next(), page.name, scope.parentKey, index.map, previews.name, missingError)
  steps.end()
  return {
    execute: page.span,
    action: {
      kind: "groupedQuery", model: page.model, header: page.header, output, key: scope.parentKey,
      orderBy: page.orderBy, foreignKey: page.foreignKey, conditions: conditions(reader, page.predicate),
      aggregate: aggregate.row, aggregateKey: key(reader, groupBy.args[0]!, child), aggregateSpan: list.span,
      indexKey: index.field, preview: preview.row, previewKey: key(reader, take.args[0]!, child),
      previewOrder: order.bind(child), previewSpan: take.span, limit: reader.limit(take.args[1]!),
      missingError, mapping: result.mapping,
      sites: {
        exists: page.exists, collectKeys: scope.collectKeys, inPage: scope.inPage,
        aggregateWhere: aggregate.span, previewWhere: preview.span, index: index.span, ...result.sites,
      },
    },
  }
}
