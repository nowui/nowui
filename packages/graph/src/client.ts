import { isDeepStrictEqual } from "node:util"
import type { ClientFacts, CoreParseSite, ConsumerCall, ConsumerFacts, Declaration, ListUpdateSite, SourceSpan } from "@nowui/compiler"
import { requestSites, type MatchOrigin, type RequestBinding } from "./requests.js"
import { consumerCalls, withoutAssignments } from "./consumer.js"
import { componentSite, type ComponentBinding } from "./components.js"
import { catalogSites, type CatalogBinding } from "./localization.js"
import { resourceSites, type ResourceBinding } from "./resources.js"
import { formSites, type FormBinding } from "./forms.js"
import { stateSites, type StateBinding } from "./states.js"
import { pageSites, type PageBinding } from "./pages.js"
import { collectionSites, type CollectionBinding } from "./lists.js"
import { moduleFile } from "./assembly.js"
import { flag, permanentId, text } from "./evidence.js"
import { ordered, spanKey } from "./locations.js"

type Context = {
  applicationId: string
  entry: SourceSpan
  target: ClientFacts["target"]
  sdk: Omit<ClientFacts["sdk"], "references" | "jsxFiles">
}
export type ClientBinding = Context & (
  | { kind: "clientCoreParse"; digest: string; parse: CoreParseSite }
  | { kind: "clientCall"; call: ConsumerCall }
  | { kind: "clientAssignment"; span: SourceSpan; assignment: NonNullable<ConsumerCall["assignments"]>[number] }
  | { kind: "clientListUpdate"; update: ListUpdateSite }
  | RequestBinding
  | StateBinding
  | PageBinding
  | CollectionBinding
  | FormBinding
  | ResourceBinding
  | CatalogBinding
  | (ComponentBinding & { theme?: ClientFacts["theme"] })
  | { kind: "clientEntry"; theme: ClientFacts["theme"] }
  | { kind: "clientRoute"; route: ClientFacts["routes"][number] }
  | { kind: "clientImport"; site: ClientFacts["imports"][number] }
  | { kind: "clientSdk"; consumerId: string; span: SourceSpan; reexport: boolean }
)

function copy({ file, start, end }: SourceSpan) {
  return Object.freeze({ file, start, end })
}

function check(value: unknown): asserts value {
  if (!value) throw new Error("客户端来源与本次入口、依赖或声明不符")
}

// 安装依据仅在同次调用对象上核对，不随源码查询交付。
const singleCallInstallations = new WeakMap<ConsumerCall, NonNullable<ConsumerFacts["installation"]>>()

export function singleCallInstalled(call: ConsumerCall, expected: NonNullable<ConsumerFacts["installation"]>) {
  return isDeepStrictEqual(singleCallInstallations.get(call), expected)
}

