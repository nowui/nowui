import * as ts from "typescript/ast"
import { SymbolFlags, type Project } from "typescript/async"
import { ApiError, fail, location } from "./api/source.js"

export type Edge = { target: string, at: ts.StringLiteral }

// 只沿模块初始化时取值的边检查，不把 setup 或事件回调内的页面互相导航算成初始化环。
export async function initialReads(project: Project, files: ts.SourceFile[]) {
  const reads = new Set<ts.Node>()
  const uses: ts.Identifier[] = []
  const visited = new Set<ts.Node>()
  function visit(node: ts.Node, eager: boolean) {
    if (ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node) ||
      ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      fail(node, "请通过静态导入引用公开模块")
    }
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause) reads.add(node)
      return
    }
    if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause
      if (node.isTypeOnly) return
      if (!clause || !ts.isNamedExports(clause)) reads.add(node)
      else for (const item of clause.elements) {
        if (item.isTypeOnly) continue
        if (node.moduleSpecifier) reads.add(node)
        else if (ts.isIdentifier(item.name)) uses.push(item.name)
      }
      return
    }
    if (ts.isFunctionLike(node) || ts.isTypeNode(node)) eager = false
    if (eager && ts.isIdentifier(node)) uses.push(node)
    if (eager && ts.isCallExpression(node)) {
      let callee = node.expression
      while (ts.isParenthesizedExpression(callee)) callee = callee.expression
      if (ts.isFunctionExpression(callee) || ts.isArrowFunction(callee)) invoke(callee)
    }
    for (const child of node.childrenIter()) visit(child, eager)
  }
  function invoke(fn: ts.Node) {
    if (visited.has(fn)) return
    visited.add(fn)
    for (const child of fn.childrenIter()) visit(child, true)
  }
  for (const file of files) visit(file, true)
  const { checker } = project
  // 顶层直接调用的具名函数也参与初始化，按实际声明追到其他文件。
  for (let start = 0; start < uses.length;) {
    const batch = uses.slice(start, start + 128)
    start += batch.length
    const symbols = await checker.getSymbolAtLocation(batch)
    for (const [index, node] of batch.entries()) {
      let symbol = symbols[index]
      if (ts.isShorthandPropertyAssignment(node.parent)) symbol = await checker.getShorthandAssignmentValueSymbol(node.parent)
      if (ts.isExportSpecifier(node.parent)) symbol = await checker.getExportSpecifierLocalTargetSymbol(node.parent)
      if (!symbol) continue
      const alias = symbol.flags & SymbolFlags.Alias
      if (alias) {
        let declaration: ts.Node | undefined = await symbol.declarations?.[0]?.resolve()
        while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent
        if (declaration) reads.add(declaration)
      }
      // 命名空间成员也可能直接调用跨文件函数，需要沿成员本身的声明继续追查。
      let callee: ts.Node = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
      while (ts.isParenthesizedExpression(callee.parent)) callee = callee.parent
      if (!ts.isCallExpression(callee.parent) || callee.parent.expression !== callee) continue
      const actual = alias ? await checker.getAliasedSymbol(symbol) : symbol
      const declaration = await actual?.valueDeclaration?.resolve()
      if (!declaration) continue
      if (ts.isFunctionDeclaration(declaration) && declaration.body) invoke(declaration)
      if (ts.isVariableDeclaration(declaration) && declaration.initializer &&
        (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) invoke(declaration.initializer)
    }
  }
  return reads
}

export function checkCycles(graph: Map<string, Edge[]>) {
  const done = new Set<string>()
  const stack = new Map<string, number>()
  const edges: Edge[] = []
  function visit(file: string) {
    if (done.has(file)) return
    stack.set(file, edges.length)
    for (const edge of graph.get(file) ?? []) {
      const index = stack.get(edge.target)
      if (index !== undefined) {
        throw new ApiError(location(edge.at), "模块初始化依赖成环", "移除循环取值，或将访问移到实际使用时。", edges.slice(index).map(e =>
          new ApiError(location(e.at), "初始化依赖经过此处").diagnostic))
      }
      edges.push(edge)
      visit(edge.target)
      edges.pop()
    }
    stack.delete(file)
    done.add(file)
  }
  for (const file of graph.keys()) visit(file)
}
