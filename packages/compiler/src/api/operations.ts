import * as ts from "typescript/ast"
import { check, location } from "./source.js"
import { create } from "./create.js"
import { readBack } from "./read-back.js"
import { Statements } from "./group-syntax.js"
import { bounded } from "./bounded.js"
import { grouped } from "./grouped.js"
import { conjuncts, existence } from "./predicate.js"
import { pageOptions } from "./declarations.js"
import { PageInputs } from "./page-inputs.js"
import { checkReadOnly } from "./effects.js"
import { service } from "./service.js"
import { deleteLock } from "./locks.js"
import { arrow, call, identity, literal, method, object, parameters, type Reader } from "./syntax.js"

function filter(reader: Reader, model: string, inputs: PageInputs, step: ReturnType<typeof method>, required: boolean) {
  if (required) {
    const { body, params } = arrow(step.args[0]!, 1)
    check(ts.isBinaryExpression(body) && body.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken,
      body, "分页 where 只支持本行字段与必填输入的严格等值，多个条件请依次调用 where")
    const field = reader.queryField(body.left, model, params[0]!)
    return {
      input: reader.member(body.right, inputs.parameter), inputSpan: location(body.right), required: true,
      field, operator: "equal", span: step.span,
    }
  }
  const [source, callback] = step.args
  const condition = { ...inputs.present(source!), required: false, span: step.span }
  const { body, params } = arrow(callback!, 2)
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

function query(reader: Reader, input: ts.Identifier, body: ts.Block, response: ts.Node,
  inlinePage?: ReturnType<typeof pageOptions>) {
  const result = reader.sdkCall(response, "Response.page", 1)
  const inputs = new PageInputs(reader, input, body)
  const page = method(inputs.result, "page", 2)
  check(reader.member(page.args[0]!, input) === "pageIndex" && reader.member(page.args[1]!, input) === "pageSize",
    inputs.result, "分页必须依次传入当前输入的 pageIndex 和 pageSize")

  // 从最外层向内拆调用链，再按源码顺序交付各步。
  let source = page.receiver
  const sorts = []
  const conditions = []
  const groups = []
  while (ts.isCallExpression(source) && ts.isPropertyAccessExpression(source.expression)) {
    const name = source.expression.name.text
    if (name === "from") break
    check(name === "orderBy" || name === "where" || name === "wherePresent" || name === "whereExists",
      source.expression.name, "当前不支持该查询步骤")
    const step = method(source, name, name === "where" ? 1 : 2)
    if (name === "orderBy") {
      check(!conditions.length && !groups.length, source, "请先筛选再排序")
      sorts.push(step)
    } else if (name === "whereExists") groups.push(step)
    else conditions.push({ step, required: name === "where" })
    source = step.receiver
  }

  const from = method(source, "from", 1)
  const selected = reader.sdkCall(from.receiver, "db.select", 1)
  const model = reader.bindings.local(from.args[0]!)
  const filters = conditions.reverse().map(({ step, required }) => filter(reader, model, inputs, step, required))
  inputs.checkUsed()
  const exists = groups.reverse().map(step => existence(reader, step).group)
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
      kind: "query", model, filters, exists, orderBy, inlinePage,
      selected: reader.bindings.local(selected[0]!), response: reader.bindings.local(result[0]!),
    },
  }
}

function writeConditions(reader: Reader, callback: ts.Node, model?: string) {
  const guard = arrow(callback, 2)
  const condition = guard.body
  check(ts.isBinaryExpression(condition) && condition.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken,
    condition, "集合写入必须同时核对行键和旧版本")
  const guards = []
  let precondition
  for (const match of conjuncts(condition)) {
    check(ts.isBinaryExpression(match) && match.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken,
      match, "匹配条件需要严格相等")
    const field = reader.member(match.left, guard.params[1]!)
    if (match.right.kind === ts.SyntaxKind.TrueKeyword || match.right.kind === ts.SyntaxKind.FalseKeyword) {
      check(model, match, "删除只支持行键与旧版本匹配")
      check(!precondition, match, "集合更新最多支持一项原行布尔前置状态")
      precondition = {
        field: { model, field, span: location(match.left) },
        comparison: "equal", value: match.right.kind === ts.SyntaxKind.TrueKeyword, span: location(match),
      }
      continue
    }
    check(guards.length < 2, match, "行键和旧版本之外只支持一项原行字段与 true 或 false 的严格等值")
    guards.push({
      field, input: reader.member(match.right, guard.params[0]!),
      inputSpan: location(match.right), span: location(match),
    })
  }
  check(guards.length === 2, condition, "前置状态不能替代行键或旧版本")
  return { guards, precondition }
}

