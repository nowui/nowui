import { createHash } from "node:crypto"
import { open, readdir, readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import * as ts from "typescript/ast"
import type { API, Project, Symbol as Binding } from "typescript/async"
import type { CoreSelection } from "./core.js"
import type { Diagnostic } from "./diagnostics.js"
import type { ConsumerCall, ConsumerFacts, SourceFacts, SourceSpan } from "./facts.js"

export const apiPackage = "@project/api"
export const corePackage = "@nowui/core"
const apiExports = JSON.stringify({ ".": { types: "./index.d.ts", import: "./index.js" } })
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex")
}

// 实装在交付前变动时，只撤下依赖它的证据，不用新目录重新解释这份旧快照。
export function invalidateConsumer(sources: SourceFacts): SourceFacts {
  return { ...sources, consumer: { revision: sources.revision, status: "incomplete", installation: null, calls: [] } }
}

export type ConsumerInstallation = {
  api: API
  requests: Map<ts.CallExpression, SourceSpan>
  verify?: () => Promise<boolean>
  unmappedRequest?: SourceSpan
  // 仅在本次前端核对。既不进入 SourceFacts，也不能用作独立批准。
  core?: CoreSelection
  // 映射只选出须核对的操作。完成实装核对并取得 projection 后方能使用上限。
  pages?: Map<string, number | undefined>
  pageErrors?: Diagnostic[]
  projection?: { map: Mapping, operations: readonly InstalledOperation[] }
}
export type ClientInstallation = ConsumerInstallation & {
  target: "web" | "app"
  projectId: string
  declaration?: ts.SourceFile
}
type Mapping = {
  providerApplicationId: string
  buildId: string
  candidateId: string
  operations: readonly { operationId: string, name: string, kind?: string, input: string[], output: string[] }[]
}
type InstalledOperation = {
  name: string
  kind: string
  input: {
    name: string, kind: string, optional: boolean, nullable: boolean
    minItems?: number, maxItems?: number, fields?: readonly {
      name: string, kind: string, optional: boolean, nullable: boolean, min?: number, max?: number, default?: number
    }[]
  }
  output: { name: string, kind: string, maxItems?: number, fields: readonly { name: string, kind: string, nullable: boolean }[] }
}

// 未使用 Core 与引用了无法核实的 Core 是两种结果。
export async function corePeer({ program }: Project, declaration: ts.SourceFile) {
  const specifier = declaration.imports.find(s => ts.isStringLiteral(s) && s.text === corePackage)
  if (!specifier || !ts.isStringLiteral(specifier)) return
  const resolved = await program.getResolvedModuleFromModuleSpecifier(specifier)
  if (!resolved?.isExternalLibraryImport || resolved.packageId?.name !== corePackage ||
    resolved.packageId.subModuleName !== "dist/index.d.ts") return null
  return resolved.resolvedFileName
}

type Projection = NonNullable<ConsumerInstallation["projection"]>

