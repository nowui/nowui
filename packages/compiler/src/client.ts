import { createHash } from "node:crypto"
import { dirname, relative, resolve, sep } from "node:path"
import * as ts from "typescript/ast"
import { type API, JsxEmit, ModuleKind, ModuleResolutionKind, type Project } from "typescript/async"
import { ApiError, check, ConfigurationError, location, paths } from "./api/source.js"
import { Workspace } from "./api/workspace.js"
import { suppressedCheck, type Diagnostic } from "./diagnostics.js"
import { initialReads, checkCycles, type Edge } from "./initialization.js"
import type { ClientFacts, RequestSite, SourceFacts, SourceSpan } from "./facts.js"
import { checkLocalization, type CatalogEdits } from "./localization.js"
import { checkClientCalls, importsValues, original } from "./pages.js"
import { checkResources, type ImageInput } from "./resources.js"
import { checkEvaluation } from "./evaluation.js"
import { checkEvents, checkStates } from "./state.js"
import { checkTimeArguments } from "./time.js"
import { checkLists } from "./lists.js"
import { checkIndexLists } from "./index-lists.js"
import { checkTables } from "./tables.js"
import { checkTrees } from "./trees.js"
import { listUpdates } from "./list-updates.js"
import { checkForms } from "./forms.js"
import { componentSites, controlEntry, onlyChild } from "./components.js"
import { apiPackage, corePackage, invalidateConsumer, type ClientInstallation } from "./consumer.js"
import type { CoreSelection } from "./core.js"
import { projectFiles, readFacts } from "./symbols.js"

const sdkVersion = "0.0.1"
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function directSdk(dependency: string | undefined) {
  return dependency === sdkVersion || dependency?.startsWith("file:")
}

// 独立 TSX 文件仍可做普通类型分析。已指明本端 JSX 环境时，错误的应用入口也要诊断。
export function clientEntry(project: Project, root: string, entry: string) {
  if (entry === resolve(root, "src/main.tsx")) return true
  const sdk = project.program.getCompilerOptions().jsxImportSource
  return entry.endsWith(".tsx") && (sdk === "@nowui/web" || sdk === "@nowui/app")
}

async function checkRoot(project: Project, entry: ts.SourceFile, sdk: string,
  pages: Awaited<ReturnType<typeof checkClientCalls>>["pages"]) {
  const defaults = entry.statements.filter(ts.isExportAssignment)
  const root = defaults[0]
  check(root && defaults.length === 1 && !root.isExportEquals, root ?? entry, "请在入口默认导出一次 application()")
  const call = root.expression
  check(ts.isCallExpression(call) && !call.questionDotToken && ts.isIdentifier(call.expression) &&
    call.arguments.length === 1, call, "请直接默认导出 application({ initialRoute })")
  const options = call.arguments[0]!
  check(ts.isObjectLiteralExpression(options), options, "入口参数须为对象")
  const routes: ClientFacts["routes"][number][] = []
  let color: ts.StringLiteral | undefined
  for (const property of options.properties) {
    check(ts.isPropertyAssignment(property) && ts.isIdentifier(property.name), property, "请直接声明入口属性")
    const name = property.name.text
    if (name === "theme") {
      check(!color && ts.isStringLiteral(property.initializer), property, "请用一个 #RRGGBB 字符串直接声明主题色")
      color = property.initializer
      continue
    }
    check((name === "initialRoute" || name === "loginRoute") && !routes.some(route => route.name === name),
      property, "请直接声明入口路由和可选的登录路由")
    const route = property.initializer
    check(ts.isPropertyAccessExpression(route) && !route.questionDotToken && route.name.text === "route" &&
      ts.isIdentifier(route.expression), route, "请直接引用页面的 route")
    const page = await original(project, route.expression)
    check(page && ts.isVariableDeclaration(page) && ts.isIdentifier(page.name) && pages.has(page),
      route, "请引用本端具名页面的直接路由，嵌入页不能作为入口")
    check(!pages.get(page)?.site.result, route, "需要返回结果的页面不能作为入口或登录页")
    check(!pages.get(page)?.params, route, "入口页面不能要求路由参数")
    routes.push({ name, span: location(route), declaration: location(page.name) })
  }
  check(routes.some(route => route.name === "initialRoute"), options, "须指定 initialRoute")
  const declaration = await original(project, call.expression)
  check(declaration && ts.isFunctionDeclaration(declaration) && declaration.name?.text === "application" &&
    declaration.getSourceFile().fileName === sdk, call.expression, "入口必须调用本端 SDK 的 application")
  return { entry: location(call), routes, color }
}

