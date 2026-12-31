import { createHash } from "node:crypto"
import { isAbsolute, relative, sep } from "node:path"
import * as ts from "typescript/ast"
import { SymbolFlags, type Project, type Symbol as Binding } from "typescript/async"
import type { SourceSpan } from "../facts.js"
import { batches, projectFiles } from "../symbols.js"

export function location(node: ts.Node): SourceSpan {
  const source = node.getSourceFile()
  const file = paths.get(source)
  if (!file) throw new Error("缺少当前程序的源码路径")
  return { file, start: node.getStart(), end: node.end }
}

const paths = new WeakMap<ts.SourceFile, string>()

function checkComments(source: ts.SourceFile, file: string) {
  if (!/@ts-/i.test(source.text)) return
  const scanner = ts.createScanner(false, source.languageVariant, source.text)
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFile; token = scanner.scan()) {
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia && token !== ts.SyntaxKind.MultiLineCommentTrivia) continue
    if (!/@ts-(?:nocheck|ignore|expect-error)\b/i.test(scanner.getTokenText())) continue
    const { line, character } = source.getLineAndCharacterOfPosition(scanner.getTokenStart())
    throw new Error(`${file}:${line + 1}:${character + 1} API 声明不能通过注释跳过类型检查`)
  }
}

export function fail(node: ts.Node, message: string): never {
  const span = location(node)
  const { line, character } = node.getSourceFile().getLineAndCharacterOfPosition(span.start)
  throw new Error(`${span.file}:${line + 1}:${character + 1} [${span.start},${span.end}) ${message}`)
}

export function check(value: unknown, node: ts.Node, message: string): asserts value {
  if (!value) fail(node, message)
}

function key(symbol: Binding): string {
  const handle = symbol.valueDeclaration ?? symbol.declarations[0]
  if (!handle) throw new Error(`无法定位符号 ${symbol.name} 的声明`)
  return `${handle.sourceFileId}:${handle.index}`
}

// 只比较官方前端给出的真实声明，局部同名和结构相同均不能授予 SDK 语义。
export class Bindings {
  readonly #nodes = new Map<ts.Node, Binding>()
  readonly #sdk = new Map<string, string>()
  readonly #local = new Map<string, string>()
  readonly operations = new Map<string, string>()

  constructor(readonly project: Project) {}

  symbol(node: ts.Node): string {
    const symbol = this.#nodes.get(node)
    check(symbol, node, "无法确认引用的声明")
    return key(symbol)
  }

  local(node: ts.Node): string {
    check(ts.isIdentifier(node), node, "请直接引用具名声明")
    const name = this.#local.get(this.symbol(node))
    check(name, node, "只能引用本次工程的声明")
    return name
  }

