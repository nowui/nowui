import { readFile } from "node:fs/promises"
import { join, relative, resolve, sep } from "node:path"
import * as ts from "typescript/ast"
import type { Program } from "typescript/async"
import type { SourceSpan } from "../facts.js"
import { check, ConfigurationError, fail, location } from "./source.js"

interface Metadata {
  name: string
  version: string
  nowui?: { id?: string }
  dependencies?: Record<string, string>
  exports?: Record<string, string>
}

interface NamedImport {
  provider: Package
  path: string
}

interface Package {
  directory: string
  metadata: Metadata
  identity: { id: string, name: string, version: string, manifest: string }
}

export interface ImportSite {
  consumerId: string
  providerId: string
  specifier: string
  target: string
  reexport: boolean
  span: SourceSpan
}

export class Workspace {
  readonly packages = new Map<string, Package>()
  readonly imports: ImportSite[] = []
  readonly #owners = new Map<string, Package>()
  readonly #namedImports = new Map<ts.SourceFile, Map<string, NamedImport>>()

  constructor(readonly root: string, readonly program: Program) {}

  path(file: string) {
    return relative(this.root, file).split(sep).join("/")
  }

  async add(source: ts.SourceFile) {
    const info = await this.program.getSourceFileMetadata(source.fileName)
    const directory = info?.packageJsonDirectory
    check(directory, source, "无法确定当前源码所属的工作区包")
    let owner = this.packages.get(directory)
    if (!owner) {
      const path = join(directory, "package.json")
      let metadata: Metadata
      try {
        metadata = JSON.parse(await readFile(path, "utf8"))
        if (!metadata || typeof metadata !== "object") throw new Error()
      } catch {
        throw new ConfigurationError("无法读取有效的工程清单")
      }
      const { name, version, nowui } = metadata
      check(typeof name === "string" && name && typeof version === "string" && version &&
        typeof nowui?.id === "string", source, "工程清单须声明 name、version 和 nowui.id")
      const identity = { id: nowui.id.toLowerCase(), name, version, manifest: this.path(path) }
      owner = { directory, metadata, identity }
      this.packages.set(directory, owner)
    }
    this.#owners.set(source.fileName, owner)
    return owner
  }

  owner(node: ts.Node): Package {
    const owner = this.#owners.get(node.getSourceFile().fileName)
    check(owner, node, "声明不在已加载的工程包内")
    return owner
  }

  // 符号给出最终声明，这里核对实际导入路径的直接提供方。
  directImport(node: ts.Identifier, declaration: ts.Node) {
    return this.#namedImports.get(node.getSourceFile())?.get(node.text)?.provider === this.owner(declaration)
  }

  checkGroupImport(use: ts.Identifier, declaration: ts.Identifier) {
    const source = this.#namedImports.get(use.getSourceFile())?.get(use.text)
    check(source && source.provider === this.owner(declaration), use, "应用须直接从操作集合所属模块具名导入")
    const api = source.provider.identity.name + "/api"
    check(source.path === api || source.path.startsWith(api + "/"), use,
      "选用的集合须来自模块的公开 API 入口，其他导入不能代替本次绑定")
  }

  async dependency(statement: ts.ImportDeclaration | ts.ExportDeclaration) {
    const specifier = statement.moduleSpecifier
    if (!specifier) return
    check(ts.isStringLiteral(specifier) && !statement.attributes, statement, "不支持导入属性")
    const path = specifier.text
    const resolved = await this.program.getResolvedModuleFromModuleSpecifier(specifier)
    check(resolved, specifier, "模块解析失败")
    const owner = this.owner(statement)
    const dependencies = owner.metadata.dependencies
    if (path === "@nowui/api") {
      const version = resolved.packageId?.version
      const dependency = dependencies?.[path]
      check(resolved.isExternalLibraryImport && resolved.packageId?.name === path && version === "0.0.1" &&
        (dependency === version || dependency?.startsWith("file:")), specifier,
        "须直接依赖并从 @nowui/api 0.0.1 的公开入口导入")
      return { file: resolved.resolvedFileName, specifier, version }
    }
    this.link(statement, specifier, resolved, "api")
  }

  // 复用官方实际解析结果。客户端采用 Bundler，允许同包省略文件扩展名。
  link(statement: ts.ImportDeclaration | ts.ExportDeclaration, specifier: ts.StringLiteral,
    resolved: NonNullable<Awaited<ReturnType<Program["getResolvedModuleFromModuleSpecifier"]>>>, kind: "api" | "client") {
    const owner = this.owner(statement)
    const dependencies = owner.metadata.dependencies
    const path = specifier.text
    const provider = this.#owners.get(resolved.resolvedFileName)
    check(provider, specifier, "只允许导入当前工作区已解析的模块源码")
    const { name, version } = provider.identity
    if (/^\.{1,2}\//.test(path)) {
      if (kind === "api") check(owner === provider && path.endsWith(".js"), specifier, "相对 .js 导入不能跨包")
      else check(owner === provider, specifier, "相对导入不能跨包")
    } else {
      check(owner !== provider && path.startsWith(name + "/") && resolved.isExternalLibraryImport &&
        resolved.packageId?.name === name && resolved.packageId.version === version,
        specifier, "跨包导入须由真实工作区依赖解析，不能使用路径别名绕过 exports")
      check(dependencies?.[name] === `workspace:${version}`, specifier,
        "请在调用方的 dependencies 声明直接依赖的精确 workspace 版本")
      const subpath = "." + path.slice(name.length)
      const target = provider.metadata.exports?.[subpath]
      check(typeof target === "string" && target.startsWith("./") &&
        resolve(provider.directory, target) === resolved.resolvedFileName, specifier, "目标不是模块声明的公开子路径")
      if (provider.directory === this.root) fail(specifier, "模块不能反向依赖应用")
      const bindings = ts.isImportDeclaration(statement) && statement.importClause?.namedBindings
      if (bindings && ts.isNamedImports(bindings)) {
        const source = statement.getSourceFile()
        const imports = this.#namedImports.get(source) ?? new Map<string, NamedImport>()
        for (const item of bindings.elements) imports.set(item.name.text, { provider, path })
        this.#namedImports.set(source, imports)
      }
    }
    this.imports.push({
      consumerId: owner.identity.id, providerId: provider.identity.id,
      specifier: path, target: this.path(resolved.resolvedFileName),
      reexport: ts.isExportDeclaration(statement), span: location(specifier),
    })
    return provider
  }
}
