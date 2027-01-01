import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, location, paths } from "./api/source.js"
import { original } from "./pages.js"

type Edge = { call: ts.CallExpression, from?: Edge }

// 定义函数和传递引用都不会运行函数体。只追实际调用、直接返回的 render 及其可定位的绑定。
async function body(project: Project, node: ts.Node) {
  const seen = new Set<ts.Node>()
  while (!seen.has(node) && paths.has(node.getSourceFile())) {
    seen.add(node)
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
      ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node.asteriskToken ? undefined : node.body
    if (ts.isPropertyAssignment(node)) node = node.initializer
    else if (ts.isShorthandPropertyAssignment(node)) node = node.name
    else if (ts.isParenthesizedExpression(node)) node = node.expression
    else if (ts.isVariableDeclaration(node) && node.initializer &&
      ts.isVariableDeclarationList(node.parent) && node.parent.flags & ts.NodeFlags.Const) node = node.initializer
    else {
      const name = ts.isPropertyAccessExpression(node) ? node.name : node
      if (!ts.isIdentifier(name)) break
      const declaration = await original(project, name)
      if (!declaration) break
      node = declaration
    }
  }
}

export async function checkEvaluation(project: Project, navigations: Set<ts.Node>, roots: ts.Node[]) {
  const visited = new Set<ts.Node>()
  const pending: Edge[] = []
  function visit(node: ts.Node, from?: Edge) {
    if (ts.isFunctionLike(node) || ts.isTypeNode(node)) return
    if (navigations.has(node)) {
      const related = []
      for (let step = from; step; step = step.from) {
        related.push(new ApiError(location(step.call), "求值时在此调用").diagnostic)
      }
      throw new ApiError(location(node), "页面或组件求值时不能导航",
        "请将导航放入事件或生命周期回调，传递处理器时不要立即调用。", related.reverse())
    }
    if (ts.isCallExpression(node)) pending.push({ call: node, ...(from && { from }) })
    for (const child of node.childrenIter()) visit(child, from)
  }
  async function enter(node: ts.Node, from?: Edge) {
    const block = await body(project, node)
    if (!block || visited.has(block)) return
    visited.add(block)
    visit(block, from)
  }
  for (const root of roots) await enter(root)
  for (const edge of pending) await enter(edge.call.expression, edge)
}
