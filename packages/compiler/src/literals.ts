import * as ts from "typescript/ast"
import { check } from "./api/source.js"

export function booleanLiteral(node: ts.Node) {
  check(node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword,
    node, "开关初值和禁用状态只支持布尔字面量")
  return node.kind === ts.SyntaxKind.TrueKeyword
}

// 这些外壳在运行时不改变原值的身份，原节点仍用于定位。
export function wrapped(node: ts.Node) {
  return ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isAssertionExpression(node)
}

export function unwrap(node: ts.Expression) {
  while (wrapped(node)) node = node.expression
  return node
}

// 从后往前只取生效的具名属性。遇未知展开或动态键时，较早的属性可能已被覆盖。
export function properties(expr: ts.Expression, resolve: typeof unwrap, names: ReadonlySet<string>) {
  const result = new Map<string, { name: ts.Node, value: ts.Expression }>()
  const seen = new Set<ts.ObjectLiteralExpression>()
  const stack: (ts.Expression | ts.ObjectLiteralElementLike)[] = [expr]
  while (stack.length && result.size < names.size) {
    const p = stack.pop()!
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
      if (!(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) break
      if (names.has(p.name.text) && !result.has(p.name.text))
        result.set(p.name.text, { name: p.name, value: ts.isPropertyAssignment(p) ? p.initializer : p.name })
    } else {
      if (!ts.isSpreadAssignment(p) && !ts.isExpression(p)) break
      const source = resolve(ts.isSpreadAssignment(p) ? p.expression : p)
      if (!ts.isObjectLiteralExpression(source)) break
      if (seen.has(source)) continue
      seen.add(source)
      for (const prop of source.properties) stack.push(prop)
    }
  }
  return result
}