// 只有编译器掌握实际解析及声明字节。这里按同一快照核对关联，不按包名猜测类型或运行状态。
export function clientSites(client: ClientFacts, revision: string, checked: (file: string) => boolean,
  resolve: (span: SourceSpan) => Declaration | undefined, uses: (id: string) => readonly SourceSpan[],
  reference: (span: SourceSpan) => Declaration | null | undefined,
  currentBinding: (span: SourceSpan, required?: boolean) => boolean, correcting: boolean,
  matches: MatchOrigin, consumer: ConsumerFacts | undefined, changed: ReadonlySet<string>) {
  function uniqueReference(span: SourceSpan, target?: string) {
    const ref = reference(span)
    return !!ref && (target === undefined || ref.id === target)
  }
  const { target, entry, application, sdk } = client
  check(client.revision === revision && (target === "web" || target === "app") &&
    entry.file === "src/main.tsx" && application.manifest === "package.json")
  check(sdk.name === "@nowui/" + target && sdk.jsxImportSource === sdk.name &&
    sdk.jsxRuntime === sdk.name + "/jsx-runtime" && typeof sdk.abi === "string" && /^[a-f0-9]{64}$/.test(sdk.abi) &&
    sdk.declaration !== sdk.jsxDeclaration && sdk.references.length)
  for (const path of [sdk.declaration, sdk.jsxDeclaration]) {
    check(moduleFile("package.json", path).endsWith(".d.ts"))
  }
  const context = { applicationId: application.id, entry: copy(entry), target, sdk: Object.freeze({
    name: sdk.name, version: text(sdk.version), abi: sdk.abi, declaration: sdk.declaration,
    jsxImportSource: sdk.jsxImportSource, jsxRuntime: sdk.jsxRuntime, jsxDeclaration: sdk.jsxDeclaration,
  }) }
  const sites = new Map<string, ClientBinding[]>()
  function add(span: SourceSpan, site: ClientBinding) {
    const key = spanKey(span)
    check(checked(span.file))
    const rows = sites.get(key) ?? []
    check(!rows.length || site.kind === "clientRoute" && spanKey(site.route.declaration) === key &&
      rows.every(row => row.kind === "clientRoute" && spanKey(row.route.declaration) === key))
    rows.push(Object.freeze(site))
    sites.set(key, rows)
  }
  const packages = new Map(client.packages.map(p => [p.id, p]))
  const root = packages.get(application.id)
  check(packages.size === client.packages.length && root?.manifest === application.manifest &&
    root.name === application.name && root.version === application.version)
  const edges = new Map<string, string[]>()
  const owners = new Map([[entry.file, application.id]])
  for (const item of client.imports) {
    const { consumerId, providerId, specifier, target: file, span, reexport } = item
    const provider = packages.get(providerId)
    check(provider && checked(file) && (!owners.has(file) || owners.get(file) === providerId))
    const consumer = packages.get(consumerId)
    check(consumer)
    const shared = moduleFile(consumer.manifest, span.file).startsWith("shared/")
    const partition = moduleFile(provider.manifest, file).split("/")[0]
    if (provider !== root) check(partition === "shared" || !shared && partition === target)
    if (consumerId === providerId) {
      check(/^\.{1,2}\//.test(specifier) && !/[\\:\p{Cc}]/u.test(specifier))
    } else {
      check(provider !== root && specifier.startsWith(provider.name + "/" + partition))
      const path = moduleFile("package.json", specifier.slice(provider.name.length + 1))
      check(path.split("/")[0] === partition)
    }
    const children = edges.get(span.file) ?? []
    children.push(file)
    edges.set(span.file, children)
    owners.set(file, providerId)
    add(span, { ...context, kind: "clientImport", site: Object.freeze({
      consumerId, providerId, specifier, target: file, reexport: flag(reexport), span: copy(span),
    }) })
  }
  for (const { consumerId, span } of client.imports) check(owners.get(span.file) === consumerId)
  // 仅接入口可达的实际导入。不能把同版但未选中的另一组文件并入本端。
  const selected = new Set([entry.file])
  for (const file of selected) for (const child of edges.get(file) ?? []) selected.add(child)
  check(selected.size === owners.size && new Set(owners.values()).size === packages.size)
  for (const p of packages.values()) check(permanentId.test(p.id))
  const jsx = new Set(sdk.jsxFiles)
  check(jsx.size === sdk.jsxFiles.length && jsx.has(entry.file))
  for (const file of jsx) check(owners.has(file))
  for (const file of selected) check(file.endsWith(".tsx") === jsx.has(file))
  for (const { consumerId, span, reexport } of sdk.references) {
    const owner = packages.get(consumerId)
    check(owner && owners.get(span.file) === consumerId &&
      !moduleFile(owner.manifest, span.file).startsWith("shared/"))
    add(span, { ...context, kind: "clientSdk", consumerId, span: copy(span), reexport: flag(reexport) })
  }
  // 同色的隐式默认与显式声明共用量化表摘要，仍各自保留本次来源。
  const { algorithm, source: algorithmSource, brand, digest, span: literal } = client.theme
  for (const hash of [algorithmSource, digest]) check(typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))
  check(typeof brand === "string" && /^#[0-9a-f]{6}$/.test(brand))
  if (literal !== undefined) {
    check(literal && literal.file === entry.file && literal.start > entry.start && literal.end < entry.end &&
      literal.end - literal.start >= 9 &&
      client.routes.every(({ span }) => literal.end <= span.start || span.end <= literal.start))
  }
  const theme = Object.freeze({ algorithm: text(algorithm), source: algorithmSource, brand, digest,
    ...(literal && { span: copy(literal) }) })
  const rootSite = { ...context, kind: "clientEntry" as const, theme }
  add(entry, rootSite)
  if (literal) add(literal, rootSite)
  // 路由位置包含属性访问，页标识符可以是别名。按原起点找出实际引用，再核它只指向这一页。
  const routeRefs = new Map<string, Map<string, SourceSpan>>()
  function refersToPage(page: Declaration, span: SourceSpan) {
    let refs = routeRefs.get(page.id)
    if (!refs) {
      refs = new Map(uses(page.id).map(ref => [ref.file + ":" + ref.start, ref]))
      routeRefs.set(page.id, refs)
    }
    const ref = refs.get(span.file + ":" + span.start)
    return !!ref && ref.end < span.end && uniqueReference(ref, page.id)
  }
  const names = new Set<string>()
  for (const { name, span, declaration } of client.routes) {
    check((name === "initialRoute" || name === "loginRoute") && !names.has(name))
    names.add(name)
    const page = resolve(declaration)
    check(page && owners.has(declaration.file) && span.file === entry.file &&
      entry.start < span.start && span.end < entry.end && refersToPage(page, span))
    const route = Object.freeze({ name, span: copy(span), declaration: copy(declaration) })
    const site = { ...context, kind: "clientRoute" as const, route }
    add(span, site)
    add(declaration, site)
  }
  check(names.has("initialRoute"))
  // 共享的导入和声明只索引使用点。跟随原标签位置查属性，不把其他组件内容带入。
  function link(key: string, binding: ClientBinding) {
    const rows = sites.get(key) ?? []
    rows.push(binding)
    sites.set(key, rows)
  }
  if (client.core !== undefined) coreSites(client.core, selected,
    span => !!resolve(span) || reference(span) !== undefined, sites, context, link)
  const detached = pageSites(client, selected, resolve, refersToPage, uniqueReference, currentBinding, correcting,
    (key, binding) => link(key, Object.freeze({ ...context, ...binding })))
  const themeSites: {
    binding: Extract<ClientBinding, { kind: "clientComponent" }>
    use: Extract<ClientBinding, { kind: "clientComponentUse" }>
  }[] = []
  const conflictingTags = new Set<string>()
  const previous = new Map<string, number>()
  for (const raw of client.components) {
    const { file, start } = raw.span
    check(jsx.has(file) && start > (previous.get(file) ?? -1))
    previous.set(file, start)
    const { origin } = raw
    const source = origin.kind === "source"
    check(source || origin.kind === "sdk")
    let references: readonly SourceSpan[] | undefined
    if (source) {
      const declaration = resolve(origin.declaration)
      check(selected.has(origin.declaration.file) && declaration?.name === raw.name)
      // 整个标签和常量右值分别核对。命名空间标签只在各个标识符上有普通引用。
      const refs = "references" in origin ? origin.references : undefined
      if (refs === undefined) {
        if (!currentBinding(raw.tagSpan)) continue
      } else {
        check(Array.isArray(refs) && refs.length && refs.every(ref => selected.has(ref.file)))
        const first = refs[0]!, tag = raw.tagSpan
        const member = first.file === tag.file && first.start === tag.start
        if (member) check(refs.length > 1 && ordered(first, refs[1]!) && refs[1]!.end === tag.end)
        else if (!currentBinding(tag, true)) continue
        if (!refs.every(ref => currentBinding(ref, true))) continue
        // 初始事实的末跳与组件声明冲突时，经过该标签的转交也不能作为请求来源。
        if (!uniqueReference(refs.at(-1)!, declaration.id)) {
          conflictingTags.add(spanKey(member ? first : tag))
          continue
        }
        references = Object.freeze(refs.map(copy))
      }
    }
    if (origin.importSpan) {
      const kind = source ? "clientImport" : "clientSdk"
      check(sites.get(spanKey(origin.importSpan))?.[0]?.kind === kind)
    } else check(source)
    const site = componentSite(raw, Object.freeze(source
      ? { kind: "source", declaration: copy(origin.declaration), ...(references && { references }),
        ...(origin.importSpan && { importSpan: copy(origin.importSpan) }) }
      : { kind: "sdk", importSpan: copy(origin.importSpan) }), selected, currentBinding)
    if (!site) continue
    const { component, locations, properties } = site
    // 只登记静态依赖。双端单色图标要求主题边界，实际用色由宿主另核。
    const input = properties.has("value") && (component.name === "Input" ||
      target === "web" && ["InputNumber", "RadioGroup", "CheckboxGroup", "DatePicker", "TimePicker"].includes(component.name))
    const toggle = target === "web" && component.name === "Switch" && properties.has("checked")
    const themed = !source && (["Page", "Text", "Button", "Icon"].includes(component.name) || input || toggle)
    const componentContext = themed ? { ...context, theme } : context
    const binding = { ...componentContext, kind: "clientComponent" as const, component }
    for (const key of locations) link(key, binding)
    const use = { ...componentContext, kind: "clientComponentUse" as const,
      name: component.name, span: component.span, tagSpan: component.tagSpan }
    if (source) link(spanKey(origin.declaration), use)
    for (const ref of references ?? []) link(spanKey(ref), use)
    if (origin.importSpan) link(spanKey(origin.importSpan), use)
    const editor = !source && target === "web" && client.forms &&
      (component.name === "Input" || component.name === "Switch")
    if (themed || editor) {
      themeSites.push({ binding, use })
    } else {
      Object.freeze(binding)
      Object.freeze(use)
    }
  }
  // 整段 JSX 也可能命中父组件的直接子项。只取本次仍在索引中的组件本身。
  function sdkComponentAt(span: SourceSpan) {
    const key = spanKey(span)
    for (const site of sites.get(key) ?? []) {
      if (site.kind === "clientComponent" && site.component.origin.kind === "sdk" &&
        spanKey(site.component.span) === key) return site.component
    }
  }
  if (client.localization !== undefined) catalogSites(client.localization, selected, resolve, uses, uniqueReference,
    (key, binding) => link(key, Object.freeze({ ...context, ...binding })))
  resourceSites(client, selected, resolve, uses, uniqueReference, currentBinding,
    (key, binding) => link(key, Object.freeze({ ...context, ...binding })))
  formSites(client, resolve, uses, uniqueReference, sdkComponentAt,
    (key, binding) => link(key, Object.freeze({ ...context, ...binding })))
  // 托管编辑器没有独立的 value 或 checked。等草稿和字段引用核完，按原组件顺序登记主题。
  for (const { binding, use } of themeSites) {
    if (!use.theme && sites.get(spanKey(use.tagSpan))?.some(row =>
      row.kind === "clientFormField" && row.field.binding?.editor === use.name &&
      spanKey(row.field.binding.editorSpan) === spanKey(use.span))) {
      binding.theme = theme
      use.theme = theme
    }
    Object.freeze(binding)
    Object.freeze(use)
    if (use.theme) {
      link(spanKey(entry), use)
      if (literal) link(spanKey(literal), use)
    }
  }
  collectionSites(client, selected, resolve, uses, uniqueReference,
    (key, binding) => link(key, Object.freeze({ ...context, ...binding })))
  stateSites(client, resolve, uses, (key, binding) => {
    if (detached.size && detached.has(spanKey(binding.state.owner))) return
    link(key, Object.freeze({ ...context, ...binding }))
  })
  // 仅定位本修订的直接调用。实际获准范围和文件内容仍由 ApiGraph 独立核实。
  if (consumer?.status === "checked" && consumer.revision === revision && consumer.installation?.files?.length) {
    check(consumer.installation.consumerProjectId === application.id)
    const calls = new Map<string, ConsumerCall>()
    for (const original of consumerCalls(consumer.calls, span => resolve(span)?.name)) {
      const call = changed.has(original.span.file) ? withoutAssignments(original) : original
      check(owners.get(call.span.file) === application.id && permanentId.test(call.operationId))
      calls.set(spanKey(call.span), call)
      if (consumer.calls.length === 1 && client.requests?.length === 1 && client.requests[0]?.origins.length === 1) {
        singleCallInstallations.set(call, consumer.installation)
      }
      const binding = Object.freeze({ ...context, kind: "clientCall" as const, call })
      for (const span of [call.span, call.requestSpan, call.operationSpan, call.inputSpan]) link(spanKey(span), binding)
      // 从原项和属性反查只给命中的赋值与调用位置，避免批量查询反复返回整组。
      for (const assignment of call.assignments ?? []) {
        const { itemSpan, nameSpan, valueSpan } = assignment
        const row = Object.freeze({ ...context, kind: "clientAssignment" as const, span: call.span, assignment })
        for (const key of new Set([itemSpan, nameSpan, valueSpan].map(spanKey))) link(key, row)
      }
    }
    const currentOrigin: MatchOrigin = !conflictingTags.size ? matches : (origin, call) =>
      !origin.handlerReferences?.some(ref => conflictingTags.has(spanKey(ref))) && matches(origin, call)
    requestSites(client, selected, calls, currentOrigin, currentBinding, detached,
      (key, binding) => link(key, Object.freeze({ ...context, ...binding })))
    if (client.listUpdates) {
      for (const { update, positions } of listUpdateSites(client.listUpdates, sites, resolve, uniqueReference)) {
        const binding = Object.freeze({ ...context, kind: "clientListUpdate" as const, update })
        for (const position of positions) link(spanKey(position), binding)
      }
    }
  }
  return sites
}

// TS 已按符号核实 Core 根和实际类型。这里只连接本端选中的文件和原导入，不从拼写推断调用。
function coreSites(core: NonNullable<ClientFacts["core"]>, selected: ReadonlySet<string>,
  hasLocal: (span: SourceSpan) => boolean, sites: ReadonlyMap<string, readonly ClientBinding[]>,
  context: Context, link: (key: string, binding: ClientBinding) => void) {
  const { digest, parses } = core
  check(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) && Array.isArray(core.parses))
  if (!parses.length) return
  const roles = new Map<string, string>()
  for (const raw of parses) {
    const { name, span, receiverSpan, methodSpan } = raw
    check(["DateOnly", "TimeOnly", "LocalDateTime", "Instant", "Decimal", "Int64"].includes(name) &&
      selected.has(span.file) && span.file === receiverSpan.file && span.start === receiverSpan.start &&
      ordered(receiverSpan, methodSpan) && methodSpan.end < span.end && raw.via.length)
    // 本地对象或常量转交有独立的普通绑定。旧的 Core 路径不能覆盖本次引用。
    if (hasLocal(receiverSpan) || hasLocal(methodSpan) || raw.via.some(hop =>
      hasLocal(hop.span) || hop.originalSpan && hasLocal(hop.originalSpan))) continue
    // 调用点独立，导入和转出可被多次共用。同一模块字符串也可提供不同类型。
    const keys = new Set<string>()
    function mark(at: SourceSpan, shared?: string) {
      const key = spanKey(at)
      check(!keys.has(key) && (!roles.has(key) || shared && roles.get(key) === shared))
      keys.add(key)
      roles.set(key, shared ?? "")
      return copy(at)
    }
    const via = raw.via.map(({ span: local, originalSpan, moduleSpan, reexport }, i) => {
      const next = raw.via[i + 1]
      check(selected.has(local.file) && (i !== 0 || local.file === span.file && !reexport))
      if (originalSpan !== undefined) check(ordered(originalSpan, local))
      if (moduleSpan !== undefined) {
        check(ordered(local, moduleSpan))
        const ref = sites.get(spanKey(moduleSpan))?.[0]
        if (next) check(ref?.kind === "clientImport" && ref.site.reexport === reexport &&
          ref.site.target === next.span.file && next.reexport)
        else check(!ref || ref.kind === "clientCoreParse")
      } else {
        check(reexport && next && !next.reexport && next.span.file === local.file)
      }
      return Object.freeze({ span: mark(local, "local:" + name), reexport: flag(reexport),
        ...(originalSpan && { originalSpan: mark(originalSpan, "original:" + name) }),
        ...(moduleSpan && { moduleSpan: mark(moduleSpan, "module:" + reexport) }) })
    })
    const parse = Object.freeze({ name, span: mark(span), receiverSpan: mark(receiverSpan),
      methodSpan: mark(methodSpan), via: Object.freeze(via) })
    const binding = Object.freeze({ ...context, kind: "clientCoreParse" as const, digest, parse })
    for (const key of keys) link(key, binding)
  }
}

