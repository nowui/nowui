import { createHash } from "node:crypto"
import { open, readdir, readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import * as ts from "typescript/ast"
import type { Project, Symbol as Binding } from "typescript/async"
import type { ConsumerCall, ConsumerFacts, SourceSpan } from "./facts.js"

const packageName = "@project/api"
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex")
}

// 只采集实际安装的本包文件，不执行入口，也不沿依赖或符号链接读取外部内容。
async function installedFiles(directory: string) {
  const files = []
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
    if (name === "package.json") {
      // 打包可改变空白。仅忽略字符串外的空白，避免重复属性在解析时悄悄覆盖。
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      const compact = JSON.stringify(JSON.parse(raw))
      if (raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, s => s.startsWith('"') ? s : "") !== compact) return
      files.push({ name, sha256: digest(Buffer.from(compact)) })
    } else files.push({ name, sha256: digest(bytes) })
  }
  return files
}

// 同一快照只读一次本工程安装的声明与同目录映射。附加材料缺失不抹去已定位的源码调用。
async function installed(root: string, source: ts.SourceFile) {
  const directory = await realpath(join(root, "node_modules", packageName))
  if (await realpath(source.fileName) !== join(directory, "index.d.ts") ||
    await realpath(join(directory, "api-map.json")) !== join(directory, "api-map.json")) return
  const [manifest, declaration, mapping] = await Promise.all([
    readFile(join(root, "package.json"), "utf8"),
    readFile(join(directory, "index.d.ts")),
    readFile(join(directory, "api-map.json")),
  ])
  if (source.text !== declaration.toString("utf8")) return
  const project = JSON.parse(manifest)
  const consumerProjectId = project?.nowui?.id
  const map = JSON.parse(mapping.toString("utf8"))
  if (typeof consumerProjectId !== "string" || !uuid.test(consumerProjectId) ||
    typeof project.dependencies?.[packageName] !== "string" || map?.consumerProjectId !== consumerProjectId ||
    !Array.isArray(map.operations) || !map.operations.length) return
  const operations = new Map<string, string>()
  const ids = new Set<string>()
  for (const item of map.operations) {
    if (typeof item?.name !== "string" || !item.name || item.name === "request" || operations.has(item.name) ||
      typeof item.operationId !== "string" || !uuid.test(item.operationId) || ids.has(item.operationId)) return
    operations.set(item.name, item.operationId)
    ids.add(item.operationId)
  }
  const files = await installedFiles(directory).catch(() => undefined)
  return {
    path: source.path, operations,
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
  ) {}

  async exportedName(alias: Binding, original: Binding) {
    const api = this.api
    const target = original.valueDeclaration
    if (!api || !target || target.path !== api.path) return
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
    } else if (api.operations.has(name)) {
      // 生成声明可能将内部变量以另一个名称导出，须核对它实际绑定的操作字面量。
      const declaration = await target.resolve()
      const type = declaration && ts.isVariableDeclaration(declaration) ? declaration.type : undefined
      const argument = type && ts.isTypeReferenceNode(type) ? type.typeArguments?.[0] : undefined
      if (argument && ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal) &&
        argument.literal.text === name) return name
    }
    this.complete = false
  }

  collect(file: string, uses: Map<ts.Node, string>) {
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
      const name = operation && ts.isIdentifier(operation) && uses.get(operation)
      const operationId = name && this.api?.operations.get(name)
      if (!operation || !name || !operationId || !input || ts.isSpreadElement(input)) {
        this.complete = false
        continue
      }
      this.calls.push({
        operationId, name, span: span(call), requestSpan: span(node),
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

export async function readConsumer(root: string, { program }: Project, files: Iterable<{ source: ts.SourceFile }>) {
  const imports = new Set<ts.ImportSpecifier>()
  let path: string | undefined
  let complete = true
  for (const { source } of files) {
    for (const specifier of source.imports) {
      if (!ts.isStringLiteral(specifier) || specifier.text !== packageName) continue
      const resolved = await program.getResolvedModuleFromModuleSpecifier(specifier)
      if (!resolved?.isExternalLibraryImport || resolved.packageId?.name !== packageName ||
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
  const declaration = await program.getSourceFile(path)
  const api = declaration && await installed(root, declaration).catch(() => undefined)
  return new Consumer(api, imports, complete && !!api)
}