// 新旧包可以有完全相同的声明。沿实际导出回到生成器写入的查询与上下文常量，
// 不从导出名、局部变量名或数组序号推断限额。
function pageLimits(source: ts.SourceFile, { map, operations }: Projection, pages: Map<string, number | undefined>) {
  const imports = new Map<string, string>()
  const locals = new Map<string, ts.Expression>()
  const exports = new Map<string, string>()
  for (const s of source.statements) {
    if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && s.moduleSpecifier.text === "./client.js") {
      const names = s.importClause?.namedBindings
      if (names && ts.isNamedImports(names)) for (const e of names.elements) {
        if (!ts.isTypeOnlyImportDeclaration(e)) imports.set(e.name.text, (e.propertyName ?? e.name).text)
      }
    }
    if (ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Const) {
      const exported = s.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
      for (const d of s.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue
        locals.set(d.name.text, d.initializer)
        if (exported) exports.set(d.name.text, d.name.text)
      }
    }
    if (ts.isExportDeclaration(s) && !s.moduleSpecifier && s.exportClause && ts.isNamedExports(s.exportClause))
      for (const e of s.exportClause.elements) exports.set(e.name.text, (e.propertyName ?? e.name).text)
  }
  function factoryCall(local: string, name: string) {
    const call = locals.get(local)
    return call && ts.isCallExpression(call) && ts.isIdentifier(call.expression) &&
      imports.get(call.expression.text) === name ? call : undefined
  }
  // 每个 createClient 实例只识别自己登记的句柄。
  const request = locals.get(exports.get("request") ?? "")
  if (!request || !ts.isPropertyAccessExpression(request) || request.name.text !== "request" ||
    !ts.isIdentifier(request.expression)) return false
  const receiver = request.expression.text
  if (!factoryCall(receiver, "createClient")) return false
  const { operations: mapped, ...context } = map
  const checked = new Set<ts.CallExpression>()
  for (const [i, m] of mapped.entries()) {
    if (!pages.has(m.operationId)) continue
    const { input, output, kind } = operations[i]!
    if (kind !== "query" || input?.kind !== (m.input.includes("cursor") ? "cursorPage" : "page") ||
      output?.kind !== input.kind || !Array.isArray(input.fields) || input.fields.length !== m.input.length ||
      input.fields.some((f, j) => f?.name !== m.input[j]) || new Set(m.input).size !== m.input.length) return false
    const size = input.fields.find(field => field.name === "pageSize")
    if (size?.kind !== "integer" || size.optional !== true || size.nullable !== false || size.min !== 1 ||
      !Number.isInteger(size.default) || !Number.isInteger(size.max) || size.default < 1 || size.default > size.max ||
      size.max > 100 || output.maxItems !== size.max) return false
    const call = locals.get(exports.get(m.name) ?? "")
    if (!call || !ts.isCallExpression(call) || call.arguments.length !== 1 || !ts.isPropertyAccessExpression(call.expression) ||
      call.expression.name.text !== "operation" || !ts.isIdentifier(call.expression.expression) ||
      call.expression.expression.text !== receiver) return false
    const query = call.arguments[0]
    if (!query || !ts.isCallExpression(query) || query.arguments.length !== 1 || !ts.isIdentifier(query.expression)) return false
    const factory = factoryCall(query.expression.text, "queries")
    if (!factory) return false
    if (!checked.has(factory)) {
      const arg = factory.arguments[0]
      const binding = arg && ts.isIdentifier(arg) ? locals.get(arg.text) : undefined
      const value = binding && ts.isCallExpression(binding) && binding.arguments[0]
      if (!value || !ts.isObjectLiteralExpression(value) || !isDeepStrictEqual(JSON.parse(value.getText()), context)) return false
      checked.add(factory)
    }
    const arg = query.arguments[0]
    if (!arg || !ts.isObjectLiteralExpression(arg)) return false
    const actual = JSON.parse(arg.getText())
    if (actual.operationId !== m.operationId || actual.input?.kind !== input.kind ||
      actual.input.minPageSize !== size.min || actual.input.maxPageSize !== size.max ||
      actual.input.defaultPageSize !== size.default || !isDeepStrictEqual(actual.output, output)) return false
    pages.set(m.operationId, size.max)
  }
  return true
}

// 从实际安装入口核对本包静态依赖闭包。只解析代码，不执行导入或据此认定批准有效。
async function completePackage({ api, core, pages }: ConsumerInstallation, files: Map<string, Buffer>, projection: Projection) {
  const reached = new Set(["index.js"])
  let usesCore = false
  for (const name of reached) {
    const bytes = files.get(name)
    if (!bytes) return false
    await using parsed = await api.createSourceFile(name, new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    if (name === "index.js" && pages && !pageLimits(parsed.sourceFile, projection, pages)) return false
    for (const statement of parsed.sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
      const path = statement.moduleSpecifier
      if (!path) continue
      if (!ts.isStringLiteral(path)) return false
      if (path.text === "@nowui/api-host") continue
      if (path.text === corePackage) {
        usesCore = true
        continue
      }
      if (!path.text.startsWith("./")) return false
      reached.add(path.text.slice(2))
    }
  }
  if (core && usesCore !== (core.peerVersion !== undefined)) return false
  return ["client.js", "body.js", "wire.js", "authorization.js", "json.js"].every(name => reached.has(name)) &&
    [...files.keys()].every(name => reached.has(name))
}

// 只采集实际安装的本包文件，不执行入口，也不沿依赖或符号链接读取外部内容。
async function installedFiles(directory: string, map: Mapping, client?: ConsumerInstallation) {
  const scripts = new Map<string, Buffer>()
  const files: { name: string, sha256: string }[] = []
  let projection: ConsumerInstallation["projection"]
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.some(file => !file.isFile())) return
  for (const name of entries.map(file => file.name).sort()) {
    if (name === "index.d.ts" || name === "api-map.json") continue
    if (!["README.md", "api-contract.json", "package.json", "index.js", "authorization.js", "body.js", "client.js", "wire.js", "json.js",
      "submit.js", "receipt.js", "creation.js", "error-codes.js", "calendar.js", "decimal.js"].includes(name)) return
    const path = join(directory, name)
    await using file = await open(path)
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size || stat.size > 16 * 1024 * 1024) return
    const bytes = await file.readFile()
    if (bytes.length !== stat.size) return
    if (client && name.endsWith(".js")) scripts.set(name, bytes)
    if (client && name === "api-contract.json") {
      const contract = JSON.parse(bytes.toString("utf8"))
      if (contract?.formatVersion !== 1 || contract.candidateId !== map.candidateId ||
        !Array.isArray(contract.operations) || contract.operations.length !== map.operations.length ||
        map.operations.some(({ name, kind }, index) => contract.operations[index]?.name !== name ||
          contract.operations[index].kind !== (kind ?? "query"))) return
      projection = { map, operations: contract.operations }
    }
    if (name === "package.json") {
      // 打包可改变空白。仅忽略字符串外的空白，避免重复属性在解析时悄悄覆盖。
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      const manifest = JSON.parse(raw)
      const entry = manifest?.exports?.["."]
      if (client && (manifest.name !== apiPackage || manifest.type !== "module" ||
        entry?.types !== "./index.d.ts" || entry?.import !== "./index.js")) return
      // 直引 Core 时还要核对消费包实际选择的 JS 入口。条件顺序决定先命中的出口。
      if (client?.core && JSON.stringify(manifest.exports) === apiExports)
        client.core.peerVersion = manifest.peerDependencies?.[corePackage]
      const compact = JSON.stringify(manifest)
      if (raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, s => s.startsWith('"') ? s : "") !== compact) return
      files.push({ name, sha256: digest(Buffer.from(compact)) })
    } else files.push({ name, sha256: digest(bytes) })
  }
  if (client) {
    if (!projection || !["README.md", "package.json"].every(name => files.some(f => f.name === name)) ||
      !await completePackage(client, scripts, projection)) return
    client.projection = projection
  }
  return files
}

