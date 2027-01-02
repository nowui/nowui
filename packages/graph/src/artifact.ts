import { createHash } from "node:crypto"
import { isDeepStrictEqual, types } from "node:util"
import type { SourceSpan } from "@nowui/compiler"
import type { Binding, SourceGraph, SourceResult } from "./index.js"
import { count, exactNumber, list, location, only, record, text } from "./evidence.js"
import { imageSites } from "./image.js"
import { maxRoots, spanKey } from "./locations.js"
import { sourceChanges } from "./source-links.js"

export type SourceBasis = {
  revision: string
  sources: readonly { file: string; length: number; sha256: string }[]
  buildId: string
  sourceMapSha256: string
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("客户端产物与受信构建或源码版本不符")
}

export function hash(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex")
}

export function read(bytes: Uint8Array) {
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  const data = record(JSON.parse(raw, exactNumber))
  check(JSON.stringify(data) === raw)
  return data
}

export type ArtifactCheck = { signal: AbortSignal; active: () => boolean }

// 对象展开、克隆和深比较都会读取属性。宿主回调结束后只核普通数据，避免取值时再换版。
export function artifactData(value: object, deep = false): boolean {
  if (types.isProxy(value) || Object.getPrototypeOf(value) !==
    (deep && Array.isArray(value) ? Array.prototype : Object.prototype)) return false
  return Reflect.ownKeys(value).every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key)!
    if (typeof key !== "string" || !("value" in field)) return false
    return !deep || field.value === null || typeof field.value !== "object" || artifactData(field.value, true)
  })
}

export function artifactBasis<B extends { signal: AbortSignal }>(original: B) {
  check(artifactData(original))
  const { signal, ...basis } = original
  check(!types.isProxy(signal) && signal instanceof AbortSignal && artifactData(basis, true))
  AbortSignal.prototype.throwIfAborted.call(signal)
  return { signal, basis }
}

// 受信宿主仅在原批准与实际安装代次仍有效时返回同一份基准。重授须重新绑定。
export function bindArtifact<B extends { signal: AbortSignal }, A extends unknown[], R>(current: () => B | undefined,
  inspect: (basis: Omit<B, "signal">, check: ArtifactCheck, ...args: A) => R, graph?: SourceGraph) {
  try {
    const original = current()
    if (!original) return
    const { signal, basis: snapshot } = artifactBasis(original)
    const basis = structuredClone(snapshot)
    let valid = true
    const active = () => {
      if (!valid) return false
      AbortSignal.prototype.throwIfAborted.call(signal)
      // 宿主复核可能同步重入，同一个读取一旦失效，外层也不能交付。
      if (current() !== original || !valid) return false
      const live = artifactBasis(original)
      return live.signal === signal && isDeepStrictEqual(live.basis, basis)
    }
    return (...args: A) => {
      try {
        const change = graph && sourceChanges.get(graph)
        const ready = graph ? () => active() && sourceChanges.get(graph) === change : active
        if (ready()) {
          const result = inspect(basis, { signal, active: ready }, ...args)
          if (ready()) return result
        }
      } catch {
        // 旧件、缺证及宿主异常均不得返回部分映射或错误原文。
      }
      valid = false
    }
  } catch {
    return
  }
}