  sdk(node: ts.Node): string {
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
      return `${this.sdk(node.expression)}.${node.name.text}`
    }
    check(ts.isIdentifier(node), node, "需要直接引用 SDK 的具名导出")
    const name = this.#sdk.get(this.symbol(node))
    check(name, node, "调用来源必须是 @nowui/api 公开导出")
    return name
  }

  async read(root: string, entry: string) {
    const { program, checker } = this.project
    const files = await projectFiles(root, this.project)
    const hash = createHash("sha256")
    // 相同源码在不同检出目录构建，不能因为绝对路径不同而改变版本。
    hash.update(JSON.stringify(program.getCompilerOptions(), (_, value) =>
      typeof value === "string" && isAbsolute(value) ? relative(root, value).split(sep).join("/") : value))
    const aliases = new Map<Binding, Promise<Binding>>()
    const original = (symbol: Binding) => {
      if (!(symbol.flags & SymbolFlags.Alias)) return symbol
      let target = aliases.get(symbol)
      if (!target) {
        target = checker.getAliasedSymbol(symbol)
        aliases.set(symbol, target)
      }
      return target
    }

    let sdkFile: string | undefined
    const declarations: (ts.ClassDeclaration | ts.VariableStatement)[] = []
    const names = new Set<string>()
    for (const { file, source } of files.values()) {
      paths.set(source, file)
      checkComments(source, file)
      hash.update(JSON.stringify([file, source.text]))
      check(!source.isDeclarationFile && file.endsWith(".ts") && !file.startsWith("../"), source, "API 只支持工程内的 .ts 源码")
      for (const nodes of batches(source)) {
        const symbols = await checker.getSymbolAtLocation(nodes)
        await Promise.all(nodes.map(async (node, index) => {
          const parent = node.parent
          const symbol = ts.isShorthandPropertyAssignment(parent)
            ? await checker.getShorthandAssignmentValueSymbol(parent)
            : symbols[index]
          if (symbol) this.#nodes.set(node, await original(symbol))
        }))
      }

      for (const statement of source.statements) {
        if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
          if (ts.isImportDeclaration(statement)) check(statement.importClause, statement, "不支持仅用于副作用的导入")
          const specifier = statement.moduleSpecifier
          if (!specifier) continue
          check(ts.isStringLiteral(specifier) && !statement.attributes, statement, "不支持动态模块或导入属性")
          if (specifier.text !== "@nowui/api") {
            check(/^\.{1,2}\/.+\.js$/.test(specifier.text), specifier, "工程内引用须使用相对 .js 路径")
            continue
          }
          const resolved = await program.getResolvedModuleFromModuleSpecifier(specifier)
          check(resolved?.isExternalLibraryImport && resolved.packageId?.name === "@nowui/api" &&
            resolved.packageId.version === "0.0.1", specifier, "需要实际安装的 @nowui/api 0.0.1 公开入口")
          if (sdkFile) {
            check(sdkFile === resolved.resolvedFileName, specifier, "同一程序不能混用多个 SDK 实例")
            continue
          }
          sdkFile = resolved.resolvedFileName
          const module = await checker.getSymbolAtLocation(specifier)
          check(module, specifier, "无法读取 SDK 导出")
          for (const symbol of await checker.getExportsOfModule(module)) {
            this.#sdk.set(key(await original(symbol)), symbol.name)
          }
          continue
        }

        let name: ts.Node | undefined
        if (ts.isClassDeclaration(statement)) {
          name = statement.name
        } else if (ts.isVariableStatement(statement)) {
          const list = statement.declarationList
          check(list.declarations.length === 1 && (list.flags & ts.NodeFlags.Const), statement, "每条语句只能声明一个 const")
          name = list.declarations[0]?.name
        } else {
          fail(statement, "API 顶层只允许导入、导出、合同类和具名常量")
        }
        check(name && ts.isIdentifier(name), statement, "请使用具名声明")
        check(!names.has(name.text), name, "当前 API 子集要求顶层声明名称唯一")
        names.add(name.text)
        this.#local.set(this.symbol(name), name.text)
        declarations.push(statement)
      }
    }

    const entryFile = await program.getSourceFile(entry)
    if (!entryFile) throw new Error("无法读取 API 入口")
    const module = await checker.getSymbolAtLocation(entryFile)
    check(module, entryFile, "API 入口须具名导出操作")
    for (const exported of await checker.getExportsOfModule(module)) {
      const binding = key(await original(exported))
      const local = this.#local.get(binding)
      check(local && !this.operations.has(local), entryFile, "入口只能逐个导出本工程的操作")
      this.operations.set(local, exported.name)
    }
    for (const name of [...await program.getSourceFileNames()].sort()) {
      const offset = name.lastIndexOf("/node_modules/@nowui/api/")
      if (offset < 0) continue
      const sdk = await program.getSourceFile(name)
      if (sdk) hash.update(JSON.stringify([name.slice(offset), sdk.text]))
    }
    const lineStarts = Object.fromEntries([...files.values()].map(({ file, source }) =>
      [file, Array.from(source.getLineStarts())]))
    return { declarations, revision: hash.digest("hex"), lineStarts }
  }
}
