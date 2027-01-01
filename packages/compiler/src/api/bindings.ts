import { createHash } from "node:crypto"
import { isAbsolute, resolve } from "node:path"
import * as ts from "typescript/ast"
import { SymbolFlags, type Project, type Symbol as Binding } from "typescript/async"
import { batches, projectFiles } from "../symbols.js"
import { check, checkComments, fail, paths } from "./source.js"
import { Workspace } from "./workspace.js"

function key(symbol: Binding): string {
  const handle = symbol.valueDeclaration ?? symbol.declarations[0]
  if (!handle) throw new Error("无法定位符号的声明")
  return `${handle.sourceFileId}:${handle.index}`
}

export type Declaration = ts.ClassDeclaration | ts.VariableStatement | ts.FunctionDeclaration

const arrayCallbacks = new Set(["map", "flatMap", "forEach", "filter", "some", "every",
  "find", "findIndex", "findLast", "findLastIndex", "reduce", "reduceRight"])

// 比较官方前端给出的真实声明。临时符号编号只在当前程序中有效。
export class Bindings {
  readonly #nodes = new Map<ts.Node, Binding>()
  readonly #sdk = new Map<string, string>()
  readonly #local = new Map<string, ts.Identifier>()
  readonly #aliases = new Map<Binding, Promise<Binding>>()
  readonly #builtinSets = new Set<string>()
  readonly #builtinMaps = new Set<string>()
  readonly #arrayCallbacks = new Set<ts.Node>()
  readonly usedFunctions = new Set<ts.FunctionDeclaration>()
  readonly workspace: Workspace

  constructor(readonly project: Project, root: string) {
    this.workspace = new Workspace(root, project.program)
  }

  symbol(node: ts.Node): string {
    const symbol = this.#nodes.get(node)
    check(symbol && (symbol.valueDeclaration || symbol.declarations.length), node, "无法确认引用的声明")
    return key(symbol)
  }

  // Values<F> 的映射属性可能没有声明位置。沿本行的实际类型参数 F 找回模型字段。
  async rowField(access: ts.PropertyAccessExpression) {
    const member = this.#nodes.get(access.name)
    const checker = this.project.checker
    const row = await checker.getTypeAtLocation(access.expression)
    const args = await row?.getAliasTypeArguments()
    check(member && args?.length === 1, access, "无法确认条件中行字段的所属模型")
    const field = await checker.getPropertyOfType(args[0]!, member.name)
    check(field?.declarations.length === 1, access, "无法确认条件中字段的原始声明")
    return key(field)
  }

  isBuiltinSet(node: ts.Node) {
    return ts.isIdentifier(node) && this.#builtinSets.has(this.symbol(node))
  }

  isBuiltinMap(node: ts.Node) {
    return ts.isIdentifier(node) && this.#builtinMaps.has(this.symbol(node))
  }

  isArrayCallback(method: ts.Node) {
    return this.#arrayCallbacks.has(method)
  }

  declaration(node: ts.Node) {
    const symbol = this.#nodes.get(node)
    if (symbol?.declarations.length) return this.#local.get(key(symbol))
  }

  *sdkUses() {
    for (const node of this.#nodes.keys()) {
      const name = this.sdkExport(node)
      if (name) yield { node, name }
    }
  }

  sdkExport(node: ts.Node) {
    const symbol = this.#nodes.get(node)
    if (symbol?.declarations.length) return this.#sdk.get(key(symbol))
  }

  local(node: ts.Node): string {
    check(ts.isIdentifier(node), node, "请直接引用具名声明")
    const name = this.declaration(node)
    check(name && this.workspace.owner(name) === this.workspace.owner(node), node, "声明须来自当前模块")
    return name.text
  }