// 回填沿本次编译记录的请求和状态关联。局部更正只撤下失配的回填，独立调用与列表仍可查。
function listUpdateSites(updates: readonly ListUpdateSite[], sites: ReadonlyMap<string, readonly ClientBinding[]>,
  resolve: (span: SourceSpan) => Declaration | undefined, uniqueReference: (span: SourceSpan, id: string) => boolean) {
  const seen = new Set<string>()
  const links = []
  for (const raw of updates) {
    const { querySpan, resultSpan, receiverSpan, memberSpan, callSpan, setterSpan, argumentSpan, stateSpan } = raw
    const key = spanKey(callSpan)
    check(!seen.has(key) && ordered(stateSpan, resultSpan, querySpan, callSpan) &&
      ordered(setterSpan, argumentSpan) && setterSpan.file === callSpan.file &&
      setterSpan.start === callSpan.start && argumentSpan.end < callSpan.end &&
      ordered(receiverSpan, memberSpan) && receiverSpan.file === argumentSpan.file &&
      receiverSpan.start === argumentSpan.start && receiverSpan.end < memberSpan.start &&
      memberSpan.end === argumentSpan.end)
    seen.add(key)

    const query = spanKey(querySpan)
    const paths = sites.get(query)?.filter(b => b.kind === "clientRequest")
    const path = paths?.[0]
    if (paths?.length !== 1 || !path || spanKey(path.span) !== query ||
        path.origin.kind !== "lifecycle" || path.origin.via.length) continue
    const hook = path.origin.span
    const state = sites.get(spanKey(stateSpan))?.find(b => b.kind === "clientState")?.state
    if (!state || spanKey(state.span) !== spanKey(stateSpan) || !ordered(stateSpan, hook) ||
        hook.start >= resultSpan.start || callSpan.end >= hook.end ||
        !sites.get(spanKey(state.owner))?.some(b => b.kind === "clientPage" &&
          b.page.hooks.some(h => h.name === "onShow" && spanKey(h.span) === spanKey(hook)))) continue

    // 由状态首绑定接到仍有效的列表。多处列表共享同一状态，不复制行键或推断主键资格。
    const [source, setter] = state.bindings
    if (!source || !setter || !sites.get(spanKey(source))?.some(b =>
      b.kind === "clientList" && spanKey(b.list.sourceSpan) === spanKey(source))) continue
    const result = resolve(resultSpan), write = resolve(setter)
    if (!result || !write || !uniqueReference(receiverSpan, result.id) || !uniqueReference(setterSpan, write.id)) continue

    const update = Object.freeze({ querySpan: copy(querySpan), resultSpan: copy(resultSpan),
      receiverSpan: copy(receiverSpan), memberSpan: copy(memberSpan), callSpan: copy(callSpan),
      setterSpan: copy(setterSpan), argumentSpan: copy(argumentSpan), stateSpan: copy(stateSpan) })
    links.push({ update, positions: [...Object.values(update), hook, source, setter] })
  }
  return links
}