// 宿主独立确认同一次编写修订和源码清单。编写修订与前端原件摘要是两种身份。
export function clientArtifact(graph: SourceGraph, basis: SourceBasis & { target: string }, web: boolean,
  files: { plan: Uint8Array; sourceMap: Uint8Array }) {
  check(hash(files.sourceMap) === basis.sourceMapSha256)
  const artifact = clientPlan(graph, basis, web, files.plan)
  // 普通定位只接受已支持的内容，避免把新分支或专用来源当成只有页面和容器的空页。
  const { plan } = artifact
  for (const page of web ? [plan.document, plan.destination] : [plan.root, plan.pushTarget]) {
    if (page === undefined) continue
    const item = record(page), body = record(web ? item.body : item.content)
    // 等待页和显式返回页只在同一 macOS 结果导航包内成对定位。
    if (body.finish !== undefined || item.page !== undefined && record(item.page).result !== undefined ||
      body.state !== undefined && record(body.state).routeAction !== undefined) {
      check(web && basis.target === "macOS" && "manifest" in files && plan.pushTarget === undefined)
      const home = record(plan.document), target = record(plan.destination)
      const first = record(home.body), second = record(target.body)
      check(record(first.state).routeAction !== undefined && record(home.page).result === undefined &&
        record(target.page).result !== undefined && second.finish !== undefined)
      only(body, ["span", "tagSpan", "importSpan", "texts", page === home ? "state" : "finish"])
      continue
    }
    only(body, ["span", "tagSpan", "importSpan", "texts", "layout", "button", "reference",
      "state", "dialog", "numberInput", "pickerInput", "switchInput", "choiceInput"], "客户端产物包含普通定位不支持的页面内容")
    if (body.layout && record(body.layout).kind === "wrap") {
      check(plan.destination === undefined && plan.pushTarget === undefined && !list(body.texts).length)
      only(body, ["span", "tagSpan", "importSpan", "texts", "layout"])
      const layout = record(body.layout)
      const children = list(layout.children).map(record)
      check(children.length && children.every(item => item.kind === "text"))
      artifact.prepare([location(body.tagSpan), location(layout.tagSpan),
        ...children.flatMap(node => [location(node.tagSpan), location(node.valueSpan)])])
      // 标签间的缩进也有位置。按直属元素原序配对，同文的 Text 不合并。
      const direct = (part: Record<string, unknown>, name: string) => artifact.component(part, name).children
        .filter(c => c.kind !== "text").map(c => c.kind === "element" && c.span)
      check(isDeepStrictEqual(direct(body, "Page"), [layout.span]) &&
        isDeepStrictEqual(direct(layout, "Wrap"), children.map(child => child.span)))
      for (const child of children) {
        check(isDeepStrictEqual(artifact.component(child, "Text").children, [{ kind: "text", span: child.valueSpan }]))
      }
    }
    if (body.dialog !== undefined) {
      check(web && page === plan.document &&
        (basis.target === "browser" || basis.target === "macOS" && "manifest" in files))
      only(body, ["span", "tagSpan", "importSpan", "texts", "dialog"])
    }
    if (body.numberInput !== undefined) {
      check(web ? basis.target === "browser" && page === plan.document : basis.target === "android" && page === plan.root)
    }
    if (body.pickerInput !== undefined) check(web && page === plan.document &&
      (basis.target === "browser" || basis.target === "macOS" && "manifest" in files))
    if (body.switchInput !== undefined || body.choiceInput !== undefined) {
      check(web ? page === plan.document && ["browser", "macOS", "windows", "linux"].includes(basis.target) :
        page === plan.root && ["iOS", "android", "harmonyOS"].includes(basis.target))
    }
    if (body.state !== undefined && record(body.state).form !== undefined) {
      check(web && page === plan.document &&
        (basis.target === "browser" || basis.target === "macOS" && "manifest" in files))
      only(body, ["span", "tagSpan", "importSpan", "texts", "state"])
    }
  }
  return { ...artifact, map: read(files.sourceMap) }
}

