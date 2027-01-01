import * as ts from "typescript/ast"
import { constant, member, returned, Statements } from "./group-syntax.js"
import { check, location } from "./source.js"
import { arrow, literal, method, object, type Reader } from "./syntax.js"

function insert(reader: Reader, expression: ts.Node, arity: number) {
  const execute = method(expression, "execute", 0)
  const values = method(execute.receiver, "values", 1)
  const args = reader.sdkCall(values.receiver, "db.insert", 2)
  const mapping = arrow(values.args[0]!, arity)
  return {
    model: reader.bindings.local(args[0]!), input: args[1]!, execute: execute.span,
    fields: object(mapping.body), params: mapping.params,
  }
}

function parentInsert(reader: Reader, step: ts.Statement, input: ts.Identifier) {
  const parents = constant(step)
  const row = insert(reader, parents.value, 2)
  const items = reader.member(row.input, input)
  const values = []
  let path
  for (const [field, { node, value }] of row.fields) {
    if (ts.isBinaryExpression(value)) {
      check(!path && value.operatorToken.kind === ts.SyntaxKind.PlusToken && ts.isStringLiteral(value.left),
        value, "生成键只能与一个固定文本前缀拼接")
      const key = reader.member(value.right, row.params[1]!)
      path = { field, prefix: value.left.text, key, keySpan: location(value.right), span: location(node) }
    } else {
      values.push({
        field, input: reader.member(value, row.params[0]!), inputSpan: location(value), span: location(node),
      })
    }
  }
  check(path, parents.value, "需要从当前行的生成键构造一个文本字段")
  const parent = { model: row.model, items, values, span: location(row.input), execute: row.execute }
  return { name: parents.name, parent, path }
}

// 只从 db.insert 的执行结果解构原项和本次生成键。局部名称可以不同。
function pair(node: ts.Node, withItem: boolean) {
  check(ts.isArrowFunction(node) && !node.modifiers?.length && !node.type && !node.typeParameters &&
    node.parameters.length === 1, node, "请直接解构插入结果")
  const parameter = node.parameters[0]!
  check(ts.isObjectBindingPattern(parameter.name) && !parameter.type && !parameter.initializer &&
    !parameter.dotDotDotToken && !parameter.questionToken, parameter, "请解构当前插入结果的字段")
  const bindings = new Map<string, ts.Identifier>()
  for (const binding of parameter.name.elements) {
    check(binding.name, binding, "请给解构的属性命名")
    const property = binding.propertyName ?? binding.name
    check(ts.isIdentifier(binding.name) && ts.isIdentifier(property) && !binding.initializer && !binding.dotDotDotToken &&
      !bindings.has(property.text), binding, "不能重建、重复或替换原项与生成键")
    bindings.set(property.text, binding.name)
  }
  const key = bindings.get("key")
  const item = bindings.get("item")
  check(key && (withItem ? item && bindings.size === 2 : bindings.size === 1),
    parameter, withItem ? "需要同时解构 item 和 key" : "返回值只取 key")
  return { key, item, body: node.body }
}

function flatten(reader: Reader, statement: ts.Statement, parents: ReturnType<typeof parentInsert>) {
  const children = constant(statement)
  const flat = method(children.value, "flatMap", 1)
  reader.parameter(flat.receiver, parents.name)
  const parent = pair(flat.args[0]!, true)
  const map = method(parent.body, "map", 1)
  const items = reader.member(map.receiver, parent.item!)
  const row = arrow(map.args[0]!, 1)
  let keyField, childField, parentKey
  for (const [name, { value }] of object(row.body)) {
    if (ts.isIdentifier(value)) {
      check(!childField, value, "原子项只能传递一次")
      reader.parameter(value, row.params[0]!)
      childField = name
    } else {
      check(ts.isPropertyAccessExpression(value), value, "子项必须保留原始引用，不允许重建或替换")
      check(!keyField, value, "每个子项只能绑定一处父键")
      member(reader, value, parent.key, parents.path.key)
      keyField = name
      parentKey = location(value)
    }
  }
  check(keyField && childField && parentKey, row.body, "需要保留所属父键和原子项")
  return {
    name: children.name, keyField, childField, items, span: location(map.receiver),
    parentKey, flatten: flat.span,
  }
}

function childInsert(reader: Reader, statement: ts.Statement, children: ReturnType<typeof flatten>) {
  check(ts.isIfStatement(statement) && !statement.elseStatement && ts.isBlock(statement.thenStatement),
    statement, "子项集合非空时才执行一次写入")
  const guard = statement.expression
  check(ts.isBinaryExpression(guard) && guard.operatorToken.kind === ts.SyntaxKind.GreaterThanToken &&
    literal(guard.right) === 0, guard, "子项写入条件必须是集合长度大于零")
  member(reader, guard.left, children.name, "length")
  const steps = new Statements(statement.thenStatement)
  const step = steps.next()
  check(ts.isExpressionStatement(step), step, "请直接执行子项集合写入")
  steps.end()
  const row = insert(reader, step.expression, 1)
  reader.parameter(row.input, children.name)
  const values = []
  let foreignKey
  for (const [field, { node, value }] of row.fields) {
    check(ts.isPropertyAccessExpression(value) && !value.questionDotToken, value, "赋值必须直接读取原项")
    if (ts.isIdentifier(value.expression)) {
      check(!foreignKey, value, "当前只支持一处父项关联")
      member(reader, value, row.params[0]!, children.keyField)
      foreignKey = { model: row.model, field, span: location(node) }
    } else {
      member(reader, value.expression, row.params[0]!, children.childField)
      values.push({ field, input: value.name.text, inputSpan: location(value), span: location(node) })
    }
  }
  check(foreignKey, step, "缺少所属父项的外键赋值")
  const child = { model: row.model, items: children.items, span: children.span, values, execute: row.execute }
  return { child, foreignKey, childGuard: location(guard) }
}

export function create(reader: Reader, input: ts.Identifier, body: ts.Block, response: ts.Node, recovery: ts.Node | undefined) {
  check(recovery && literal(recovery) === "receipt", recovery ?? body, "批量创建须声明 receipt")
  const output = reader.bindings.local(response)
  const steps = new Statements(body)
  const parents = parentInsert(reader, steps.next(), input)
  const children = flatten(reader, steps.next(), parents)
  const { child, foreignKey, childGuard } = childInsert(reader, steps.next(), children)
  const result = returned(steps.next())
  steps.end()
  const fields = object(result)
  check(fields.size === 1, result, "创建结果只交付父项生成键数组")
  const [name, { value }] = [...fields][0]!
  const map = method(value, "map", 1)
  reader.parameter(map.receiver, parents.name)
  const projection = pair(map.args[0]!, false)
  reader.parameter(projection.body, projection.key)
  return {
    execute: parents.parent.execute,
    action: {
      kind: "create", parent: parents.parent, path: parents.path, child, foreignKey,
      result: { response: output, name, returnSpan: location(value) },
      recovery: "receipt", recoverySpan: location(recovery),
      sites: { flatten: children.flatten, parentKey: children.parentKey, childGuard },
    },
  }
}
