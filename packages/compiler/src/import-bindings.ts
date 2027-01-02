import * as ts from "typescript/ast"
import { SymbolFlags, type Project, type Symbol as Binding } from "typescript/async"
import type { SourceSpan } from "./facts.js"

type Use = { span: SourceSpan; fieldSpan?: SourceSpan }
interface Group {
  declaration: ts.ClassDeclaration
  uses: Use[]
  site?: { node: ts.ImportSpecifier | ts.ExportSpecifier; span: SourceSpan; specifier?: ts.StringLiteral }
  viaSpan?: SourceSpan
  incoming: Group[]
  checked?: boolean
}

function at(file: string, node: ts.Node): SourceSpan {
  return { file, start: node.getStart(), end: node.end }
}

// 只收已有唯一工作区终点的引用。按本地符号分组，同一类从两个入口导入也不能合并。
export function classImports({ checker, program }: Project, modules: ReadonlyMap<ts.Expression, string>) {
  const groups = new Map<Binding, Group>()
  const receivers = new Map<ts.Node, { owner: ts.ClassDeclaration; use: Use }>()

  function use(node: ts.Node, symbol: Binding, span: SourceSpan, declaration: ts.Node) {
    const parent = node.parent
    if (ts.isClassDeclaration(declaration) && symbol.flags & SymbolFlags.Alias && symbol.declarations.length === 1) {
      // ns.Member 也可能返回转出符号，它不是该文件的具名导入。
      const handle = symbol.declarations[0]!
      if (handle.path !== node.getSourceFile().path ||
        handle.kind !== ts.SyntaxKind.ImportSpecifier && handle.kind !== ts.SyntaxKind.ExportSpecifier) return
      let group = groups.get(symbol)
      if (!group) {
        group = { declaration, uses: [], incoming: [] }
        groups.set(symbol, group)
      }
      if ((ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.name === node) {
        const from = ts.isImportSpecifier(parent) ? parent.parent.parent.parent : parent.parent.parent
        if (!ts.isImportDeclaration(from) && !ts.isExportDeclaration(from)) return
        const specifier = from.moduleSpecifier
        if (specifier && !ts.isStringLiteral(specifier)) return
        group.site = { node: parent, span, ...(specifier && { specifier }) }
      } else if (handle.kind === ts.SyntaxKind.ImportSpecifier && ts.isIdentifier(node)) {
        const item = { span }
        group.uses.push(item)
        if (ts.isPropertyAccessExpression(parent) && parent.expression === node && !parent.questionDotToken &&
          parent.name.text === "fields") receivers.set(parent, { owner: declaration, use: item })
      }
      return
    }
    // 末端字段有自己的引用。仅当其声明确实属于这一次读取的类时，才把位置附给接收者。
    if (!ts.isPropertyAccessExpression(parent) || parent.name !== node || parent.questionDotToken ||
      !ts.isPropertyAssignment(declaration)) return
    const receiver = receivers.get(parent.expression)
    if (!receiver) return
    const members = declaration.parent
    const factory = members.parent
    if (ts.isObjectLiteralExpression(members) && ts.isCallExpression(factory) && factory.arguments[0] === members &&
      ts.isExpressionWithTypeArguments(factory.parent) && factory.parent.parent.parent === receiver.owner) {
      receiver.use.fieldSpan = span
    }
  }

  async function finish(batchSize: number) {
    const checked: Group[] = []
    const missing = new Map<ts.Expression, Promise<string | undefined>>()
    async function link(symbol: Binding, group: Group) {
      if (!group.site) return
      const { node, specifier } = group.site
      let file: string | undefined = node.getSourceFile().fileName
      if (specifier) {
        file = modules.get(specifier)
        if (!file) {
          // 仅类型分析或源文件缺失时，声明检查可能没有走到这个模块。
          if (!missing.has(specifier)) missing.set(specifier,
            program.getResolvedModuleFromModuleSpecifier(specifier).then(result => result?.resolvedFileName))
          file = await missing.get(specifier)
        }
      }
      if (!file) return
      const next = await checker.getImmediateAliasedSymbol(symbol)
      if (!next) return
      const via = groups.get(next)
      if (via?.site && via.declaration === group.declaration && via.site.node.getSourceFile().fileName === file) {
        group.viaSpan = via.site.span
        via.incoming.push(group)
      } else if (!(next.flags & SymbolFlags.Alias) && group.declaration.getSourceFile().fileName === file &&
        next.declarations.length === 1 && await next.declarations[0]!.resolve() === group.declaration) {
        checked.push(group)
      }
    }
    const pending = []
    for (const [symbol, group] of groups) {
      pending.push(link(symbol, group))
      if (pending.length === batchSize) {
        await Promise.all(pending)
        pending.length = 0
      }
    }
    await Promise.all(pending)
    // 逆着具名链从终点核回。缺跳、星号转出和环都不能冒充直接导入。
    for (const group of checked) {
      group.checked = true
      for (const incoming of group.incoming) checked.push(incoming)
    }
    const result = []
    for (const { checked, site, uses, viaSpan } of groups.values()) {
      if (!checked || !site) continue
      const { node, span, specifier } = site
      result.push({ span, reexport: ts.isExportSpecifier(node),
        ...(node.propertyName && { originalSpan: at(span.file, node.propertyName) }),
        ...(specifier && { moduleSpan: at(span.file, specifier) }),
        ...(viaSpan && { viaSpan }), uses })
    }
    return result
  }

  return { use, finish }
}