export function clientPlan(graph: SourceGraph, basis: Omit<SourceBasis, "sourceMapSha256">,
  web: boolean, bytes: Uint8Array) {
  const plan = read(bytes), origin = record(plan.origin)
  check(plan.kind === (web ? "webDocument" : "appNavigation") && plan.buildId === basis.buildId &&
    hash(JSON.stringify({ ...plan, buildId: "" })) === basis.buildId && isDeepStrictEqual(origin.sources, basis.sources))
  const lengths = new Map(basis.sources.map(s => [s.file, count(s.length)]))
  check(lengths.size === basis.sources.length)
  function checkSpan(span: SourceSpan) {
    const key = spanKey(span)
    check(span.end <= (lengths.get(span.file) ?? 0))
    return key
  }
  function referenced(rows: readonly Binding[]) {
    const refs = rows.filter(b => b.kind === "reference" || b.kind === "missing-declaration")
    if (refs.length === 1 && refs[0]?.kind === "reference") return refs[0].declaration
  }
  // 仅供本次产物核对。按原位批取首页，再取唯一引用实际指向的声明；续页仍用各自的游标。
  let prepared: Map<string, SourceResult> | undefined
  function prepare(spans: SourceSpan[]) {
    const pages = new Map<string, SourceResult>()
    function load(positions: SourceSpan[]) {
      const sites = new Map<string, SourceSpan>()
      for (const span of positions) {
        const key = checkSpan(span)
        if (!pages.has(key)) sites.set(key, span)
      }
      const entries = [...sites]
      for (let i = 0; i < entries.length; i += maxRoots) {
        const batch = entries.slice(i, i + maxRoots)
        const roots = batch.map(([, span]) => ({ span }))
        const { results } = graph.query({ revision: basis.revision, roots })
        check(results.length === batch.length)
        for (const [j, result] of results.entries()) pages.set(batch[j]![0], result)
      }
    }
    load(spans)
    const declarations = []
    for (const result of pages.values()) {
      const ref = result.kind === "bindings" && referenced(result.bindings)
      if (ref) declarations.push(ref.span)
    }
    load(declarations)
    prepared = pages
  }
  function bindings(span: SourceSpan, all = false) {
    const key = checkSpan(span)
    const query = (offset?: string) =>
      graph.query({ revision: basis.revision, roots: [{ span, ...(offset && { offset }) }] }).results[0]
    const result = prepared?.get(key) ?? query()
    if (result?.kind === "gap" && result.reason === "span-not-found") return []
    check(result?.kind === "bindings")
    if (!all || !result.nextOffset) return result.bindings
    const rows = [...result.bindings]
    let offset: string | undefined = result.nextOffset
    while (offset) {
      const next = query(offset)
      check(next?.kind === "bindings")
      rows.push(...next.bindings)
      offset = next.nextOffset
    }
    return rows
  }
  check(bindings(location(origin.entry)).some(b => b.kind === "clientEntry" &&
    b.target === (web ? "web" : "app") && b.applicationId === record(origin.application).id &&
    b.sdk.abi === record(origin.sdk).abi && isDeepStrictEqual(b.theme, origin.theme)))
  function target(at: SourceSpan) {
    const declaration = referenced(bindings(at))
    if (!declaration) return
    const defs = bindings(declaration.span).filter(b => b.kind === "declaration")
    if (defs.length === 1 && defs[0]?.kind === "declaration" && defs[0].declaration.id === declaration.id) return declaration
  }
  function component(raw: Record<string, unknown>, name: string) {
    const tag = location(raw.tagSpan)
    const hit = bindings(tag).find(b => b.kind === "clientComponent" && b.component.name === name &&
      b.component.origin.kind === "sdk" && isDeepStrictEqual(b.component.origin.importSpan, raw.importSpan) &&
      isDeepStrictEqual(b.component.tagSpan, tag) && isDeepStrictEqual(b.component.span, raw.span))
    check(hit?.kind === "clientComponent")
    return hit.component
  }
  const artifact = { plan, origin, bindings, prepare, checkSpan, target, component }
  const root = record(web ? plan.document : plan.root)
  const body = record(web ? root.body : root.content)
  const editor = ["numberInput", "pickerInput", "switchInput", "choiceInput"].find(key => body[key] !== undefined)
  if (editor) {
    check(plan.destination === undefined && plan.pushTarget === undefined)
    only(body, ["span", "tagSpan", "importSpan", "texts", editor])
  }
  if (body.table !== undefined || body.tree !== undefined) {
    check(web && plan.destination === undefined && plan.pushTarget === undefined)
    only(body, ["span", "tagSpan", "importSpan", "texts", body.tree === undefined ? "table" : "tree"])
  }
  if (body.indexList !== undefined) {
    check(!web && plan.destination === undefined && plan.pushTarget === undefined)
    only(body, ["span", "tagSpan", "importSpan", "texts", "indexList"])
  }
  if (body.image !== undefined || body.icon !== undefined || body.stack !== undefined) {
    imageSites(artifact, record(root.page), body, lengths)
  }
  return artifact
}

