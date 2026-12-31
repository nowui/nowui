import { relative, sep } from "node:path"
import {
  getNameOfDeclaration,
  isElementAccessExpression,
  isExportSpecifier,
  isIdentifier,
  isImportSpecifier,
  isPrivateIdentifier,
  isShorthandPropertyAssignment,
  isStringLiteral,
  SyntaxKind,
  type Node,
  type SourceFile,
} from "typescript/ast"
import { SymbolFlags, type Project, type Symbol as TypeScriptSymbol } from "typescript/async"
import type { Declaration, Reference, SourceFacts, SourceSpan } from "./facts.js"

const batchSize = 128

function* names(node: Node): Generator<Node> {
  const parent = node.parent
  if (isIdentifier(node) || isPrivateIdentifier(node)) {
    // 导入和重导出中的 “a as b” 只在别名 b 处记录一次。
    if ((isImportSpecifier(parent) || isExportSpecifier(parent)) && parent.propertyName === node) return
    yield node
  } else if (isStringLiteral(node) && isElementAccessExpression(parent) && parent.argumentExpression === node) {
    yield node
  } else {
    for (const child of node.childrenIter()) yield* names(child)
  }
}

export function* batches(file: SourceFile): Generator<Node[]> {
  let nodes: Node[] = []
  for (const node of names(file)) {
    nodes.push(node)
    if (nodes.length === batchSize) {
      yield nodes
      nodes = []
    }
  }
  if (nodes.length) yield nodes
}

function span(file: string, node: Node): SourceSpan {
  return { file, start: node.getStart(), end: node.end }
}

function position({ file, start, end }: SourceSpan): string {
  return `${file}:${start}:${end}`
}

function byLocation(a: Declaration, b: Declaration): number {
  if (a.span.file !== b.span.file) return a.span.file < b.span.file ? -1 : 1
  return a.span.start - b.span.start || a.span.end - b.span.end
}

export async function projectFiles(root: string, { program }: Project) {
  const files = new Map<string, { file: string, source: SourceFile }>()
  for (const name of [...await program.getSourceFileNames()].sort()) {
    if (name.includes("/node_modules/")) continue
    const metadata = await program.getSourceFileMetadata(name)
    // 官方前端也会把通过 workspace 链接导入的真实模块源码标记为 external。
    if (metadata?.isDefaultLibrary || (metadata?.isFromExternalLibrary && name.endsWith(".d.ts"))) continue
    const source = await program.getSourceFile(name)
    if (!source) throw new Error(`无法读取本次编译的源码：${name}`)
    const file = relative(root, source.fileName).split(sep).join("/")
    files.set(source.path, { file, source })
  }
  return files
}

export async function readFacts(root: string, project: Project, revision: string): Promise<SourceFacts> {
  const { checker } = project
  const files = await projectFiles(root, project)
  const declarations = new Map<string, Declaration>()
  const references: Reference[] = []
  // 官方 Symbol 和 NodeHandle 只能在本次程序里复用。并发查询共享同一次解析。
  const cache = new Map<TypeScriptSymbol, Promise<Declaration[]>>()

  function targets(symbol: TypeScriptSymbol): Promise<Declaration[]> {
    let result = cache.get(symbol)
    if (!result) {
      result = resolveSymbol(symbol)
      cache.set(symbol, result)
    }
    return result
  }

  async function resolveSymbol(symbol: TypeScriptSymbol): Promise<Declaration[]> {
    if (symbol.flags & SymbolFlags.Alias) {
      const original = await checker.getAliasedSymbol(symbol)
      // 命名空间本身指向整个文件，保留本地名称。访问成员时再定位原声明。
      if (!original.declarations.some(handle => handle.kind === SyntaxKind.SourceFile)) {
        return targets(original)
      }
    }

    const result: Declaration[] = []
    for (const handle of symbol.declarations) {
      const owner = files.get(handle.path)
      if (!owner) continue
      const declaration = await handle.resolve()
      const name = getNameOfDeclaration(declaration)
      if (!name) continue
      const location = span(owner.file, name)
      const id = position(location)
      const target = { id, name: name.getText(), span: location }
      declarations.set(id, target)
      result.push(target)
    }
    return result.sort(byLocation)
  }

  for (const { file, source } of files.values()) {
    for (const nodes of batches(source)) {
      const symbols = await checker.getSymbolAtLocation(nodes)
      const bindings = await Promise.all(nodes.map(async (node, index) => {
        const symbol = symbols[index]
        let resolved = symbol ? await targets(symbol) : []
        // { value } 同时定义对象属性并读取外层变量。
        if (isShorthandPropertyAssignment(node.parent)) {
          const value = await checker.getShorthandAssignmentValueSymbol(node.parent)
          resolved = value ? await targets(value) : []
        }
        return { location: span(file, node), resolved }
      }))
      for (const { location, resolved } of bindings) {
        const id = position(location)
        if (resolved.some(item => item.id === id)) continue
        for (const item of resolved) references.push({ target: item.id, span: location })
      }
    }
  }

  return { revision, declarations: [...declarations.values()].sort(byLocation), references }
}
