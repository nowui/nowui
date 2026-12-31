import * as ts from "typescript/ast"
import { aggregate } from "./aggregate.js"
import { constant, ordered, returned, select, Statements } from "./group-syntax.js"
import { check, location } from "./source.js"
import { arrow, method, object, type Reader } from "./syntax.js"

function invokes(node: ts.Node, name: string) {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === name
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
    "one 需要完整主键等值条件，list 需要有限主键集合或稳定排序后的 limit")
  const where = method(order.source, "where", 1)
  const { model, row } = select(reader, where.receiver)
  const { params, body } = arrow(where.args[0]!, 1)
  let key, source
  if (one) {
    check(ts.isBinaryExpression(body) && body.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken,
      body, "one 必须比较当前行完整主键与请求键是否严格相等")
    key = body.left
    source = body.right
  } else {
    check(invokes(body, "includes"), body, "list 需要按有界的输入主键集合筛选")
    const includes = method(body, "includes", 1)
    key = includes.args[0]!
    source = includes.receiver
  }
  const condition = {
    field: reader.member(key, params[0]!), input: reader.member(source, input),
    inputSpan: location(source), span: location(body),
  }
  return {
    kind: "boundedQuery", model, selected: row, orderBy: order.bind(model), execute: end.span,
    bound: { kind: one ? "one" : "keySet", key: condition },
  }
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