function command(reader: Reader, input: ts.Identifier, body: ts.Node, recovery: ts.Node | undefined, source?: string) {
  const execute = method(body, "execute", 0)
  const where = method(execute.receiver, "where", 1)
  if (ts.isCallExpression(where.receiver) && ts.isPropertyAccessExpression(where.receiver.expression) &&
    where.receiver.expression.name.text === "delete") {
    check(!source, where.receiver, "互斥分支只能直接执行集合更新")
    const args = reader.sdkCall(where.receiver, "db.delete", 2)
    check(!recovery, recovery ?? body, "当前删除操作未提供回执恢复")
    return {
      execute: execute.span,
      action: {
        kind: "delete", model: reader.bindings.local(args[0]!), items: reader.member(args[1]!, input),
        guards: writeConditions(reader, where.args[0]!).guards, span: location(args[1]!),
      },
    }
  }
  const set = method(where.receiver, "set", 1)
  const update = reader.sdkCall(set.receiver, "db.update", 2)
  const model = reader.bindings.local(update[0]!)
  const collection = update[1]!
  let items
  if (source) {
    check(ts.isPropertyAccessExpression(collection) && !collection.questionDotToken &&
      reader.member(collection.expression, input) === source, collection, "更新集合须直接来自当前判别字段所在的输入对象")
    items = collection.name.text
  } else items = reader.member(collection, input)

  const mapping = arrow(set.args[0]!, 1)
  const assignments = [...object(mapping.body)].map(([field, { node, value }]) => ({
    field, input: reader.member(value, mapping.params[0]!), inputSpan: location(value), span: location(node),
  }))

  if (recovery) check(literal(recovery) === "receipt", recovery, "回执声明只支持 receipt")
  return {
    execute: execute.span,
    action: {
      kind: "command", model, items, set: assignments, ...writeConditions(reader, where.args[0]!, model),
      recovery: recovery ? "receipt" : null, span: location(update[1]!),
    },
  }
}

function variantCommand(reader: Reader, input: ts.Identifier, statement: ts.IfStatement) {
  const test = statement.expression
  check(ts.isBinaryExpression(test) && test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    ts.isPropertyAccessExpression(test.left) && !test.left.questionDotToken && ts.isStringLiteral(test.right),
    test, "须用原输入的判别字段与分支字符串字面量严格比较")
  const source = reader.member(test.left.expression, input)
  function arm(block: ts.Statement) {
    check(ts.isBlock(block), block, "每个互斥分支需要一个代码块")
    const [step, extra] = block.statements
    check(step && !extra && ts.isExpressionStatement(step), extra ?? step ?? block, "每个互斥分支只能执行一次集合更新")
    const result = command(reader, input, step.expression, undefined, source)
    const { kind, ...update } = result.action
    return { execute: result.execute, command: update }
  }
  check(statement.elseStatement, test, "互斥命令必须明确处理其余分支")
  return {
    execute: location(test),
    action: {
      kind: "variantCommand", source, tag: test.left.name.text, selected: test.right.text,
      selectedSpan: location(test.right), arms: [arm(statement.thenStatement), arm(statement.elseStatement)],
    },
  }
}

function write(reader: Reader, input: ts.Identifier, body: ts.Block, recovery?: ts.Node) {
  const [step, extra] = body.statements
  if (step && ts.isIfStatement(step)) {
    check(!extra && !recovery, extra ?? recovery ?? step, "互斥命令只允许一次判别，不支持附加语句或回执")
    return variantCommand(reader, input, step)
  }
  check(step && !extra && ts.isExpressionStatement(step), extra ?? step ?? body,
    "无输出命令须直接执行一条更新或删除链")
  return command(reader, input, step.expression, recovery)
}

function writeWithResult(reader: Reader, input: ts.Identifier, body: ts.Block, response: ts.Node, recovery?: ts.Node) {
  const steps = new Statements(body)
  const first = steps.next()
  if (ts.isVariableStatement(first)) return create(reader, input, body, response, recovery)
  check(ts.isExpressionStatement(first), first, "带结果的命令须从父项插入或一次直接更新开始")
  check(!recovery, recovery ?? first, "当前带结果的更新不支持回执")
  const { execute, action } = command(reader, input, first.expression, undefined)
  check(action.kind === "command", first, "删除只确认提交，不能声明结果")
  const result = readBack(reader, input, action.items, response, steps)
  return { execute, action: { ...action, result } }
}