  sdk(node: ts.Node): string {
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken) {
      return `${this.sdk(node.expression)}.${node.name.text}`
    }
    check(ts.isIdentifier(node), node, "需要直接引用 SDK 的具名导出")
    const name = this.sdkExport(node)
    check(name, node, "调用来源必须是 @nowui/api 公开导出")
    return name
  }

  #original(symbol: Binding) {
    if (!(symbol.flags & SymbolFlags.Alias)) return symbol
    let target = this.#aliases.get(symbol)
    if (!target) {
      target = this.project.checker.getAliasedSymbol(symbol)
      this.#aliases.set(symbol, target)
    }
    return target
  }

  async #symbols(source: ts.SourceFile) {
    const { checker } = this.project
    for (const nodes of batches(source)) {
      const symbols = await checker.getSymbolAtLocation(nodes)
      await Promise.all(nodes.map(async (node, index) => {
        const parent = node.parent
        const symbol = ts.isShorthandPropertyAssignment(parent)
          ? await checker.getShorthandAssignmentValueSymbol(parent)
          : symbols[index]
        if (!symbol) return
        const original = await this.#original(symbol)
        this.#nodes.set(node, original)
        if (ts.isPropertyAccessExpression(parent) && parent.name === node &&
          arrayCallbacks.has(original.name) && original.valueDeclaration) {
          const declaration = await original.valueDeclaration.resolve()
          const owner = declaration?.parent
          if (owner && ts.isInterfaceDeclaration(owner) &&
            (owner.name.text === "Array" || owner.name.text === "ReadonlyArray") &&
            await this.project.program.isSourceFileDefaultLibrary(owner.getSourceFile())) {
            this.#arrayCallbacks.add(parent)
          }
        }
        if ((original.name === "Map" || original.name === "Set") && original.valueDeclaration) {
          const declaration = await original.valueDeclaration.resolve()
          if (declaration && await this.project.program.isSourceFileDefaultLibrary(declaration.getSourceFile())) {
            const symbols = original.name === "Map" ? this.#builtinMaps : this.#builtinSets
            symbols.add(key(original))
          }
        }
      }))
    }
  }

  async read(entry: string, sources?: Awaited<ReturnType<typeof projectFiles>>) {
    const { program, checker } = this.project
    const { root } = this.workspace
    const files = sources ?? await projectFiles(root, this.project)
    const hash = createHash("sha256")
    hash.update(JSON.stringify(program.getCompilerOptions(), (_, value) =>
      typeof value === "string" && isAbsolute(value) ? this.workspace.path(value) : value))
    const scopes = new Map<string, Declaration[]>()
    const names = new Set<string>()
    let application: ts.ExportAssignment | undefined
    let sdkFile: string | undefined
    let sdkVersion: string | undefined
    for (const { file, source } of files.values()) {
      paths.set(source, file)
      checkComments(source, file)
      check(!source.isDeclarationFile && file.endsWith(".ts"), source, "API 声明只支持 .ts 源码")
      hash.update(JSON.stringify([file, source.text]))
      await this.workspace.add(source)
    }
    for (const { source } of files.values()) {
      const owner = this.workspace.owner(source)
      const declarations = scopes.get(owner.directory) ?? []
      scopes.set(owner.directory, declarations)
      await this.#symbols(source)
      for (const statement of source.statements) {
        if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
          if (ts.isImportDeclaration(statement)) check(statement.importClause, statement, "不支持仅用于副作用的导入")
          if (ts.isExportDeclaration(statement)) {
            check(source.fileName !== entry && statement.exportClause && ts.isNamedExports(statement.exportClause),
              statement, "模块只支持具名导出，应用入口仅默认导出 application()")
          }
          const sdk = await this.workspace.dependency(statement)
          if (!sdk) continue
          if (sdkFile) {
            check(sdkFile === sdk.file, statement, "同一应用不能混用多个 SDK 实例")
            continue
          }
          sdkFile = sdk.file
          sdkVersion = sdk.version
          const module = await checker.getSymbolAtLocation(sdk.specifier)
          check(module, sdk.specifier, "无法读取 SDK 导出")
          for (const symbol of await checker.getExportsOfModule(module)) {
            this.#sdk.set(key(await this.#original(symbol)), symbol.name)
          }
          continue
        }
        if (ts.isExportAssignment(statement)) {
          check(source.fileName === entry && !application && !statement.isExportEquals, statement,
            "只有 src/main.ts 可以默认导出一次 application()")
          application = statement
          continue
        }
        check(source.fileName !== entry, statement, "应用入口仅导入操作集合并默认导出 application()")
        let name: ts.Node | undefined
        if (ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) {
          name = statement.name
        } else if (ts.isVariableStatement(statement)) {
          const list = statement.declarationList
          check(list.declarations.length === 1 && (list.flags & ts.NodeFlags.Const), statement, "每条语句只能声明一个 const")
          name = list.declarations[0]?.name
        } else fail(statement, "API 顶层只允许导入、导出、合同类和具名常量")
        check(name && ts.isIdentifier(name), statement, "请使用具名声明")
        const qualified = `${owner.directory}:${name.text}`
        check(!names.has(qualified), name, "同一模块的 API 声明名称不能重复")
        names.add(qualified)
        this.#local.set(this.symbol(name), name)
        declarations.push(statement)
      }
    }
    const entryFile = await program.getSourceFile(entry)
    if (!entryFile) throw new Error("无法读取 API 入口")
    check(entry === resolve(root, "src/main.ts") && application && sdkVersion, entryFile,
      "请在 src/main.ts 默认导出 application({ operations: [...] })")
    const project = this.workspace.owner(entryFile)
    check(project.directory === root, entryFile, "入口与应用配置须属于同一工程")
    const modules = []
    for (const owner of this.workspace.packages.values()) {
      hash.update(JSON.stringify([owner.identity, owner.metadata.dependencies, owner.metadata.exports]))
      if (owner !== project) modules.push(owner.identity)
    }
    const abi = createHash("sha256")
    for (const name of [...await program.getSourceFileNames()].sort()) {
      const offset = name.lastIndexOf("/node_modules/@nowui/api/")
      if (offset < 0) continue
      const sdk = await program.getSourceFile(name)
      if (sdk) abi.update(JSON.stringify([name.slice(offset), sdk.text]))
    }
    const sdkAbi = abi.digest("hex")
    const lineStarts = Object.fromEntries([...files.values()].map(({ file, source }) =>
      [file, Array.from(source.getLineStarts())]))
    const assembly = { project: project.identity, modules, imports: this.workspace.imports, sdkVersion, sdkAbi }
    return { scopes, application, assembly, lineStarts, revision: hash.update(sdkAbi).digest("hex") }
  }
}
