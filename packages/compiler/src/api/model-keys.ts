import * as ts from "typescript/ast"
import { check, location } from "./source.js"
import { arrow, object, type Reader } from "./syntax.js"

async function isNull(reader: Reader, where: ts.Node, columns: Map<string, string>) {
  const { params, body } = arrow(where, 1)
  check(ts.isBinaryExpression(body) && body.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    body.right.kind === ts.SyntaxKind.NullKeyword && ts.isPropertyAccessExpression(body.left),
    body, "条件唯一只支持本行可空字段与 null 的严格相等比较")
  reader.member(body.left, params[0]!)
  const fieldId = columns.get(await reader.bindings.rowField(body.left))
  check(fieldId, body.left, "条件唯一须引用本模型的持久字段")
  return { kind: "isNull", fieldId, span: location(body), fieldSpan: location(body.left) }
}

export async function keyGroups(reader: Reader, callback: ts.Node, columns: Map<string, string>) {
  const { params, body } = arrow(callback, 1)
  const parameter = reader.bindings.symbol(params[0]!)
  const options = object(body, ["unique", "indexes"])

  function members(node: ts.Node) {
    check(ts.isArrayLiteralExpression(node) && node.elements.length, node, "每个组合必须是非空字段数组")
    return node.elements.map(member => {
      check(ts.isPropertyAccessExpression(member) && !member.questionDotToken &&
        ts.isIdentifier(member.expression) && reader.bindings.symbol(member.expression) === parameter,
        member, "组合成员必须直接读取本模型回调参数的字段")
      const fieldId = columns.get(reader.bindings.symbol(member.name))
      check(fieldId, member, "组合成员没有绑定到本模型的持久字段")
      return { fieldId, span: location(member) }
    })
  }

  async function groups(kind: "unique" | "indexes") {
    const list = options.get(kind)?.value
    if (!list) return []
    check(ts.isArrayLiteralExpression(list), list, "请直接用数组列出字段组合")
    const result = []
    for (const group of list.elements) {
      const span = location(group)
      if (kind === "unique" && ts.isObjectLiteralExpression(group)) {
        const rule = object(group, ["fields", "where"])
        const keys = rule.get("fields")
        const where = rule.get("where")
        check(keys && where, group, "条件唯一须声明 fields 和 where，无条件时直接使用数组")
        const fields = members(keys.value)
        const predicate = await isNull(reader, where.value, columns)
        result.push({ fields, predicate, span })
      } else {
        result.push({ fields: members(group), span })
      }
    }
    return result
  }
  return { unique: await groups("unique"), indexes: await groups("indexes") }
}