// 核对本工程安装的声明与同目录映射。附加材料缺失不抹去已定位的源码调用。
async function installed(root: string, source: ts.SourceFile, selection?: ClientInstallation | ConsumerInstallation,
  imported?: ReadonlySet<string>) {
  const client = selection && "target" in selection ? selection : undefined
  const directory = await realpath(join(root, "node_modules", apiPackage))
  if (await realpath(source.fileName) !== join(directory, "index.d.ts") ||
    await realpath(join(directory, "api-map.json")) !== join(directory, "api-map.json")) return
  const [manifest, declaration, mapping] = await Promise.all([
    readFile(join(root, "package.json"), "utf8"),
    readFile(join(directory, "index.d.ts")),
    readFile(join(directory, "api-map.json")),
  ])
  if (source.text !== declaration.toString("utf8")) return
  const project = JSON.parse(manifest)
  if (client?.core && project.dependencies?.[corePackage] !== client.core.dependency) return
  const consumerProjectId = project?.nowui?.id
  const map = JSON.parse(mapping.toString("utf8"))
  if (typeof consumerProjectId !== "string" || !uuid.test(consumerProjectId) ||
    typeof project.dependencies?.[apiPackage] !== "string" || map?.consumerProjectId !== consumerProjectId ||
    !Array.isArray(map.operations) || !map.operations.length) return
  const identified = (map.target === "web" || map.target === "app") &&
    typeof map.providerApplicationId === "string" && uuid.test(map.providerApplicationId) &&
    [map.buildId, map.candidateId].every(id => typeof id === "string" && /^[0-9a-f]{64}$/.test(id))
  if (client && (!identified || map.target !== client.target || consumerProjectId !== client.projectId)) return
  const operations = new Map<string, string>()
  const ids = new Set<string>()
  let importedCommand = false
  for (const item of map.operations) {
    if (typeof item?.name !== "string" || !item.name || item.name === "request" || operations.has(item.name) ||
      typeof item.operationId !== "string" || !uuid.test(item.operationId) || ids.has(item.operationId)) return
    operations.set(item.name, item.operationId)
    ids.add(item.operationId)
    if (!selection || !imported?.has("request") || !imported.has(item.name)) continue
    if (identified && item.kind === "command") importedCommand = true
    if (item.kind === undefined && Array.isArray(item.input) && item.input.includes("pageSize") &&
      (item.input.includes("pageIndex") || item.input.includes("cursor"))) {
      const pages = selection.pages ??= new Map()
      pages.set(item.operationId, undefined)
    }
  }
  // 独立入口只为命令和分页补核合同，不从映射推断本端或批准。旧映射仍保留调用位置。
  const inspection = client ?? (importedCommand || selection?.pages ? selection : undefined)
  const files = inspection && !identified ? undefined : await installedFiles(directory, map, inspection).catch(() => undefined)
  return {
    path: source.path, operations, directory, manifestDigest: digest(Buffer.from(manifest)),
    installation: { consumerProjectId, declarationSha256: digest(declaration), mapSha256: digest(mapping),
      ...(files && { files }) },
  }
}

type Installation = Awaited<ReturnType<typeof installed>>

// 与普通引用共用官方符号解析。外部声明只参与绑定，不进入项目的声明和引用列表。
class Consumer {
  readonly calls: ConsumerCall[] = []

  constructor(
    readonly api: Installation,
    readonly pending: Set<ts.ImportSpecifier>,
    public complete: boolean,
    readonly declarationPath = api?.path,
  ) {}

