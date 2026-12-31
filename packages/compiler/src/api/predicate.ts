import * as ts from "typescript/ast"
import { field, typedFunction } from "./group-syntax.js"
import { check, location } from "./source.js"
import { literal, type method, type Reader } from "./syntax.js"

export function* conjuncts(body: ts.Expression) {
  const pending = [body]
  while (pending.length) {
    const expression = pending.pop()!
    if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      pending.push(expression.right, expression.left)
    } else {
      yield expression
    }
  }
}

function conditions(reader: Reader, predicate: ReturnType<typeof typedFunction>) {
  const terms = []
  for (const expression of conjuncts(predicate.expression)) {
    if (ts.isBinaryExpression(expression)) {
      const operator = expression.operatorToken.kind
      check(operator === ts.SyntaxKind.EqualsEqualsEqualsToken || operator === ts.SyntaxKind.GreaterThanToken,
        expression.operatorToken, "条件只支持严格相等、大于和同一行的逻辑与")
      const comparison = operator === ts.SyntaxKind.GreaterThanToken ? "greaterThan" : "equal"
      const value = literal(expression.right)
      check(typeof value === "number" || typeof value === "boolean", expression.right, "条件只支持整数或布尔常量")
      terms.push({
        field: field(reader, expression.left, predicate.parameter, predicate.model),
        comparison, value, span: location(expression),
      })
    } else {
      terms.push({
        field: field(reader, expression, predicate.parameter, predicate.model),
        comparison: "equal", value: true, span: location(expression),
      })
    }
  }
  return terms
}

export function readPredicate(reader: Reader, callback: ts.Node, model: string) {
  reader.bindings.local(callback)
  const fn = reader.bindings.declaration(callback)?.parent
  check(fn && ts.isFunctionDeclaration(fn), callback, "筛选条件必须引用具名纯函数")
  const predicate = typedFunction(reader, fn)
  reader.bindings.usedFunctions.add(fn)
  check(predicate.model === model, fn, "条件函数的形参必须是被筛选的模型")
  return { predicate, conditions: conditions(reader, predicate) }
}

// 每次调用独立保留一组条件。组内所有字段都来自同一个形参。
export function existence(reader: Reader, exists: ReturnType<typeof method>) {
  const foreignKey = reader.direct(exists.args[0]!)
  const { predicate, conditions } = readPredicate(reader, exists.args[1]!, foreignKey.model)
  return { predicate, group: { foreignKey, conditions, span: exists.span } }
}
