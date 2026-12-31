import * as ts from "typescript/ast"
import { align, emptyPage, indexTotals } from "./alignment.js"
import { existence } from "./predicate.js"
import { constant, key, member, ordered, select, Statements, typedFunction } from "./group-syntax.js"
import { check, location } from "./source.js"
import { arrow, call, method, object, type Reader } from "./syntax.js"

function parentPage(reader: Reader, statement: ts.Statement, input: ts.Identifier) {
  const page = constant(statement)
  const cursor = method(page.value, "cursorPage", 2)
  member(reader, cursor.args[0]!, input, "cursor")
  member(reader, cursor.args[1]!, input, "pageSize")
  const order = ordered(reader, cursor.receiver)
  const exists = method(order.source, "whereExists", 2)
  const parent = select(reader, exists.receiver)
  const { predicate, group } = existence(reader, exists)
  return {
    name: page.name, model: parent.model, header: parent.row, predicate, group,
    orderBy: order.bind(parent.model), span: cursor.span,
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
  member(reader, includes.args[0]!, filter.parameter, page.group.foreignKey.field)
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
  check(ts.isArrayLiteralExpression(errors) && errors.elements.length, errors, "须声明分组结果缺失时返回的错误")
  const [declared, extra] = errors.elements
  check(!extra, extra ?? errors, "分组查询只允许声明一个错误码，不能重复或追加")
  check(declared && ts.isStringLiteral(declared) && declared.text.isWellFormed(), declared ?? errors,
    "错误码须为有效的字符串字面量")
  const missingError = declared.text

  // 按语句依赖检查。每次链式调用必须被消费，禁止在行映射或循环内读库。
  const steps = new Statements(body)
  const page = parentPage(reader, steps.next(), input)
  emptyPage(reader, steps.next(), page.name)
  const scope = keyScope(reader, steps.next(), steps.next(), page)
  const child = page.group.foreignKey.model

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
      orderBy: page.orderBy, foreignKey: page.group.foreignKey, conditions: page.group.conditions,
      aggregate: aggregate.row, aggregateKey: key(reader, groupBy.args[0]!, child), aggregateSpan: list.span,
      indexKey: index.field, preview: preview.row, previewKey: key(reader, take.args[0]!, child),
      previewOrder: order.bind(child), previewSpan: take.span, limit: reader.limit(take.args[1]!),
      missingError, missingErrorSpan: location(declared), mapping: result.mapping,
      sites: {
        exists: page.group.span, collectKeys: scope.collectKeys, inPage: scope.inPage,
        aggregateWhere: aggregate.span, previewWhere: preview.span, index: index.span, ...result.sites,
      },
    },
  }
}
