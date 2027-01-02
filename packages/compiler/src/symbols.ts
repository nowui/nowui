import { relative, sep } from "node:path"
import {
  getNameOfDeclaration,
  isAssertionExpression,
  isAssignmentOperator,
  isBinaryExpression,
  isCallExpression,
  isConstTypeReference,
  isElementAccessExpression,
  isIfStatement,
  isPrefixUnaryExpression,
  isExportDeclaration,
  isExportSpecifier,
  isIdentifier,
  isInterfaceDeclaration,
  isImportSpecifier,
  isNonNullExpression,
  isParenthesizedExpression,
  isPrivateIdentifier,
  isPropertyAccessExpression,
  isShorthandPropertyAssignment,
  isReturnStatement,
  isSatisfiesExpression,
  isStringLiteral,
  isVariableDeclaration,
  SyntaxKind,
  type Expression,
  type Node,
  type SourceFile,
} from "typescript/ast"
import { SymbolFlags, type Program, type Project, type Symbol as TypeScriptSymbol } from "typescript/async"
import { suppressedCheck, type Diagnostic } from "./diagnostics.js"
import { readConsumer, type ClientInstallation } from "./consumer.js"
import type { standaloneConsumer } from "./standalone.js"
import { updateInputs } from "./update-inputs.js"
import { classImports } from "./import-bindings.js"
import type { Declaration, Reference, ReferenceCoverage, SourceFacts, SourceSpan } from "./facts.js"

const arrayCallbacks = new Set(["map", "flatMap", "forEach", "filter", "some", "every",
  "find", "findIndex", "findLast", "findLastIndex", "reduce", "reduceRight"])

// 这些外壳在运行时不改变原值的身份，原节点仍用于定位。
export function wrapped(node: Node) {
  return isParenthesizedExpression(node) || isNonNullExpression(node) ||
    isSatisfiesExpression(node) || isAssertionExpression(node)
}

// 括号不改变调用和计数变量的绑定。原节点仍用于定位。
export function ungroup(expression: Expression) {
  while (isParenthesizedExpression(expression)) expression = expression.expression
  return expression
}

// 只确认原变量没有被改写的用法。解构目标、未知位置不能作为只读依据。
export function readOnly(node: Node) {
  while (isParenthesizedExpression(node.parent)) node = node.parent
  const parent = node.parent
  if (isBinaryExpression(parent)) return parent.left !== node || !isAssignmentOperator(parent.operatorToken.kind)
  if (isPrefixUnaryExpression(parent))
    return parent.operator !== SyntaxKind.PlusPlusToken && parent.operator !== SyntaxKind.MinusMinusToken
  return isVariableDeclaration(parent) || isCallExpression(parent) || isElementAccessExpression(parent) ||
    isPropertyAccessExpression(parent) || isIfStatement(parent) || isReturnStatement(parent)
}

export function memberName(node: Node) {
  if (isPropertyAccessExpression(node)) return node.name
  if (isElementAccessExpression(node) && isStringLiteral(node.argumentExpression)) return node.argumentExpression
}

// 只保留回调、计数变量与可能的数组成员，来源仍须沿本次标准库声明确认。
export function iterationBinding(node: Node, symbol: TypeScriptSymbol) {
  return !!(symbol.flags & (SymbolFlags.BlockScopedVariable | SymbolFlags.FunctionScopedVariable)) ||
    symbol.name === "length" || (arrayCallbacks.has(symbol.name) && memberName(node.parent) === node)
}

export async function isArrayCallback(project: Project, symbol: TypeScriptSymbol) {
  return arrayCallbacks.has(symbol.name) && isArrayMember(project, symbol)
}

export async function isArrayMember(project: Project, symbol: TypeScriptSymbol) {
  if (!symbol.valueDeclaration) return false
  const owner = (await symbol.valueDeclaration.resolve())?.parent
  return !!owner && isInterfaceDeclaration(owner) &&
    (owner.name.text === "Array" || owner.name.text === "ReadonlyArray") &&
    project.program.isSourceFileDefaultLibrary(owner.getSourceFile())
}

const batchSize = 128

