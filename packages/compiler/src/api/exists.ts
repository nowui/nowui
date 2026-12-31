import * as ts from "typescript/ast"
import { field, typedFunction } from "./group-syntax.js"
import { check, location } from "./source.js"
import { literal, type method, type Reader } from "./syntax.js"

function conditions(reader: Reader, predicate: ReturnType<typeof typedFunction>) {
  const pending = [predicate.expression]
  const terms = []
  while (pending.length) {
    const expression = pending.pop()!
    if (ts.isBinaryExpression(expression)) {
      const operator = expression.operatorToken.kind
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken) {
        pending.push(expression.right, expression.left)
        continue
      }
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

// 每次调用独立保留一组条件。组内所有字段都来自同一个形参。
export function existence(reader: Reader, exists: ReturnType<typeof method>) {
  const foreignKey = reader.direct(exists.args[0]!)
  const callback = exists.args[1]!
  reader.bindings.local(callback)
  const fn = reader.bindings.declaration(callback)?.parent
  check(fn && ts.isFunctionDeclaration(fn), callback, "关联存在条件必须引用具名纯函数")
  const predicate = typedFunction(reader, fn)
  reader.bindings.usedFunctions.add(fn)
  check(predicate.model === foreignKey.model, fn, "关联条件的形参必须是外键所属的子模型")
  return { predicate, group: { foreignKey, conditions: conditions(reader, predicate), span: exists.span } }
}
