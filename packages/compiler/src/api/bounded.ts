import * as ts from "typescript/ast"
import { aggregate } from "./aggregate.js"
import { constant, ordered, returned, select, Statements } from "./group-syntax.js"
import { conjuncts } from "./predicate.js"
import { check, location } from "./source.js"
import { arrow, method, object, type Reader } from "./syntax.js"

function invokes(node: ts.Node, name: string) {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === name
}

function oneBound(reader: Reader, body: ts.Expression, row: ts.Identifier, input: ts.Identifier) {
  const keys = []
  let predicate
  for (const term of conjuncts(body)) {
    check(ts.isBinaryExpression(term) && term.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken,
      term, "one 只支持完整键与请求字段的严格等值及适用的空值条件")
    const field = reader.member(term.left, row)
    const comparison = { field, span: location(term), fieldSpan: location(term.left) }
    if (term.right.kind === ts.SyntaxKind.NullKeyword) {
      check(!predicate, term, "one 只支持一项条件唯一的空值判断")
      predicate = comparison
    } else {
      check(keys.length < 32, term, "当前 PostgreSQL 目标每组最多支持 32 个键字段")
      keys.push({ ...comparison, input: reader.member(term.right, input), inputSpan: location(term.right) })
    }
  }
  if (keys.length === 1 && !predicate) {
    const { field, input, inputSpan, span } = keys[0]!
    return { kind: "one", key: { field, input, inputSpan, span } }
  }
  return { kind: "uniqueOne", keys, predicate, whereSpan: location(body) }
}

function readChain(reader: Reader, expression: ts.Expression, input: ts.Identifier | undefined) {
  const one = invokes(expression, "one")
  const end = method(expression, one ? "one" : "list", 0)
  if (invokes(end.receiver, "limit")) {
    check(!one, expression, "limit 不能证明唯一命中")
    check(!input, input ?? expression, "全局限量读取尚不支持附加输入，请省略 request")
    const limit = method(end.receiver, "limit", 1)
    const order = ordered(reader, limit.receiver)
    const count = limit.args[0]!
    if (invokes(order.source, "groupBy")) {
      return {
        kind: "aggregateQuery", ...aggregate(reader, order), execute: end.span,
        limit: reader.limit(count), limitSpan: location(count),
      }
    }
    const { model, row } = select(reader, order.source)
    return {
      kind: "boundedQuery", model, selected: row, orderBy: order.bind(model), execute: end.span,
      bound: { kind: "limit", limit: reader.limit(count), span: location(count) },
    }
  }

  const order = ordered(reader, end.receiver)
  check(input && invokes(order.source, "where"), order.source,
    "one 需要完整主键或唯一键等值条件，list 需要有限主键集合或稳定排序后的 limit")
  const where = method(order.source, "where", 1)
  const { model, row } = select(reader, where.receiver)
  const { params, body } = arrow(where.args[0]!, 1)
  const query = { kind: "boundedQuery", model, selected: row, orderBy: order.bind(model), execute: end.span }
  if (one) return { ...query, bound: oneBound(reader, body, params[0]!, input) }
  check(invokes(body, "includes"), body, "list 需要按有界的输入主键集合筛选")
  const includes = method(body, "includes", 1)
  const key = {
    field: reader.member(includes.args[0]!, params[0]!), input: reader.member(includes.receiver, input),
    inputSpan: location(includes.receiver), span: location(body),
  }
  return { ...query, bound: { kind: "keySet", key } }
}

export function bounded(reader: Reader, body: ts.Block, input: ts.Identifier | undefined, response: ts.Node) {
  const steps = new Statements(body)
  const binding = constant(steps.next())
  const { execute, ...query } = readChain(reader, binding.value, input)
  const result = returned(steps.next())
  steps.end()
  const fields = object(result)
  check(fields.size === 1, result, "读取结果只能交付一个单行或列表字段")
  const [name, { value }] = [...fields][0]!
  reader.parameter(value, binding.name)
  return {
    execute,
    action: {
      ...query, response: reader.bindings.local(response), result: name, resultSpan: location(value),
    },
  }
}
