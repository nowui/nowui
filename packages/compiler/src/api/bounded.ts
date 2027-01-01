import * as ts from "typescript/ast"
import { aggregate, aggregateInput } from "./aggregate.js"
import { constant, ordered, returned, select, Statements } from "./group-syntax.js"
import { conjuncts } from "./predicate.js"
import { ApiError, check, location } from "./source.js"
import { arrow, declaredError, method, object, type Reader } from "./syntax.js"

function invokes(node: ts.Node, name: string) {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === name
}

function equalities(reader: Reader, body: ts.Expression, row: ts.Identifier, input: ts.Identifier, kind: "one" | "some") {
  const keys = []
  let predicate
  for (const term of conjuncts(body)) {
    check(ts.isBinaryExpression(term) && term.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken,
      term, "请用严格等值比较当前行与同一项的全部键字段")
    const field = reader.member(term.left, row)
    const comparison = { field, span: location(term), fieldSpan: location(term.left) }
    if (term.right.kind === ts.SyntaxKind.NullKeyword) {
      check(kind === "one", term, "复合键集合只支持同一项内完整的无条件唯一键等值")
      check(!predicate, term, "one 只支持一项条件唯一的空值判断")
      predicate = comparison
    } else {
      check(keys.length < 32, term, "当前 PostgreSQL 目标每组最多支持 32 个键字段")
      keys.push({ ...comparison, input: reader.member(term.right, input), inputSpan: location(term.right) })
    }
  }
  return { keys, predicate }
}

function setBound(reader: Reader, body: ts.Expression, row: ts.Identifier, input: ts.Identifier) {
  const some = method(body, "some", 1)
  const items = reader.member(some.receiver, input)
  const item = arrow(some.args[0]!, 1)
  const { keys } = equalities(reader, item.body, row, item.params[0]!, "some")
  return { kind: "uniqueSet" as const, items, itemsSpan: location(some.receiver), keys, whereSpan: location(body) }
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
      bound: { kind: "limit" as const, limit: reader.limit(count), span: location(count) },
    }
  }

  if (!one && !input && invokes(end.receiver, "where")) {
    return { kind: "totalQuery", ...aggregateInput(reader, end.receiver), execute: end.span }
  }
  const order = ordered(reader, end.receiver)
  check(input && invokes(order.source, "where"), order.source,
    "one 需要完整主键或唯一键等值条件，list 需要有界键集合或稳定排序后的 limit")
  const where = method(order.source, "where", 1)
  const { model, row } = select(reader, where.receiver)
  const { params, body } = arrow(where.args[0]!, 1)
  const query = { kind: "boundedQuery", model, selected: row, orderBy: order.bind(model), execute: end.span }
  if (one) {
    const bound = { kind: "one" as const, ...equalities(reader, body, params[0]!, input, "one"), whereSpan: location(body) }
    return { ...query, bound }
  }
  if (invokes(body, "some")) return { ...query, bound: setBound(reader, body, params[0]!, input) }
  check(invokes(body, "includes"), body, "主键集合用 includes，复合唯一键须在同一次 some 内逐列比较")
  const includes = method(body, "includes", 1)
  const key = {
    field: reader.member(includes.args[0]!, params[0]!), input: reader.member(includes.receiver, input),
    inputSpan: location(includes.receiver), span: location(body),
  }
  return { ...query, bound: { kind: "keySet" as const, key } }
}

function checkBinding(reader: Reader, value: ts.Node, binding: ts.Identifier) {
  check(ts.isIdentifier(value) && reader.bindings.symbol(value) === reader.bindings.symbol(binding),
    value, "请直接使用接收本次查询结果的原始绑定")
}

