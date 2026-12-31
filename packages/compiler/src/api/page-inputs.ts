import * as ts from "typescript/ast"
import { constant, returned } from "./group-syntax.js"
import { check, fail, location } from "./source.js"
import type { Reader } from "./syntax.js"

interface Alias {
  name: ts.Identifier
  source: ts.Expression
  input: string
}

// 分页只允许在返回链之前直接绑定输入属性。别名只用于 wherePresent 的第一实参。
export class PageInputs {
  readonly #aliases = new Map<string, Alias>()
  readonly result: ts.Expression

  constructor(readonly reader: Reader, readonly parameter: ts.Identifier, body: ts.Block) {
    const last = body.statements.at(-1)
    check(last, body, "查询必须直接返回一条分页链的结果")
    for (const statement of body.statements) {
      if (statement === last) break
      check(ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const),
        statement, "分页链之前仅支持用 const 直接绑定本次输入属性")
      const { name, value } = constant(statement)
      const input = this.#direct(value)
      this.#aliases.set(reader.bindings.symbol(name), { name, source: value, input })
    }
    this.result = returned(last)
  }

  #direct(node: ts.Expression) {
    let expression = node
    while (ts.isParenthesizedExpression(expression)) expression = expression.expression
    if (ts.isBinaryExpression(expression) && (expression.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
      const left = expression.left
      const original = ts.isIdentifier(left) ? this.#aliases.get(this.reader.bindings.symbol(left))?.source : left
      const field = original && ts.isPropertyAccessExpression(original) && ts.isIdentifier(original.expression)
        && this.reader.bindings.symbol(original.expression) === this.reader.bindings.symbol(this.parameter)
        ? `${this.parameter.text}.${original.name.text}` : "原输入字段"
      fail(expression, "wherePresent 只跳过缺项，不能用逻辑运算或默认值替换原输入",
        `请直接传入 ${field}，保留 false、空串和合同允许的 null。`)
    }
    return this.reader.member(node, this.parameter)
  }

  present(node: ts.Expression) {
    const inputSpan = location(node)
    if (!ts.isIdentifier(node)) return { input: this.#direct(node), inputSpan }
    const key = this.reader.bindings.symbol(node)
    const alias = this.#aliases.get(key)
    check(alias, node, "wherePresent 需要本次输入的直接属性或尚未使用的局部 const 别名")
    this.#aliases.delete(key)
    return {
      input: alias.input, inputSpan,
      inputAlias: { span: location(alias.name), sourceSpan: location(alias.source) },
    }
  }

  checkUsed() {
    for (const alias of this.#aliases.values()) {
      fail(alias.name, "局部输入别名没有用于 wherePresent", "移除多余的声明，或在返回链上直接使用该别名。")
    }
  }
}