// 带宿主的生成物还要逐字核前端原件，再核计划中对应的单页内容。
export function clientInput(graph: SourceGraph, basis: Omit<SourceBasis, "sourceMapSha256"> & { target: "web" | "app" },
  files: {
    plan: Uint8Array
    input: Uint8Array
    originals?: ReadonlyMap<string, Uint8Array>
    pictureOriginals?: (image: Record<string, unknown>, stacked: boolean) => ReadonlyMap<string, Uint8Array>
    iconOriginals?: (icon: Record<string, unknown>) => ReadonlyMap<string, Uint8Array>
  }) {
  const web = basis.target === "web"
  const artifact = clientPlan(graph, basis, web, files.plan)
  const { plan, origin } = artifact
  const root = record(web ? plan.document : plan.root)
  const page = record(root.page), body = record(web ? root.body : root.content)
  const { compilerVersion, revision, ...source } = origin
  check((web || basis.target === "app") && text(compilerVersion) && hash(files.input) === revision)
  const input = read(files.input)
  let imageSource
  const stack = body.stack === undefined ? undefined : record(body.stack)
  if (body.image !== undefined || body.icon !== undefined || stack) {
    // 离线原件和受信取件分开。图标与普通图片不能互借宿主。
    const { originals: supplied, pictureOriginals, iconOriginals } = files
    check(body.icon === undefined ? !iconOriginals : !pictureOriginals)
    const select = iconOriginals ?? pictureOriginals
    check(typeof supplied !== "function" && (!select || !supplied))
    const image = record(body.icon === undefined ? (stack ?? body).image : body.icon), resources = record(image.resources)
    const raw = record(input.imageSource), catalog = text(raw.catalog), declaration = text(raw.declaration)
    const manifest = record(resources.catalog)
    const indexFile = location(resources.declaration).file
    const index = basis.sources.find(s => s.file === indexFile)
    check(index && declaration.length === index.length && hash(declaration) === index.sha256 &&
      catalog.length === manifest.length && hash(catalog) === manifest.sha256 &&
      hash(JSON.stringify([catalog, declaration])) === resources.digest)
    const binding = hash(JSON.stringify([record(origin.application).id, record(origin.sdk).abi, origin.sources, stack ?? image]))
    imageSource = { catalog, declaration, binding }
    const originals = select ? select(image, !!stack) : supplied
    const entries = record(JSON.parse(catalog))
    for (const entry of list(resources.entries).map(record)) {
      const file = text(entry.file), bytes = originals?.get(file)
      const member = record(entries[text(entry.name)]), at = location(entry.declaration)
      const key = location(entry.span)
      check(declaration.slice(at.start, at.end) === entry.name && JSON.parse(catalog.slice(key.start, key.end)) === entry.name &&
        member.kind === entry.kind && file === "src/resources/" + text(member.file) && member.sha256 === entry.sha256 &&
        bytes && bytes.byteLength === entry.byteLength && hash(bytes) === entry.sha256)
      // 按清单的实际属性顺序核原位，等宽高也不能互借位置。
      const fields = Object.keys(member).filter(k => k === "width" || k === "height" || k === "directional")
      check(fields.length === 3)
      let end = key.end
      for (const name of fields) {
        const span = location(entry[name + "Span"])
        check(end < span.start && member[name] === entry[name] &&
          JSON.parse(catalog.slice(span.start, span.end)) === entry[name])
        end = span.end
      }
    }
  }
  check(isDeepStrictEqual(input, { kind: "client", target: basis.target, ...source,
    ...(imageSource && { imageSource }),
    page: { ...page, path: web ? root.address : root.route, root: body } }))
  return { ...artifact, page, body }
}

