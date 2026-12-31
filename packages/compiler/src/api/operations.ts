import * as ts from "typescript/ast"
import { check, location } from "./source.js"
import { grouped } from "./grouped.js"
import { arrow, call, identity, literal, method, object, parameters, type Reader } from "./syntax.js"

function filter(reader: Reader, model: string, input: ts.Identifier, step: ReturnType<typeof method>) {
  const [source, callback] = step.args
  const inputName = reader.member(source!, input)
  const { body, params } = arrow(callback!, 2)
  const condition = { input: inputName, inputSpan: location(source!), span: step.span }
  if (ts.isBinaryExpression(body) && body.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
    reader.parameter(body.right, params[1]!)
    const field = reader.queryField(body.left, model, params[0]!)
    return { ...condition, field, operator: "equal" }
  }
  const includes = method(body, "includes", 1)
  reader.parameter(includes.args[0]!, params[1]!)
  const field = reader.queryField(includes.receiver, model, params[0]!)
  return { ...condition, field, operator: "includes" }
}

function query(reader: Reader, input: ts.Identifier, body: ts.Node, response: ts.Node) {
  const result = reader.sdkCall(response, "Response.page", 1)
  const page = method(body, "page", 2)
  check(reader.member(page.args[0]!, input) === "pageIndex" && reader.member(page.args[1]!, input) === "pageSize",
    body, "分页必须依次传入当前输入的 pageIndex 和 pageSize")

  // 从最外层向内拆调用链，再按源码顺序交付各步。
  let source = page.receiver
  const sorts = []
  const conditions = []
  while (ts.isCallExpression(source) && ts.isPropertyAccessExpression(source.expression)) {
    const name = source.expression.name.text
    if (name === "from") break
    check(name === "orderBy" || name === "wherePresent", source.expression.name, "当前不支持该查询步骤")
    const step = method(source, name, 2)
    if (name === "orderBy") {
      check(!conditions.length, source, "请先筛选再排序")
      sorts.push(step)
    } else conditions.push(step)
    source = step.receiver
  }

  const from = method(source, "from", 1)
  const selected = reader.sdkCall(from.receiver, "db.select", 1)
  const model = reader.bindings.local(from.args[0]!)
  const filters = conditions.reverse().map(step => filter(reader, model, input, step))
  const orderBy = sorts.reverse().map(step => {
    const { params, body } = arrow(step.args[0]!, 1)
    const field = reader.queryField(body, model, params[0]!)
    const direction = literal(step.args[1]!)
    check(direction === "asc" || direction === "desc", step.args[1]!, "排序方向必须是 asc 或 desc")
    return { field, direction, span: step.span }
  })
  return {
    execute: page.span,
    action: {
      kind: "query", model, filters, orderBy,
      selected: reader.bindings.local(selected[0]!), response: reader.bindings.local(result[0]!),
    },
  }
}

function command(reader: Reader, input: ts.Identifier, body: ts.Node, recovery: ts.Node) {
  const execute = method(body, "execute", 0)
  const where = method(execute.receiver, "where", 1)
  const set = method(where.receiver, "set", 1)
  const update = reader.sdkCall(set.receiver, "db.update", 2)
  const model = reader.bindings.local(update[0]!)
  const items = reader.member(update[1]!, input)

  const mapping = arrow(set.args[0]!, 1)
  const assignments = [...object(mapping.body)].map(([field, { node, value }]) => ({
    field, input: reader.member(value, mapping.params[0]!), inputSpan: location(value), span: location(node),
  }))

  const guard = arrow(where.args[0]!, 2)
  const condition = guard.body
  check(ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken,
    condition, "集合更新必须同时核对行键和旧版本")
  const guards = [condition.left, condition.right].map(match => {
    check(ts.isBinaryExpression(match) && match.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken,
      match, "匹配条件需要严格相等")
    return {
      field: reader.member(match.left, guard.params[1]!), input: reader.member(match.right, guard.params[0]!),
      inputSpan: location(match.right), span: location(match),
    }
  })
  check(literal(recovery) === "receipt", recovery, "集合更新须声明 receipt")
  return {
    execute: execute.span,
    action: { kind: "command", model, items, set: assignments, guards, recovery: "receipt", span: location(update[1]!) },
  }
}

export function readOperation(reader: Reader, statement: ts.VariableStatement, name: string, invocation: ts.CallExpression) {
  const factory = reader.bindings.sdk(invocation.expression)
  check(factory === "api.query" || factory === "api.command", invocation, "仅支持 api.query 或 api.command")
  const isQuery = factory === "api.query"
  const option = isQuery ? "response" : "recovery"
  const config = object(call(invocation, 1).arguments[0]!, ["request", option, "execute", "errors"])
  const request = config.get("request")?.value
  const execute = config.get("execute")?.value
  const extra = config.get(option)?.value
  check(request && extra && execute && ts.isMethodDeclaration(execute) && execute.body && ts.isBlock(execute.body),
    invocation, `请声明 request、${option} 和 execute 方法`)
  const [input] = parameters(execute, 1)
  const errors = config.get("errors")?.value
  if (isQuery && ts.isCallExpression(request)) {
    check(errors, invocation, "分组查询必须声明结果缺失的错误")
    return {
      id: identity(statement), name, span: location(statement.declarationList.declarations[0]!.name),
      ...grouped(reader, input!, execute.body, request, extra, errors),
    }
  }
  check(!errors, errors ?? invocation, "当前操作尚不支持自定义错误")
  const step = execute.body.statements[0]
  check(step && execute.body.statements.length === 1, execute.body, "execute 只支持一条查询或更新链")
  const operation = {
    id: identity(statement), name, request: reader.bindings.local(request),
    span: location(statement.declarationList.declarations[0]!.name),
  }
  if (isQuery) {
    check(ts.isReturnStatement(step) && step.expression, step, "查询必须返回分页结果")
    return { ...operation, ...query(reader, input!, step.expression, extra) }
  }
  check(ts.isExpressionStatement(step), step, "无输出命令须直接执行更新链")
  return { ...operation, ...command(reader, input!, step.expression, extra) }
}
