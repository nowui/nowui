import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { ApiError, location, paths } from "./api/source.js"
import type { RequestSite, SourceSpan } from "./facts.js"
import { original } from "./pages.js"
import { ungroup } from "./symbols.js"

type Origin = RequestSite["origins"][number]
type Step = { call: ts.CallExpression, row?: ts.Node }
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

function trace(edge?: Edge) {
  const via = []
  for (; edge; edge = edge.from) via.push(location(edge.call))
  return via.reverse()
}

function steps(block: ts.Node, iterations: Set<ts.Node>) {
  const calls: Step[] = []
  function visit(node: ts.Node, row?: ts.Node) {
    if (ts.isFunctionLike(node) || ts.isTypeNode(node)) return
    if (ts.isCallExpression(node)) calls.push({ call: node, ...(row && { row }) })
    const iteration = ts.isForOfStatement(node) || ts.isForInStatement(node) ||
      ((ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) && iterations.has(node))
    for (const child of node.childrenIter()) {
      const repeated = iteration && (node.statement === child || (ts.isForStatement(node) && node.incrementor === child))
      visit(child, repeated ? node : row)
    }
  }
  visit(block)
  return calls
}

export async function checkEvaluation(project: Project, navigations: Set<ts.Node>, iterations: Set<ts.Node>,
  requests: Map<ts.CallExpression, SourceSpan>, roots: Record<Origin["kind"], Iterable<ts.Node>>) {
  const sites = new Map([...requests].map(([call, span]) => [call, { span, origins: [] as Origin[] }]))
  const bodies = new Map<ts.Node, ts.Node | undefined>()
  const graph = new Map<ts.Node, Step[]>()
  const eager = new Set<ts.Node>()
  const repeated = new Set<ts.Node>()

  async function walk(kind: Origin["kind"], root: ts.Node) {
    const evaluating = kind !== "event" && kind !== "lifecycle"
    const visited = evaluating ? eager : new Set<ts.Node>()
    const pending: { node: ts.Node, from?: Edge, row?: ts.Node }[] = [{ node: root }]
    for (const { node, from, row } of pending) {
      if (!bodies.has(node)) bodies.set(node, await body(project, node))
      const block = bodies.get(node)
      const seen = row ? repeated : visited
      if (!block || seen.has(block)) continue
      seen.add(block)
      let calls = graph.get(block)
      if (!calls) {
        calls = steps(block, iterations)
        graph.set(block, calls)
      }
      for (const step of calls) {
        const call = step.call
        const loop = row ?? step.row
        const site = sites.get(call)
        if ((site && (evaluating || loop)) || (evaluating && navigations.has(call))) {
          const perRow = site && (loop || kind === "row")
          const reason = !site ? "页面或组件求值时不能导航" :
            perRow ? "不能按行分别发起请求" : "页面或组件求值时不能发起请求"
          const hint = perRow ? "在共同加载动作中批量取得数据，再按行使用结果。" :
            "请将操作放入事件或生命周期回调，不要在求值时立即调用。"
          const via = trace(from)
          if (site) via.unshift(location(loop ?? root))
          throw new ApiError(location(call), reason, hint, via.map(span =>
            new ApiError(span, "经此处触发调用").diagnostic))
        }
        if (site) {
          site.origins.push({ kind, span: location(root), via: trace(from) })
          continue
        }
        const edge = { call, ...(from && { from }) }
        const method = ungroup(call.expression)
        if (iterations.has(method) && call.arguments[0]) {
          pending.push({ node: call.arguments[0], from: edge, row: method })
        } else {
          pending.push({ node: call.expression, from: edge, ...(loop && { row: loop }) })
        }
      }
    }
  }
  for (const kind of ["row", "setup", "render", "lifecycle", "event"] as const) {
    if (!sites.size && (kind === "event" || kind === "lifecycle")) continue
    for (const root of roots[kind]) await walk(kind, root)
  }
  return [...sites.values()]
}