export function readOperation(reader: Reader, statement: ts.VariableStatement, name: string, invocation: ts.CallExpression) {
  const factory = reader.bindings.sdk(invocation.expression)
  check(factory === "api.query" || factory === "api.command", invocation, "仅支持 api.query 或 api.command")
  const isQuery = factory === "api.query"
  const config = object(call(invocation, 1).arguments[0]!, ["request", "response", "recovery", "execute", "errors", "locks"])
  const request = config.get("request")?.value
  const execute = config.get("execute")?.value
  const response = config.get("response")?.value
  const recovery = config.get("recovery")?.value
  check(execute && ts.isMethodDeclaration(execute) && execute.body && ts.isBlock(execute.body),
    invocation, "请声明 execute 方法")
  if (isQuery) check(response && !recovery, invocation, "查询须声明 response 且不允许 recovery")
  const errors = config.get("errors")?.value
  const declaration = { id: identity(statement), name, span: location(statement.declarationList.declarations[0]!.name) }
  const locks = config.get("locks")?.value
  if (locks) {
    check(!isQuery && request && ts.isIdentifier(request) && !response && !recovery && !errors,
      locks, "参数锁仅支持无回执、无结果的根删除命令")
    const [input, locked] = parameters(execute, 2)
    const binding = deleteLock(reader, locks, locked!)
    const forwarded = service(reader, execute.body, input!, request, undefined, binding)
    if (!forwarded) reader.bindings.local(binding.reference)
    const body = forwarded?.body ?? execute.body
    const result = write(reader, forwarded?.input ?? input!, body)
    check(result.action.kind === "delete", body, "带锁命令须执行一次集合删除")
    return {
      ...declaration, request: forwarded?.request ?? reader.bindings.local(request), serviceCalls: forwarded?.serviceCalls,
      execute: result.execute, action: { ...result.action, lock: binding.lock },
    }
  }
  const [input] = parameters(execute, request ? 1 : 0)
  if (isQuery) checkReadOnly(reader.bindings, execute.body)
  let inlinePage
  if (isQuery && request && ts.isCallExpression(request)) {
    if (reader.bindings.sdk(request.expression) === "Request.page") {
      inlinePage = pageOptions(reader, request)
      check(!object(request.arguments[0]!).size, request.arguments[0]!, "有自定义筛选时请使用具名分页请求类")
      check(response && ts.isCallExpression(response), response ?? invocation, "分页请求须对应 Response.page")
    } else {
      check(errors, invocation, "分组查询必须声明结果缺失的错误")
      return { ...declaration, ...grouped(reader, input!, execute.body, request, response!, errors) }
    }
  }
  if (errors) check(isQuery && response && ts.isIdentifier(response) && request && ts.isIdentifier(request),
    errors, "当前操作尚不支持自定义错误")
  if (input && request && ts.isIdentifier(request) &&
    ((isQuery && response && ts.isIdentifier(response)) || (!isQuery && !response))) {
    const forwarded = service(reader, execute.body, input, request, response)
    if (forwarded) {
      check(!errors, errors ?? invocation, "服务转调暂不支持声明未命中错误")
      const root = { ...declaration, request: forwarded.request, serviceCalls: forwarded.serviceCalls }
      if (forwarded.response) {
        return { ...root, ...bounded(reader, forwarded.body, forwarded.input, forwarded.response) }
      }
      check(!recovery, recovery ?? invocation, "当前跨包更新不支持回执恢复声明")
      return { ...root, ...write(reader, forwarded.input, forwarded.body) }
    }
  }
  const operation = { ...declaration, request: request && !inlinePage ? reader.bindings.local(request) : undefined }
  if (isQuery && response && ts.isIdentifier(response)) {
    return { ...operation, ...bounded(reader, execute.body, input, response, errors) }
  }
  check(input, invocation, "此操作需要声明 request 和对应的 execute 参数")
  if (!isQuery) {
    if (response) return { ...operation, ...writeWithResult(reader, input, execute.body, response, recovery) }
    return { ...operation, ...write(reader, input, execute.body, recovery) }
  }
  return { ...operation, ...query(reader, input, execute.body, response!, inlinePage) }
}
