import * as ts from "typescript/ast"
import type { Bindings } from "./bindings.js"
import { ApiError, check, fail, location } from "./source.js"

const mutations = new Set(["update", "insert", "delete"])
const steps = new Set(["from", "where", "wherePresent", "whereExists", "orderBy", "groupBy", "limit"])

// 只跟踪从 SDK 的 db.select 出发的描述。诊断丢弃的分支，不把它并入实际返回链。
function querySource(bindings: Bindings, locals: ReadonlySet<string>, value: ts.Expression) {
  while (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression)) {
    const method = value.expression
    if (method.name.text === "select") return bindings.sdkExport(method.expression) === "db"
    if (!steps.has(method.name.text)) return false
    value = method.expression
  }
  return locals.size > 0 && ts.isIdentifier(value) && locals.has(bindings.symbol(value))
}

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
  const queries = new Set<string>()
  const unused = new Map<string, ts.Expression>()
  let dropped: ts.Expression | undefined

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
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
      ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) &&
      querySource(bindings, queries, node.initializer)) {
      const key = bindings.symbol(node.name)
      queries.add(key)
      unused.set(key, node.initializer)
    }
    if (unused.size && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      unused.delete(bindings.symbol(node.expression))
    }
    if (!dropped && ts.isExpressionStatement(node)) {
      let value = node.expression
      while (ts.isVoidExpression(value) || ts.isParenthesizedExpression(value)) value = value.expression
      if (ts.isCallExpression(value) && querySource(bindings, queries, value)) dropped = value
    }
    for (const child of node.childrenIter()) visit(child)
  }

  visit(body)
  const lost = dropped ?? unused.values().next().value
  if (lost) fail(lost, "此查询步骤返回了新描述，丢弃结果会丢失该步骤",
    "请从 db.select 连续写到查询终点，保留每个条件和排序的返回值。")
}