// 目标页可以直接读取形参属性，也可以解构后引用局部声明。更正引用后逐处重核。
export function parameterRead({ bindings, target }: ReturnType<typeof clientArtifact>,
  page: Record<string, unknown>, reference: Record<string, unknown>) {
  const parameter = record(page.parameter), property = location(parameter.span)
  const binding = location(parameter.bindingSpan), field = location(reference.fieldSpan)
  const span = location(reference.expressionSpan), owner = location(page.declaration)
  const same = (a: SourceSpan, b: SourceSpan) => spanKey(a) === spanKey(b)
  const inside = (a: SourceSpan, b: SourceSpan) => a.file === b.file && a.start < b.start && b.end < a.end
  const declared = bindings(property).find(b => b.kind === "clientPage" && same(b.page.declaration, owner))
  if (declared?.kind !== "clientPage" || !inside(declared.page.setupSpan, binding)) return
  const param = declared.page.route?.params.find(p => p.name === parameter.name && same(p.span, property))
  if (!param) return
  // 属性位置覆盖整项。普通引用必须指向本项起点的声明，转义时核原标记。
  const readsParam = (ref: ReturnType<typeof target>) => ref && ref.name === (param.rawName ?? param.name) &&
    ref.span.file === property.file && ref.span.start === property.start && ref.span.end <= property.end

  const use = target(field)
  if (!use) return
  const aliases = declared.page.parameterBindings
  if (parameter.destructureSpan !== undefined) {
    const pattern = location(parameter.destructureSpan)
    if (reference.receiverSpan !== undefined || !inside(pattern, binding) ||
      !same(span, field) || !same(use.span, binding)) return
    // 显式解构即使同名也有独立的原键引用。简写和未记录此项的旧事实只核局部读取。
    if (aliases) {
      const pair = aliases.find(a => same(a.bindingSpan, binding))
      if (!pair || !inside(pattern, pair.keySpan) || !readsParam(target(pair.keySpan))) return
    }
    return { direct: true as const }
  }
  if (aliases) return
  const receiver = location(reference.receiverSpan)
  const source = target(receiver)
  if (source && same(source.span, binding) && receiver.file === span.file && receiver.start === span.start &&
    receiver.end <= field.start && field.file === span.file && field.end === span.end && readsParam(use))
    return { direct: false as const, field }
}

// 状态的读取和更新必须分别指向同一次解构的两个绑定。
export function stateBinding({ plan, bindings, checkSpan, target, component }: ReturnType<typeof clientPlan>,
  page: Record<string, unknown>, body: Record<string, unknown>, state: Record<string, unknown>) {
  check(!list(body.texts).length && body.list === undefined && body.showList === undefined && body.layout === undefined &&
    body.button === undefined && body.reference === undefined && page.parameter === undefined &&
    plan.pushTarget === undefined)
  if (state.routeAction === undefined) check(plan.destination === undefined)
  else check(plan.destination !== undefined && body.state === state)
  const same = (a: SourceSpan, b: unknown) => spanKey(a) === spanKey(location(b))
  const site = (kind: string, at: unknown) => {
    const span = location(at)
    checkSpan(span)
    return { kind, span }
  }
  const init = site("state", state.span), initial = site("initial", state.initialSpan)
  const owner = location(page.declaration), pageSites = bindings(owner)
  check(pageSites.some(b => b.kind === "clientRoute" && b.route.name === "initialRoute" &&
    same(b.route.declaration, owner)))
  check(pageSites.some(b => b.kind === "clientPage" && same(b.page.declaration, owner) &&
    same(b.page.setupSpan, page.setupSpan) && same(b.page.span, page.span)))
  const sdk = location(state.importSpan)
  check(sdk.file === init.span.file && bindings(sdk).some(b => b.kind === "clientSdk"))
  check(bindings(init.span).some(b => b.kind === "clientState" && same(b.state.owner, owner) &&
    same(b.state.span, init.span) && same(b.state.initialSpan, initial.span) && b.state.bindings.length === 2 &&
    same(b.state.bindings[0]!, state.bindingSpan) && same(b.state.bindings[1]!, state.setterSpan)))
  function bound(use: SourceSpan, binding: unknown) {
    const declaration = target(use)
    return !!declaration && same(declaration.span, binding) && bindings(use).some(b =>
      b.kind === "clientState" && b.binding && same(b.state.span, init.span) && same(b.binding, binding))
  }
  const parent = component(body, "Page")
  check(parent.span.file === init.span.file && init.span.end <= parent.span.start)
  const elements = parent.children.filter(c => c.kind === "element")
  return { init, initial, elements, component, bound, same, site }
}

