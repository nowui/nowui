import * as ts from "typescript/ast"
import type { Bindings } from "./bindings.js"
import { ApiError, check, location } from "./source.js"

const mutations = new Set(["update", "insert", "delete"])

function write(bindings: Bindings, node: ts.Node) {
  if (ts.isPropertyAccessExpression(node) && bindings.sdkExport(node.expression) === "db") {
    return node.name.text
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) &&
    bindings.sdkExport(node.expression) === "db") return node.argumentExpression.text
}

// 先沿实际调用和具名回调找写入点。只有后续的完整语法和语义核对才能放行查询。
export function checkReadOnly(bindings: Bindings, body: ts.Block) {
  const visited = new Set<ts.FunctionDeclaration>()
  const path: ts.Node[] = []

  function follow(node: ts.Node) {
    if (!ts.isIdentifier(node)) return
    const fn = bindings.declaration(node)?.parent
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body || visited.has(fn)) return
    check(path.length < 32, node, "查询调用链超过 32 层，无法核实全部效果")
    visited.add(fn)
    path.push(node)
    visit(fn.body)
    path.pop()
  }

  function visit(node: ts.Node) {
    const name = write(bindings, node)
    if (name && mutations.has(name)) {
      throw new ApiError(location(node), `查询不能直接或间接使用 db.${name}`,
        "移除写入或移至单独授权的命令。", path.map(site => ({
          code: "NUI1001", severity: "message", span: location(site),
          message: `查询经过 ${site.getText()}`, suggestion: "核对调用方及被调函数的实际用途。",
        })))
    }
    if (ts.isCallExpression(node)) {
      follow(node.expression)
      for (const argument of node.arguments) follow(argument)
    }
    for (const child of node.childrenIter()) visit(child)
  }

  visit(body)
}