function onMissing(reader: Reader, step: ts.Statement, binding: ts.Identifier, errors: ts.Node) {
  const declared = declaredError(errors)
  check(ts.isIfStatement(step), step, "声明未命中错误后必须立即判断 one() 的返回值是否为 null")
  check(!step.elseStatement, step.elseStatement ?? step, "未命中分支只能返回 api.fail，成功时直接返回原行")
  const test = step.expression
  check(ts.isBinaryExpression(test) && test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    test.right.kind === ts.SyntaxKind.NullKeyword, test, "请用 === null 判断本次 one() 的结果")
  checkBinding(reader, test.left, binding)
  const failure = returned(step.thenStatement)
  const [code] = reader.sdkCall(failure, "api.fail", 1)
  check(code && ts.isStringLiteral(code) && code.text === declared.text, code ?? failure,
    "未命中时须返回本操作在 errors 中声明的同一错误码")
  return {
    code: declared.text, declarationSpan: location(declared), bindingSpan: location(binding),
    testSpan: location(test), failSpan: location(failure),
  }
}

// 仅在父行必须命中后读取同一输入键下的全部成员。容量来自响应，禁止用 limit 截断。
function collection(reader: Reader, input: ts.Identifier, scope: ts.Identifier,
  statement: ts.VariableStatement, steps: Statements) {
  const members = constant(statement)
  const list = method(members.value, "list", 0)
  if (invokes(list.receiver, "limit")) {
    const limit = method(list.receiver, "limit", 1)
    throw new ApiError(limit.span, "整组读取不能用 limit 截断成员", "在响应数组声明上限，超限时拒绝交付整组结果。")
  }
  const order = ordered(reader, list.receiver)
  check(order.terms.length === 1, list.receiver, "整组读取须按唯一组的成员列升序排列")
  const where = method(order.source, "where", 1)
  const { model, row } = select(reader, where.receiver)
  const { params, body } = arrow(where.args[0]!, 1)
  const { keys, predicate } = equalities(reader, body, params[0]!, input, "one")
  check(!predicate && keys.length === 1, body, "成员读取只允许范围外键和本次父键输入直接等值")
  const result = returned(steps.next())
  steps.end()
  const fields = [...object(result)]
  check(fields.length === 2, result, "整组读取须依次返回父对象和完整成员数组")
  const [scopeName, first] = fields[0]!
  const [items, second] = fields[1]!
  checkBinding(reader, first.value, scope)
  checkBinding(reader, second.value, members.name)
  return {
    execute: list.span,
    members: {
      childModel: model, memberRow: row, filter: keys[0], orderBy: order.bind(model)[0],
      scope: scopeName, scopeSpan: location(first.value), items,
      itemsBindingSpan: location(members.name), resultSpan: location(second.value),
    },
  }
}

export function bounded(reader: Reader, body: ts.Block, input: ts.Identifier | undefined, response: ts.Node, errors?: ts.Node) {
  const steps = new Statements(body)
  const binding = constant(steps.next())
  const { execute, ...query } = readChain(reader, binding.value, input)
  const step = steps.next()
  if (errors) check("bound" in query && query.bound.kind === "one", errors, "只有单行查询可以声明未命中错误")
  if (ts.isIfStatement(step)) check(errors, step.expression, "请在本操作的 errors 中声明未命中错误")
  const missing = errors && onMissing(reader, step, binding.name, errors)
  const after = missing ? steps.next() : step
  if (missing && ts.isVariableStatement(after)) {
    check(input && "bound" in query && query.bound.kind === "one" &&
      !query.bound.predicate && query.bound.keys.length === 1 && query.orderBy?.length === 0,
      binding.value, "整组读取须先按一个完整父主键等值读取，不能附加排序或条件")
    const { execute: list, members } = collection(reader, input, binding.name, after, steps)
    return {
      execute: list,
      action: {
        kind: "collectionQuery", parentModel: query.model, scopeRow: query.selected,
        parent: query.bound.keys[0], one: execute, onMissing: missing,
        response: reader.bindings.local(response), ...members,
      },
    }
  }
  const result = returned(after)
  steps.end()
  const fields = object(result)
  check(fields.size === 1, result, "读取结果只能交付一个单行或列表字段")
  const [name, { value }] = [...fields][0]!
  checkBinding(reader, value, binding.name)
  return {
    execute,
    action: {
      ...query, response: reader.bindings.local(response), result: name, resultSpan: location(value), onMissing: missing,
    },
  }
}