function* names(node: Node, gap?: () => void): Generator<Node> {
  const parent = node.parent
  if (isIdentifier(node) || isPrivateIdentifier(node)) {
    // 断言中的 const 没有声明。对象属性和成员访问仍按真实符号收集。
    if (isConstTypeReference(parent) && isAssertionExpression(parent.parent) && parent.parent.type === parent) return
    // 导入和重导出中的 “a as b” 只在别名 b 处记录一次。
    if ((isImportSpecifier(parent) || isExportSpecifier(parent)) && parent.propertyName === node) return
    yield node
  } else if (isStringLiteral(node) && ((isElementAccessExpression(parent) && parent.argumentExpression === node) ||
    (isExportSpecifier(parent) && parent.name === node))) {
    yield node
  } else {
    // 动态下标和批量重导出没有逐项的具名使用位置，仍继续收集已知绑定。
    if (isElementAccessExpression(node) && !isStringLiteral(node.argumentExpression)) gap?.()
    if (isExportDeclaration(node) && !node.exportClause) gap?.()
    for (const child of node.childrenIter()) yield* names(child, gap)
  }
}

export function* batches(file: SourceFile, gap?: () => void): Generator<Node[]> {
  let nodes: Node[] = []
  for (const node of names(file, gap)) {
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

async function excluded(program: Program, name: string) {
  if (name.includes("/node_modules/")) return true
  const metadata = await program.getSourceFileMetadata(name)
  // 官方前端也会把通过 workspace 链接导入的真实模块源码标记为 external。
  return metadata?.isDefaultLibrary || (metadata?.isFromExternalLibrary && name.endsWith(".d.ts"))
}

// 声明检查和引用收集共享同一快照解析出的模块与别名，下一次编辑另取。
class ProjectFiles extends Map<string, { file: string, source: SourceFile }> {
  readonly modules = new Map<Expression, string>()
  readonly #aliases = new Map<TypeScriptSymbol, Promise<TypeScriptSymbol>>()

  constructor(readonly checker: Project["checker"]) { super() }

  original(symbol: TypeScriptSymbol) {
    if (!(symbol.flags & SymbolFlags.Alias)) return symbol
    let target = this.#aliases.get(symbol)
    if (!target) {
      target = this.checker.getAliasedSymbol(symbol)
      this.#aliases.set(symbol, target)
    }
    return target
  }
}

export async function projectFiles(root: string, { program, checker }: Project) {
  const files = new ProjectFiles(checker)
  for (const name of [...await program.getSourceFileNames()].sort()) {
    if (await excluded(program, name)) continue
    const source = await program.getSourceFile(name)
    if (!source) throw new Error(`无法读取本次编译的源码：${name}`)
    const file = relative(root, source.fileName).split(sep).join("/")
    files.set(source.path, { file, source })
  }
  return files
}

interface Targets {
  declarations: Declaration[]
  complete: boolean
  consumerExport?: string
  declaration?: Node
}

export async function readFacts(root: string, project: Project, revision: string,
  diagnostics: readonly Diagnostic[], files: Awaited<ReturnType<typeof projectFiles>>,
  context?: ClientInstallation | ReturnType<typeof standaloneConsumer>): Promise<SourceFacts> {
  const { checker } = project
  const installation = context && "collect" in context ? context.installation : context
  const consumer = await readConsumer(root, project, files.values(), installation)
  const standalone = consumer?.api && context && "collect" in context ? context : undefined
  const inputs = installation && updateInputs(installation)
  const imports = classImports(project, files.modules)
  const declarations = new Map<string, Declaration>()
  const references: Reference[] = []
  const coverage: ReferenceCoverage[] = []
  const errors = new Set(diagnostics.filter(d => d.severity === "error").map(d => d.span?.file))
  const sources = new Set([...files.values()].map(item => item.file))
  const globalError = [...errors].some(file => !file || !sources.has(file))
  // 官方 Symbol 和 NodeHandle 只能在本次程序里复用。并发查询共享同一次解析。
  const cache = new Map<TypeScriptSymbol, Promise<Targets>>()

  function targets(symbol: TypeScriptSymbol): Promise<Targets> {
    let result = cache.get(symbol)
    if (!result) {
      result = resolveSymbol(symbol)
      cache.set(symbol, result)
    }
    return result
  }

  async function resolveSymbol(symbol: TypeScriptSymbol): Promise<Targets> {
    if (symbol.flags & SymbolFlags.Alias) {
      const original = await files.original(symbol)
      // 命名空间本身指向整个文件，保留本地名称。访问成员时再定位原声明。
      if (original === symbol) return { declarations: [], complete: false }
      if (!original.declarations.some(handle => handle.kind === SyntaxKind.SourceFile)) {
        if (consumer) {
          const consumerExport = await consumer.exportedName(symbol, original)
          if (consumerExport) return { ...await targets(original), consumerExport }
        }
        return targets(original)
      }
    }

    const result: Declaration[] = []
    let single: Node | undefined
    // 内建 undefined 没有声明节点。按本次检查器的符号身份确认，局部同名仍回到原声明。
    let complete = symbol.declarations.length > 0 || await checker.isUndefinedSymbol(symbol)
    for (const handle of symbol.declarations) {
      const owner = files.get(handle.path)
      // 能确定来自标准库或外部包的声明不属于本次源码索引。
      if (!owner) {
        if (!await excluded(project.program, handle.path)) complete = false
        continue
      }
      const declaration = await handle.resolve()
      const name = getNameOfDeclaration(declaration)
      if (!name) {
        complete = false
        continue
      }
      const location = span(owner.file, name)
      const id = position(location)
      const target = { id, name: name.getText(), span: location }
      declarations.set(id, target)
      if (symbol.declarations.length === 1) single = declaration
      if (inputs && declaration && isVariableDeclaration(declaration)) inputs.declare(id, declaration)
      result.push(target)
    }
    return { declarations: result.sort(byLocation), complete, ...(single && { declaration: single }) }
  }

  for (const { file, source } of files.values()) {
    const usable = !globalError && !errors.has(file) && !suppressedCheck(source, file)
    let complete = usable
    const uses = consumer?.declarationPath && usable ? new Map<Node, string>() : undefined
    const names = standalone && usable ? new Map<Node, TypeScriptSymbol>() : undefined
    let referenceCount = 0
    for (const nodes of batches(source, () => { complete = false })) {
      const symbols = await checker.getSymbolAtLocation(nodes)
      if (symbols.length !== nodes.length) complete = false
      const bindings = await Promise.all(nodes.map(async (node, index) => {
        let symbol = symbols[index]
        const property = symbol && await targets(symbol)
        let resolved = property
        // { value } 同时定义对象属性并读取外层变量。
        if (isShorthandPropertyAssignment(node.parent)) {
          symbol = await checker.getShorthandAssignmentValueSymbol(node.parent)
          resolved = symbol && await targets(symbol)
        }
        if (!property?.complete || !resolved?.complete) complete = false
        return { node, symbol, location: span(file, node), resolved }
      }))
      for (const { node, symbol, location, resolved } of bindings) {
        if (names && symbol && (symbol.flags & SymbolFlags.Alias || iterationBinding(node, symbol))) names.set(node, symbol)
        if (resolved?.consumerExport) uses?.set(node, resolved.consumerExport)
        const items = resolved?.declarations ?? []
        const id = position(location)
        if (items.some(item => item.id === id)) continue
        if (symbol && resolved?.declaration) imports.use(node, symbol, location, resolved.declaration)
        if (inputs && items.length === 1) inputs.use(items[0]!.id, node)
        for (const item of items) {
          references.push({ target: item.id, span: location })
          referenceCount++
        }
      }
    }
    if (uses) consumer?.collect(file, uses, installation)
    if (names) await standalone?.collect(source, file, names)
    // 完成遍历不等于已查全。即使有缺口，也保留可定位的引用和本次修订。
    coverage.push({
      revision, producer: "@nowui/compiler", file, version: 1, referenceCount,
      status: complete ? "checked" : "incomplete",
    })
  }

  if (standalone && consumer && !await standalone.check()) consumer.complete = false
  const consumed = consumer?.facts(revision, coverage.every(c => c.status === "checked"))
  const importBindings = await imports.finish(batchSize)
  return {
    revision, declarations: [...declarations.values()].sort(byLocation), references, coverage,
    ...(importBindings.length && { importBindings }),
    ...(consumed && { consumer: inputs && consumed.status === "checked" ? inputs.attach(consumed) : consumed }),
  }
}
