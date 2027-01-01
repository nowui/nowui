import * as ts from "typescript/ast"
import { field, typedFunction } from "./group-syntax.js"
import { check, location } from "./source.js"
import { arrow, literal, type method, type Reader } from "./syntax.js"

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

export function writeConditions(reader: Reader, callback: ts.Node, model?: string) {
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
