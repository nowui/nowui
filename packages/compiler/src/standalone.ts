import * as ts from "typescript/ast"
import { SymbolFlags, type API, type Project, type Symbol as Binding } from "typescript/async"
import { ApiError, paths } from "./api/source.js"
import type { ConsumerInstallation } from "./consumer.js"
import type { Diagnostic } from "./diagnostics.js"
import { checkEvaluation } from "./evaluation.js"
import type { SourceSpan } from "./facts.js"
import { collectIterations } from "./iterations.js"
import { importsValues } from "./pages.js"

// 非 verbatim 工程可能省略只用于类型的普通导入。只取确实读取值的绑定和保留的重导出。
async function valueEdges(project: Project, names: ReadonlyMap<ts.Node, Binding>, edges: Set<ts.Node>) {
  const reads = new Set<Binding>()
  for (const [node, symbol] of names) {
    if (!(symbol.flags & SymbolFlags.Alias)) continue
    const specifier = node.parent
    if (ts.isExportSpecifier(specifier)) {
      if (ts.isTypeOnlyExportDeclaration(specifier) ||
        !(await project.checker.getSymbolFlags(symbol, true) & SymbolFlags.Value)) continue
      edges.add(specifier)
      const statement = specifier.parent.parent
      if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) edges.add(statement)
      else {
        const local = await project.checker.getExportSpecifierLocalTargetSymbol(specifier)
        if (local) reads.add(local)
      }
    } else if (!ts.isValidTypeOnlyAliasUseSite(node)) reads.add(symbol)
  }
  for (const symbol of reads) {
    const item = ts.findAncestor(await symbol.declarations[0]?.resolve(), ts.isImportDeclaration)
    if (item) edges.add(item)
  }
}

// 依赖只取值导入链上的模块顶层。导出的函数也只从入口选取，局部定义不触发函数体。
async function consumerRoots(project: Project, main: ts.SourceFile, files: ReadonlyMap<string, ts.SourceFile>,
  edges: ReadonlySet<ts.Node> | undefined) {
  const loaded = new Set([main])
  for (const source of loaded) {
    if (loaded.size === files.size) break
    for (const item of source.statements) {
      if (!(ts.isImportDeclaration(item) || ts.isExportDeclaration(item)) || !importsValues(item)) continue
      const path = item.moduleSpecifier
      if (!path || !ts.isStringLiteral(path)) continue
      const named = ts.isImportDeclaration(item) ? item.importClause : item.exportClause && ts.isNamedExports(item.exportClause)
      if (named && edges && !edges.has(item)) continue
      const resolved = await project.program.getResolvedModuleFromModuleSpecifier(path)
      const file = resolved && files.get(resolved.resolvedFileName)
      if (file) loaded.add(file)
    }
  }
  const roots: ts.Node[] = [...loaded]
  for (const item of main.statements) {
    if (ts.isExportAssignment(item)) roots.push(item.expression)
    else if (ts.isExportDeclaration(item) && !item.isTypeOnly && item.exportClause && ts.isNamedExports(item.exportClause)) {
      for (const specifier of item.exportClause.elements) {
        if (!specifier.isTypeOnly && (!edges || edges.has(specifier))) roots.push(specifier.name)
      }
    } else if ((ts.isVariableStatement(item) || ts.isFunctionDeclaration(item)) &&
      item.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isFunctionDeclaration(item)) roots.push(item)
      else for (const declaration of item.declarationList.declarations) roots.push(declaration)
    }
  }
  return roots
}

// 复用引用收集时的本次绑定，独立入口只诊断逐行请求，不生成页面事件或生命周期。
export function standaloneConsumer(api: API, project: Project, entry: string, diagnostics: Diagnostic[]) {
  const requests = new Map<ts.CallExpression, SourceSpan>()
  const installation: ConsumerInstallation = { api, requests }
  const iterations = new Set<ts.Node>()
  const callbacks = new Map<ts.Node, ts.ParameterDeclaration>()
  const files = new Map<string, ts.SourceFile>()
  const edges = project.program.getCompilerOptions().verbatimModuleSyntax ? undefined : new Set<ts.Node>()

  return {
    installation,
    async collect(source: ts.SourceFile, file: string, names: ReadonlyMap<ts.Node, Binding>) {
      if (source.isDeclarationFile) return
      paths.set(source, file)
      files.set(source.fileName, source)
      if (edges) await valueEdges(project, names, edges)
      await collectIterations(project, names, iterations, callbacks)
    },
    async check() {
      const main = files.get(entry)
      if (!main || !requests.size) return true
      const consumer = await consumerRoots(project, main, files, edges)
      try {
        await checkEvaluation(project, new Set(), iterations, callbacks, requests, { consumer })
        return true
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        diagnostics.push(error.diagnostic)
        return false
      }
    },
  }
}