  async exportedName(alias: Binding, original: Binding) {
    const api = this.api
    const target = original.valueDeclaration
    if (!target || target.path !== this.declarationPath) return
    const local = await alias.declarations[0]?.resolve()
    if (local && ts.isTypeOnlyImportDeclaration(local)) return
    if (!local || !ts.isImportSpecifier(local) || !this.pending.has(local) ||
      alias.declarations.length !== 1 || original.declarations.length !== 1) {
      this.complete = false
      return
    }
    this.pending.delete(local)
    const name = (local.propertyName ?? local.name).text
    if (name === "isApiError") return
    if (name === "request") {
      if (target.kind === ts.SyntaxKind.FunctionDeclaration && original.name === name) return name
    } else if (api?.operations.has(name)) {
      // 生成声明可能将内部变量以另一个名称导出，须核对它实际绑定的操作字面量。
      const declaration = await target.resolve()
      const type = declaration && ts.isVariableDeclaration(declaration) ? declaration.type : undefined
      const argument = type && ts.isTypeReferenceNode(type) ? type.typeArguments?.[0] : undefined
      if (argument && ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal) &&
        argument.literal.text === name) return name
    }
    this.complete = false
  }

  collect(file: string, uses: Map<ts.Node, string>, installation?: ConsumerInstallation) {
    const span = (node: ts.Node): SourceSpan => ({ file, start: node.getStart(), end: node.end })
    for (const [node, exported] of uses) {
      const call = node.parent
      if (exported !== "request" || ts.isImportSpecifier(call) || ts.isTypeQueryNode(call)) continue
      if (!ts.isCallExpression(call) || call.expression !== node || call.questionDotToken ||
        call.arguments.length !== 2) {
        this.complete = false
        continue
      }
      const [operation, input] = call.arguments
      // 声明能证明实际调用了 request。缺少装配映射时，仅保留诊断位置。
      if (!this.api) {
        if (installation && operation && input && !ts.isSpreadElement(operation) && !ts.isSpreadElement(input))
          installation.unmappedRequest ??= span(node)
        continue
      }
      const name = operation && ts.isIdentifier(operation) && uses.get(operation)
      const operationId = name && this.api.operations.get(name)
      if (!operation || !name || !operationId || !input || ts.isSpreadElement(input)) {
        this.complete = false
        continue
      }
      const site = span(call)
      installation?.requests.set(call, site)
      this.calls.push({
        operationId, name, span: site, requestSpan: span(node),
        operationSpan: span(operation), inputSpan: span(input),
      })
    }
  }

  facts(revision: string, checked: boolean): ConsumerFacts {
    return {
      revision, status: this.complete && !this.pending.size && checked ? "checked" : "incomplete",
      installation: this.api?.installation ?? null, calls: this.calls,
    }
  }
}

export async function readConsumer(root: string, { program }: Project, files: Iterable<{ source: ts.SourceFile }>,
  selection?: ClientInstallation | ConsumerInstallation) {
  const imports = new Set<ts.ImportSpecifier>()
  let path: string | undefined
  let complete = true
  for (const { source } of files) {
    for (const specifier of source.imports) {
      if (!ts.isStringLiteral(specifier) || specifier.text !== apiPackage) continue
      const resolved = await program.getResolvedModuleFromModuleSpecifier(specifier)
      if (!resolved?.isExternalLibraryImport || resolved.packageId?.name !== apiPackage ||
        resolved.packageId.subModuleName !== "index.d.ts" || (path && path !== resolved.resolvedFileName)) {
        return new Consumer(undefined, imports, false)
      }
      path = resolved.resolvedFileName
      const statement = specifier.parent
      const clause = ts.isImportDeclaration(statement) && statement.importClause
      const named = clause && clause.namedBindings
      if (!named || !ts.isNamedImports(named) || clause.name) {
        complete = false
        continue
      }
      for (const member of named.elements) {
        if (!ts.isTypeOnlyImportDeclaration(member)) imports.add(member)
      }
    }
  }
  if (!path) return
  const client = selection && "target" in selection ? selection : undefined
  const names = selection && new Set(Array.from(imports, i => (i.propertyName ?? i.name).text))
  const declaration = await program.getSourceFile(path)
  const api = declaration && await installed(root, declaration, selection, names).catch(() => undefined)
  if (selection?.projection && declaration && api?.installation.files) {
    if (client) client.declaration = declaration
    // 交付前只复核来源、文件清单与摘要，不再解析安装的脚本。
    selection.verify = async () => isDeepStrictEqual(api, await installed(root, declaration).catch(() => undefined))
  }
  return new Consumer(api, imports, complete && !!api && (!(client || selection?.pages) || !!api.installation.files),
    selection && !client ? declaration?.path : api?.path)
}
