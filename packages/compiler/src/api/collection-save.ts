// 只接受一个父键下的两个有界差集。集合与各自的回调均按真实符号核对。
import * as ts from "typescript/ast"
import { constant, member, ordered, returned, select, Statements } from "./group-syntax.js"
import { collectionLock } from "./locks.js"
import { writeConditions } from "./predicate.js"
import { check, location } from "./source.js"
import { arrow, literal, method, object, type Reader } from "./syntax.js"

const K = ts.SyntaxKind

function binary(node: ts.Node, kind: ts.SyntaxKind) {
  check(ts.isBinaryExpression(node) && node.operatorToken.kind === kind, node, "整组核对的运算或条件不完整")
  return node
}

function property(node: ts.Node, name: string) {
  check(ts.isPropertyAccessExpression(node) && !node.questionDotToken && node.name.text === name,
    node, "须直接读取 " + name)
  return node.expression
}

function index(reader: Reader, step: ts.Statement) {
  const { name, value } = constant(step)
  check(ts.isNewExpression(value) && reader.bindings.isBuiltinSet(value.expression) &&
    !value.typeArguments && value.arguments?.length === 1, value, "请用原生 Set 建立成员键集合")
  const map = method(value.arguments[0]!, "map", 1)
  const row = arrow(map.args[0]!, 1)
  return { name, rows: map.receiver, field: reader.member(row.body, row.params[0]!), span: location(value) }
}

function difference(reader: Reader, step: ts.Statement, excluded: ts.Identifier, field: string) {
  const { name, value } = constant(step)
  const filter = method(value, "filter", 1)
  const { params, body } = arrow(filter.args[0]!, 1)
  check(ts.isPrefixUnaryExpression(body) && body.operator === K.ExclamationToken, body, "须排除另一集合中已有的键")
  const has = method(body.operand, "has", 1)
  reader.parameter(has.receiver, excluded)
  member(reader, has.args[0]!, params[0]!, field)
  return { name, rows: filter.receiver, span: location(value) }
}

function branch(step: ts.Statement) {
  check(ts.isIfStatement(step) && !step.elseStatement, step, "须在独立条件下执行一次失败或写入")
  let body = step.thenStatement
  if (ts.isBlock(body)) {
    check(body.statements.length === 1, body, "分支只允许一条语句")
    body = body.statements[0]!
  }
  return { test: step.expression, body }
}

function failure(reader: Reader, step: ts.Statement, declaration: ts.Expression) {
  const { test, body } = branch(step)
  const fail = returned(body)
  const [code] = reader.sdkCall(fail, "api.fail", 1)
  check(ts.isStringLiteral(declaration) && declaration.text.isWellFormed() && code &&
    ts.isStringLiteral(code) && code.text === declaration.text, fail, "请按核对顺序使用本操作声明的错误码")
  return { test, error: { code: declaration.text, declarationSpan: location(declaration),
    testSpan: location(test), failSpan: location(fail) } }
}

function read(reader: Reader, step: ts.Statement, input: ts.Identifier, end: "one" | "list") {
  const binding = constant(step)
  const terminal = method(binding.value, end, 0)
  const order = ordered(reader, terminal.receiver)
  check(order.terms.length === (end === "one" ? 0 : 1), terminal.receiver, "仅原组需要一次成员排序")
  const where = method(order.source, "where", 1)
  const { model, row } = select(reader, where.receiver)
  const callback = arrow(where.args[0]!, 1)
  const match = binary(callback.body, K.EqualsEqualsEqualsToken)
  const term = { field: reader.member(match.left, callback.params[0]!), input: reader.member(match.right, input),
    span: location(match), fieldSpan: location(match.left), inputSpan: location(match.right) }
  return { name: binding.name, row, model, term, order: order.bind(model)[0], span: terminal.span }
}

function lengthTest(reader: Reader, node: ts.Node, binding: ts.Identifier, operator: ts.SyntaxKind) {
  const test = binary(node, operator)
  member(reader, test.left, binding, "length")
  check(literal(test.right) === 0, test.right, "须与零比较差集长度")
}

function write(reader: Reader, step: ts.Statement, binding: ts.Identifier, model: string, remove: boolean) {
  const { test, body } = branch(step)
  lengthTest(reader, test, binding, K.GreaterThanToken)
  check(ts.isExpressionStatement(body), body, "非空差集须直接执行集合写入")
  const execute = method(body.expression, "execute", 0)
  const chain = method(execute.receiver, remove ? "where" : "values", 1)
  const args = reader.sdkCall(chain.receiver, remove ? "db.delete" : "db.insert", 2)
  check(reader.bindings.local(args[0]!) === model, args[0]!, "只能写入本次读取的同一关系模型")
  reader.parameter(args[1]!, binding)
  return { callback: chain.args[0]!, execute: execute.span, sites: { testSpan: location(test), span: location(args[1]!) } }
}