type Files = Awaited<ReturnType<typeof projectFiles>>

// 只取本次程序加载的声明，目录移动不改变摘要，同版本声明改变必须能区分。
async function sdkAbi(project: Project, entry: ts.SourceFile, sdk: string, file: string,
  declaration: string, jsxDeclaration: string) {
  const { program } = project
  check(file.endsWith("/" + declaration), entry, "SDK 声明路径与实际解析不符")
  const directory = file.slice(0, -declaration.length)
  const names = (await program.getSourceFileNames()).filter(name => name.startsWith(directory)).sort()
  const hash = createHash("sha256")
  const loaded = new Map<string, ts.SourceFile>()
  for (const name of names) {
    const source = await program.getSourceFile(name)
    check(source?.isDeclarationFile, entry, "SDK 必须提供类型声明")
    const path = name.slice(directory.length)
    check(!loaded.has(path), entry, "SDK 声明路径重复")
    loaded.set(path, source)
    hash.update(JSON.stringify([sdk + "/" + path, source.text]))
  }
  check(declaration !== jsxDeclaration && loaded.has(declaration) && loaded.has(jsxDeclaration), entry,
    "本端 SDK 及 JSX 类型入口须实际加载")
  return { abi: hash.digest("hex"), loaded }
}

async function validate(api: API, revision: string, project: Project, root: string, entry: string,
  files: Files, edits?: CatalogEdits) {
  const { program } = project
  const config = program.getCompilerOptions()
  const sdk = config.jsxImportSource
  const main = [...files.values()].find(item => item.source.fileName === entry)?.source
  if (!main) throw new Error("当前程序缺少入口源码")
  paths.set(main, relative(root, entry).split(sep).join("/"))
  const roots = program.getRootFileNames()
  check(roots.length === 1 && roots[0] === entry && entry === resolve(root, "src/main.tsx"),
    main, "客户端入口须为 src/main.tsx")
  check((sdk === "@nowui/web" || sdk === "@nowui/app") && config.jsx === JsxEmit.Preserve &&
    config.strict && config.exactOptionalPropertyTypes && config.noUncheckedIndexedAccess &&
    config.lib?.length === 1 && config.lib[0] === "lib.es2024.d.ts" && config.types?.length === 0 &&
    config.noEmit && config.moduleResolution === ModuleResolutionKind.Bundler, main,
    "请使用严格检查、ES2024 lib、types: []、noEmit、Bundler、jsx preserve 及本端 jsxImportSource")
  const target = sdk === "@nowui/web" ? "web" : "app"
  const workspace = new Workspace(root, program)
  const graph = new Map<string, Edge[]>()
  const dependencies = new Map<string, string[]>()
  const modules = files.modules
  const identities = new Map<string, string>()
  for (const { source, file } of files.values()) {
    paths.set(source, file)
    const suppressed = suppressedCheck(source, file)
    if (suppressed) throw new ApiError(suppressed, "客户端源码不能跳过类型检查")
    check(!source.referencedFiles.length && !source.typeReferenceDirectives.length &&
      !source.libReferenceDirectives.length && !source.moduleAugmentations.length && !source.ambientModuleNames.length,
      source, "请使用公开导入，不能附加隐式依赖或扩充类型环境")
    const { identity, directory } = await workspace.add(source)
    const previous = identities.get(identity.id)
    check(uuid.test(identity.id) && (!previous || previous === directory), source, "工程和模块须有各自唯一的 UUIDv4")
    identities.set(identity.id, directory)
  }
  check(workspace.owner(main).directory === root, main, "入口与配置须属于同一工程")
  const application = workspace.owner(main).identity
  const packages = [...workspace.packages.values()].map(owner => owner.identity)
  const reads = await initialReads(project, [...files.values()].map(item => item.source))
  const references = []
  const jsxFiles = []
  let declaration: string | undefined
  let jsxDeclaration: string | undefined
  const apiImports: ts.StringLiteral[] = []
  let core: CoreSelection | undefined
  const extensions = new Map<string, { at: ts.StringLiteral, file: string, sources: Set<string> }>()
  let sdkFile: string | undefined
  const sdkLinks = new Map<string, string>()
  for (const { source } of files.values()) {
    const owner = workspace.owner(source)
    const area = relative(owner.directory, source.fileName).split(sep)[0]
    const shared = area === "shared"
    const edges: Edge[] = []
    graph.set(source.fileName, edges)
    const values: string[] = []
    dependencies.set(source.fileName, values)
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
      const at = statement.moduleSpecifier
      if (!at) continue
      check(ts.isStringLiteral(at) && !statement.attributes, statement, "请使用静态公开导入")
      const resolved = await program.getResolvedModuleFromModuleSpecifier(at)
      check(resolved, at, "模块解析失败")
      const file = resolved.resolvedFileName
      modules.set(at, file)
      if (at.text === apiPackage) {
        check(owner.directory === root && !shared && directSdk(owner.metadata.dependencies?.[apiPackage]) &&
          ts.isImportDeclaration(statement), at, "请在本端应用中直接依赖并具名导入 API 根入口")
        apiImports.push(at)
        continue
      }
      if (at.text === corePackage) {
        const dependency = owner.metadata.dependencies?.[corePackage]
        check(owner.directory === root && typeof dependency === "string" && directSdk(dependency) &&
          resolved.isExternalLibraryImport && resolved.packageId?.name === corePackage &&
          resolved.packageId.version === sdkVersion && resolved.packageId.subModuleName === "dist/index.d.ts" &&
          (!core || core.file === file), at, "请从应用直接依赖的同一份 Core 根入口导入")
        core ??= { at, file, dependency, sources: new Set() }
        core.sources.add(source.fileName)
        continue
      }
      if (at.text === sdk || at.text === sdk + "/time" || at.text === sdk + "/number") {
        const dep = owner.metadata.dependencies?.[sdk]
        check(!shared && resolved.isExternalLibraryImport && resolved.packageId?.name === sdk &&
          resolved.packageId.version === sdkVersion && directSdk(dep), at,
          "须从直接依赖的本端 SDK 导入，shared 不能依赖端控件")
        if (at.text === sdk) {
          check(!sdkFile || sdkFile === file, at, "须从同一份本端 SDK 导入")
          declaration = resolved.packageId.subModuleName
          sdkFile = file
        } else {
          const part = at.text.slice(sdk.length + 1)
          const previous = extensions.get(part)
          const clause = ts.isImportDeclaration(statement) && statement.importClause
          const names = clause && clause.namedBindings
          check(names && !clause.name && ts.isNamedImports(names) && names.elements.length &&
            names.elements.every(item => controlEntry((item.propertyName ?? item.name).text) === part) &&
            resolved.packageId.subModuleName === "dist/" + part + ".d.ts" && (!previous || previous.file === file),
            at, "请从本端 SDK 的 " + part + " 子路径具名导入对应控件")
          const selected = previous ?? { at, file, sources: new Set<string>() }
          selected.sources.add(source.fileName)
          if (!previous) extensions.set(part, selected)
        }
        references.push({ consumerId: owner.identity.id, span: location(at), reexport: ts.isExportDeclaration(statement) })
        if (resolved.originalPath) sdkLinks.set(resolved.originalPath, file)
        continue
      }
      check(at.text !== "@nowui/web" && at.text !== "@nowui/app", at, "不能引用另一端的 SDK")
      const provider = workspace.link(statement, at, resolved, "client")
      if (provider.directory !== root) {
        const partition = relative(provider.directory, file).split(sep)[0]
        check(partition === "shared" || !shared && partition === target, at, "只能引用本端或 shared 的源码")
        if (provider !== owner) {
          const subpath = at.text.slice(provider.identity.name.length + 1)
          check(subpath.split("/")[0] === partition, at, "公开子路径与实际端不符")
        }
      }
      if (importsValues(statement)) values.push(file)
      if (reads.has(statement)) edges.push({ at, target: file })
    }
  }
  check(sdkFile && declaration, main, "未找到本端 SDK")
  for (const { source, file } of files.values()) {
    if (!source.fileName.endsWith(".tsx")) continue
    const owner = workspace.owner(source)
    const dependency = owner.metadata.dependencies?.[sdk]
    check(relative(owner.directory, source.fileName).split(sep)[0] !== "shared" &&
      directSdk(dependency), source, "TSX 须属于直接依赖本端 SDK 的应用或端内模块")
    const jsx = await program.getResolvedModule(source.fileName, sdk + "/jsx-runtime", ModuleKind.ESNext)
    check(jsx?.isExternalLibraryImport && jsx.packageId?.name === sdk &&
      jsx.packageId.version === sdkVersion && dirname(jsx.resolvedFileName) === dirname(sdkFile) &&
      (!jsxDeclaration || jsxDeclaration === jsx.packageId.subModuleName), source, "JSX 类型必须来自同一份本端 SDK 的公开入口")
    if (jsx.originalPath) sdkLinks.set(jsx.originalPath, jsx.resolvedFileName)
    jsxDeclaration = jsx.packageId.subModuleName
    jsxFiles.push(file)
  }
  check(jsxDeclaration, main, "未找到本端 JSX 类型入口")
  const { abi, loaded } = await sdkAbi(project, main, sdk, sdkFile, declaration, jsxDeclaration)
  // 页面可以只消费 API 返回值。即使没有直接导入 Core，也要核实应用及各控件选中的物理副本。
  for (const [part, selected] of extensions) {
    const control = loaded.get("dist/" + part + ".d.ts")
    const { at } = selected
    check(declaration === "dist/index.d.ts" && control?.fileName === selected.file, at, "控件须来自同一份本端 SDK")
    const dependency = workspace.owner(main).metadata.dependencies?.[corePackage]
    check(typeof dependency === "string" && directSdk(dependency), at, "使用该控件的应用须直接依赖 Core")
    const file = await (await import("./core.js")).controlPeer(project, part, control, at)
    check(file && (!core || core.file === file), at, "应用和控件必须使用同一份 Core")
    core ??= { at, file, dependency, sources: new Set() }
    for (const source of selected.sources) core.sources.add(source)
    core.sources.add(control.fileName)
  }
  const selected = new Set<string>([entry])
  for (const file of selected) {
    for (const dependency of dependencies.get(file) ?? []) selected.add(dependency)
  }
  const selectedSources = [...files.values()].map(item => item.source).filter(source => selected.has(source.fileName))
  const bindings = await checkClientCalls(project, sdkFile, selectedSources, extensions, files)
  const { pages, pageSites, navigations, calls, setters, iterations, callbacks, renders, lifecycle, stateCalls, owners,
    translations, escaped, indirect } = bindings
  const sites = await componentSites(project, sdkFile, selectedSources, escaped, extensions)
  const { components, values, controls, functions, indexes, lists: listElements, tables: tableElements, trees: treeElements } = sites
  const states = checkStates(stateCalls, owners, functions)
  const stateSet = new Set(stateCalls)
  const events = await checkEvents(project, sites, bindings, stateSet)
  const { lists, bindings: listBindings } = await checkLists(project, listElements, stateSet)
  const indexLists = checkIndexLists(target, indexes, listElements)
  const tables = await checkTables(project, target, tableElements, stateSet)
  const trees = await checkTrees(project, target, treeElements, bindings)
  const forms = await checkForms(project, controls, indirect, values)
  const display = await checkResources(project, root, target, components, values, bindings.references, edits,
    { states: stateSet, renders, pageRoots: sites.pageRoots })
  const messages = await checkLocalization(project, root, target, translations, edits)
  const { color, ...entryFacts } = await checkRoot(project, main, sdkFile, pages)
  checkCycles(graph)
  const { checkClientSdk } = await import("./client-sdk.js")
  const checkedSdk = await checkClientSdk(target, loaded.get(declaration)!, loaded, sdkLinks, entryFacts.entry, color,
    extensions, sdkVersion)
  // 联编与普通引用共用一次符号分析，客户端不得借其他工程的安装补齐来源。
  const requestCalls = new Map<ts.CallExpression, SourceSpan>()
  const apiImport = apiImports[0]
  const installation: ClientInstallation | undefined = apiImport
    ? { api, target, projectId: application.id, requests: requestCalls, ...(core && { core }) } : undefined
  const sources = installation && await readFacts(root, project, revision, [], files, installation)
  let verifyCore: (() => Promise<Diagnostic | undefined>) | undefined
  let coreSource: ClientFacts["core"]
  if (core) {
    const { checkCore, coreParses } = await import("./core.js")
    verifyCore = await checkCore(project, root, core, installation?.declaration, apiImports)
    coreSource = await coreParses(project, core.file, modules, bindings.parseBindings)
  }
  const timeSource = core?.file ?? installation?.declaration
  if (bindings.timeArguments.length && timeSource)
    await checkTimeArguments(project, timeSource, bindings.timeArguments)
  let requests: readonly RequestSite[] = []
  let unhandled: Diagnostic | undefined
  if (calls.size || requestCalls.size || setters.size) {
    const rows: ts.Node[] = []
    for (const element of [...listElements, ...treeElements]) {
      const child = onlyChild(element)
      if (ts.isJsxExpression(child) && child.expression) rows.push(child.expression)
    }
    for (const [element, site] of controls) {
      if (site.name !== "Form") continue
      const child = onlyChild(element)
      if (ts.isJsxExpression(child) && child.expression) renders.push(child.expression)
    }
    const checked = await checkEvaluation(project, calls, iterations, callbacks, requestCalls, {
      setup: owners.keys(), render: [...renders, ...functions.keys()], row: rows, event: events, lifecycle,
      aggregates: bindings.aggregates, navigationWaits: bindings.waits,
    }, setters)
    requests = checked.requests
    unhandled = checked.navigationError ?? (sources?.consumer?.status === "checked" ? checked.unhandled : undefined)
  }
  const { updates, duplicate } = listBindings.size && installation && sources?.consumer?.status === "checked"
    ? await listUpdates(project, listBindings, lifecycle, installation, sources.consumer.calls) : { updates: [] }
  const client = {
    ...entryFacts, theme: checkedSdk.theme, pages: pageSites,
    ...(coreSource && { core: coreSource }),
    ...(requests.length && { requests }),
    ...(navigations.length && { navigations }),
    ...(bindings.finishes.length && { finishes: bindings.finishes }),
    ...(states.length && { states }),
    ...(lists.length && { lists }),
    ...(indexLists.length && { indexLists }),
    ...(tables.length && { tables }),
    ...(trees.length && { trees }),
    ...(updates.length && { listUpdates: updates }),
    ...(forms.length && { forms }),
    ...(messages.localization && { localization: messages.localization }),
    ...(display && { resources: display.resources }),
    target, application, packages, components, imports: workspace.imports,
    sdk: {
      name: sdk, version: sdkVersion, abi, declaration, references,
      jsxImportSource: sdk, jsxRuntime: sdk + "/jsx-runtime", jsxDeclaration, jsxFiles,
    },
  } as const
  const verify = async () => {
    if (apiImport && (!sources?.consumer?.installation?.files || sources.consumer.status !== "checked")) {
      return new ApiError(location(apiImport), "无法核实本端 API 的实际安装、消费工程或调用来源").diagnostic
    }
    const changed = await messages.verify() ?? await display?.verify() ?? await checkedSdk.verify() ?? await verifyCore?.()
    if (!changed && apiImport && !await installation?.verify?.()) {
      return new ApiError(location(apiImport), "本端 API 安装在分析期间发生变化，请重新分析").diagnostic
    }
    return changed
  }
  return { client, verify, sources, palette: checkedSdk.palette, installation, imageInput: display?.imageInput,
    actionError: duplicate ?? unhandled }
}

