import * as ts from "typescript/ast"
import { check, location } from "./source.js"
import { arrow, literal, method, type Reader } from "./syntax.js"

// 依次核对声明和引用。插入或丢弃语句时，在首次不匹配处报错。
export class Statements {
  #index = 0
  constructor(readonly block: ts.Block) {}

  next() {
    const statement = this.block.statements[this.#index++]
    check(statement, this.block, "缺少后续步骤或返回值")
    return statement
  }

  end() {
    const extra = this.block.statements[this.#index]
    check(!extra, extra ?? this.block, "结果已返回，不能再执行其他步骤")
  }
}

export function constant(statement: ts.Statement) {
  check(ts.isVariableStatement(statement) && !statement.modifiers?.length, statement, "请用 const 接收这一阶段的结果")
  const list = statement.declarationList
  const declaration = list.declarations[0]
  check(list.declarations.length === 1 && declaration && (list.flags & ts.NodeFlags.Const) &&
    ts.isIdentifier(declaration.name) && !declaration.type && declaration.initializer,
    statement, "每次只绑定一个具名结果")
  return { name: declaration.name, value: declaration.initializer }
}

export function returned(statement: ts.Statement) {
  check(ts.isReturnStatement(statement) && statement.expression, statement, "需要显式返回结果")
  return statement.expression
}

export function member(reader: Reader, node: ts.Node, owner: ts.Identifier, field: string) {
  check(reader.member(node, owner) === field, node, `此处须读取 ${owner.text}.${field}`)
}

export function typedFunction(reader: Reader, node: ts.Statement) {
  check(ts.isFunctionDeclaration(node) && node.name && node.body && ts.isBlock(node.body) &&
    node.parameters.length === 1 && !node.typeParameters &&
    !node.asteriskToken && !node.modifiers?.length && !node.type, node, "条件函数只能返回一个同步布尔表达式")
  const parameter = node.parameters[0]!
  check(ts.isIdentifier(parameter.name) && parameter.type && ts.isTypeReferenceNode(parameter.type) &&
    !parameter.initializer && !parameter.dotDotDotToken && !parameter.questionToken && !parameter.type.typeArguments,
    parameter, "条件函数需要一个带模型类型的参数")
  const steps = new Statements(node.body)
  const result = steps.next()
  check(ts.isReturnStatement(result) && result.expression, result, "条件函数只能返回布尔表达式，不能包含额外操作")
  steps.end()
  return {
    name: node.name, parameter: parameter.name, model: reader.bindings.local(parameter.type.typeName),
    expression: result.expression,
  }
}

export function field(reader: Reader, node: ts.Node, owner: ts.Identifier, model: string) {
  return { model, field: reader.member(node, owner), span: location(node) }
}

export function key(reader: Reader, node: ts.Node, model: string) {
  const { body, params } = arrow(node, 1)
  return field(reader, body, params[0]!, model)
}

export function ordered(reader: Reader, source: ts.Expression) {
  const orderBy: { expression: ts.Node, direction: string, span: ReturnType<typeof location> }[] = []
  while (ts.isCallExpression(source) && ts.isPropertyAccessExpression(source.expression)
    && source.expression.name.text === "orderBy") {
    const step = method(source, "orderBy", 2)
    const direction = literal(step.args[1]!)
    check(direction === "asc" || direction === "desc", step.args[1]!, "排序方向必须是 asc 或 desc")
    orderBy.push({ expression: step.args[0]!, direction, span: step.span })
    source = step.receiver
  }
  const terms = orderBy.reverse()
  return {
    source, terms,
    bind: (model: string) => terms.map(({ expression, direction, span }) =>
      ({ field: key(reader, expression, model), direction, span })),
  }
}

export function select(reader: Reader, node: ts.Node) {
  const from = method(node, "from", 1)
  const args = reader.sdkCall(from.receiver, "db.select", 1)
  return { model: reader.bindings.local(from.args[0]!), row: reader.bindings.local(args[0]!) }
}