export function saveCollection(reader: Reader, input: ts.Identifier, locked: ts.Identifier, locks: ts.Node,
  errors: ts.Node, body: ts.Block) {
  const lock = collectionLock(reader, locks, locked)
  check(ts.isArrayLiteralExpression(errors) && errors.elements.length === 3, errors, "整组保存需要三项声明错误")
  const steps = new Statements(body)
  const wanted = index(reader, steps.next())
  const items = reader.member(wanted.rows, input)
  const invalid = failure(reader, steps.next(), errors.elements[0]!)
  const duplicate = binary(invalid.test, K.BarBarToken)
  const selection = binary(duplicate.left, K.BarBarToken)
  const positive = binary(selection.left, K.LessThanToken)
  const versionInput = reader.member(positive.left, input)
  check(ts.isBigIntLiteral(positive.right) && positive.right.text === "1n", positive.right, "集合版本须为正整数")
  const clearTest = binary(selection.right, K.ExclamationEqualsEqualsToken)
  const clear = reader.member(clearTest.left, input)
  check(ts.isParenthesizedExpression(clearTest.right), clearTest.right, "明确清空须与目标集合为空一致")
  const empty = binary(clearTest.right.expression, K.EqualsEqualsEqualsToken)
  member(reader, property(empty.left, "length"), input, items)
  check(literal(empty.right) === 0, empty.right, "须核对目标集合是否为空")
  const size = binary(duplicate.right, K.ExclamationEqualsEqualsToken)
  member(reader, size.left, wanted.name, "size")
  member(reader, property(size.right, "length"), input, items)

  const scope = read(reader, steps.next(), input, "one")
  const stale = failure(reader, steps.next(), errors.elements[1]!)
  const mismatch = binary(stale.test, K.BarBarToken)
  const missing = binary(mismatch.left, K.EqualsEqualsEqualsToken)
  reader.parameter(missing.left, scope.name)
  check(missing.right.kind === K.NullKeyword, missing.right, "先核对父行是否命中")
  const version = binary(mismatch.right, K.ExclamationEqualsEqualsToken)
  const versionName = reader.member(version.left, scope.name)
  member(reader, version.right, input, versionInput)
  const current = read(reader, steps.next(), input, "list")
  const existing = index(reader, steps.next())
  reader.parameter(existing.rows, current.name)
  const remove = difference(reader, steps.next(), wanted.name, existing.field)
  reader.parameter(remove.rows, current.name)
  const add = difference(reader, steps.next(), existing.name, wanted.field)
  member(reader, add.rows, input, items)
  const unchanged = failure(reader, steps.next(), errors.elements[2]!)
  const both = binary(unchanged.test, K.AmpersandAmpersandToken)
  lengthTest(reader, both.left, remove.name, K.EqualsEqualsEqualsToken)
  lengthTest(reader, both.right, add.name, K.EqualsEqualsEqualsToken)

  const deletion = write(reader, steps.next(), remove.name, current.model, true)
  const guards = writeConditions(reader, deletion.callback).guards
  const insertion = write(reader, steps.next(), add.name, current.model, false)
  steps.end()
  const mapping = arrow(insertion.callback, 1)
  const fields = [...object(mapping.body)]
  check(fields.length === 2, mapping.body, "只写父键和新增成员键")
  function assignment(index: number, owner: ts.Identifier) {
    const [field, { value, node }] = fields[index]!
    return { field, input: reader.member(value, owner), span: location(node), inputSpan: location(value) }
  }
  return { execute: insertion.execute, action: {
    kind: "collectionSave", lock, versionInput, items, clear, target: wanted.field,
    wanted: wanted.span, invalid: invalid.error, parentModel: scope.model, scopeRow: scope.row,
    parent: scope.term, one: scope.span, versionName, stale: stale.error, childModel: current.model,
    currentRow: current.row, member: existing.field, filter: current.term, orderBy: current.order, list: current.span,
    existing: existing.span, remove: remove.span, add: add.span, unchanged: unchanged.error,
    delete: { ...deletion.sites, key: guards[0], version: guards[1], execute: deletion.execute },
    insert: { ...insertion.sites, source: assignment(0, input), target: assignment(1, mapping.params[0]!) },
  } }
}