// 在当前快照的 TypeScript 诊断通过后使用。只核入口与可达依赖，不生成 API 计划。
export type ClientSource = Omit<ClientFacts, "revision">
type ClientCheck = {
  installation: ClientInstallation | undefined
  sources: SourceFacts | undefined
  client: ClientSource
  imageInput: (() => ImageInput) | undefined
  palette: string
  verify: () => Promise<Diagnostic | undefined>
  diagnostics: []
} |
  { sources?: SourceFacts, client?: never, verify?: never, diagnostics: [Diagnostic, ...Diagnostic[]] }

export async function checkClient(api: API, revision: string, project: Project, root: string, entry: string,
  files?: Files, edits?: CatalogEdits): Promise<ClientCheck> {
  try {
    const result = await validate(api, revision, project, root, entry, files ?? await projectFiles(root, project), edits)
    // 依赖实际查询合同的诊断在复核安装后交付，保留独立核过的调用位置。
    const { sources, installation, actionError } = result
    if (actionError && !installation) return { diagnostics: [await result.verify() ?? actionError] }
    if (sources && installation && (actionError || installation.pages && (!installation.projection || installation.pageErrors))) {
      const changed = await result.verify()
      if (changed) return { sources: installation.projection ? invalidateConsumer(sources) : sources, diagnostics: [changed] }
      const [first, ...rest] = installation.pageErrors ?? []
      if (first) return { sources, diagnostics: [first, ...rest] }
      if (actionError) return { sources, diagnostics: [actionError] }
    }
    return { ...result, diagnostics: [] }
  } catch (error) {
    if (error instanceof ConfigurationError) return { diagnostics: [{
      code: "NUI9002", severity: "error", span: null, message: error.message,
      suggestion: "检查工程清单、配置文件和相对入口。",
    }] }
    if (error instanceof ApiError) return { diagnostics: [error.diagnostic] }
    throw error
  }
}