export function stateRead(artifact: ReturnType<typeof clientPlan>, page: Record<string, unknown>,
  body: Record<string, unknown>, state: Record<string, unknown>, textIndex: 0 | 1 = 0) {
  const binding = stateBinding(artifact, page, body, state)
  const { elements, component, bound, same, site } = binding
  const label = record(state.text)
  const read = site("read", label.expressionSpan)
  function setter(event: SourceSpan, update: Record<string, unknown>, argument: SourceSpan) {
    const call = location(update.span), write = site("update", update.setterSpan)
    check(call.file === event.file && call.file === write.span.file && call.file === argument.file &&
      event.start < call.start && call.end === event.end && call.start === write.span.start &&
      write.span.end < argument.start && argument.end < call.end)
    return write
  }

  const display = component(label, "Text")
  check(elements[textIndex] && same(elements[textIndex].span, display.span))
  check(display.children.some(c => c.kind === "expression" && c.span.file === read.span.file &&
    c.span.start < read.span.start && read.span.end < c.span.end))
  return { ...binding, read, readBound: bound(read.span, state.bindingSpan), setter }
}

// 设置值只沿已核更新调用定位。
export function stateSources(artifact: ReturnType<typeof clientArtifact>,
  page: Record<string, unknown>, body: Record<string, unknown>) {
  const state = record(body.state), button = record(state.button), update = record(button.update)
  check(state.input === undefined)
  const { init, initial, read, readBound, elements, component, bound, same, site, setter } = stateRead(artifact, page, body, state)
  const control = component(button, "Button")
  check(button.navigation === undefined && elements.length === 2 && same(elements[1]!.span, control.span))
  const event = site("event", button.handlerSpan), caption = site("text", button.valueSpan)
  const value = site("value", update.valueSpan), write = setter(event.span, update, value.span)
  check(control.children.some(c => c.kind === "text" && same(c.span, caption.span)) &&
    control.attributes.some(a => a.kind === "property" && a.name === "onClick" && !a.uncertain && !a.overriddenBy &&
      same(a.span, button.clickSpan) && same(a.valueSpan, event.span)))
  return { init, initial, read, tag: site("button", button.tagSpan), caption, event, write, value,
    readBound, writeBound: bound(write.span, state.setterSpan) }
}

// 两类产物沿同一棵已核布局树按前序定位。容器指标签，文本指原正文。
export function visitLayout(raw: unknown,
  add: (kind: string, source: unknown, node: Record<string, unknown>) => void, root = true) {
  const node = record(raw)
  if (node.kind === "text") return add("text", node.valueSpan, node)
  check(node.kind === "row" || node.kind === "column" || node.kind === "expanded" || root && node.kind === "wrap")
  add(node.kind, node.tagSpan, node)
  for (const child of list(node.children)) visitLayout(child, add, false)
}
