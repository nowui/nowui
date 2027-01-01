import { isUtf8 } from "node:buffer"
import type { SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { clientArtifact, hash, visitLayout, type SourceBasis } from "./artifact.js"
import { moduleFile } from "./assembly.js"
import { count, list, location, only, record, text } from "./evidence.js"
import { spanKey } from "./locations.js"

type Basis = SourceBasis & { target: "browser" | "wechat" }
type Site = { kind: string; span: SourceSpan; field?: SourceSpan }
type Position = { path: string; start: number; end: number }
const templates = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "next.config.mjs"])

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("生成位置与本端实际文件或源码用途不符")
}

type Artifact = ReturnType<typeof clientArtifact>

// 状态的读取和更新必须分别指向同一次解构的两个绑定。设置值只沿已核更新调用定位。
function stateSources({ plan, bindings, checkSpan }: Artifact, web: boolean,
  page: Record<string, unknown>, body: Record<string, unknown>) {
  check(!list(body.texts).length && body.layout === undefined && body.button === undefined &&
    body.reference === undefined && page.parameter === undefined && plan.destination === undefined && plan.pushTarget === undefined)
  const state = record(body.state), label = record(state.text), button = record(state.button)
  check(button.navigation === undefined)
  const update = record(button.update)
  const same = (a: SourceSpan, b: unknown) => spanKey(a) === spanKey(location(b))
  const site = (kind: string, at: unknown): Site => {
    const span = location(at)
    checkSpan(span)
    return { kind, span }
  }
  const init = site("state", state.span), initial = site("initial", state.initialSpan)
  const read = site("read", label.expressionSpan), event = site("event", button.handlerSpan)
  const write = site("update", update.setterSpan), value = site("value", update.valueSpan)
  const caption = site("text", button.valueSpan)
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
  for (const [use, binding] of [[read, state.bindingSpan], [write, state.setterSpan]] as const) {
    const refs = bindings(use.span)
    check(refs.some(b => b.kind === "reference" && same(b.declaration.span, binding)) &&
      refs.some(b => b.kind === "clientState" && b.binding && same(b.state.span, init.span) && same(b.binding, binding)))
  }

  function component(raw: Record<string, unknown>, name: string) {
    const tag = location(raw.tagSpan)
    const hit = bindings(tag).find(b => b.kind === "clientComponent" && b.component.name === name &&
      b.component.origin.kind === "sdk" && same(b.component.origin.importSpan, raw.importSpan) &&
      same(b.component.tagSpan, tag) && same(b.component.span, raw.span))
    check(hit?.kind === "clientComponent")
    return hit.component
  }
  const parent = component(body, "Page"), display = component(label, "Text"), control = component(button, "Button")
  const elements = parent.children.filter(c => c.kind === "element")
  check(parent.span.file === init.span.file && init.span.end <= parent.span.start && elements.length === 2 &&
    same(elements[0]!.span, display.span) && same(elements[1]!.span, control.span))
  check(display.children.some(c => c.kind === "expression" && c.span.file === read.span.file &&
    c.span.start < read.span.start && read.span.end < c.span.end))
  check(control.children.some(c => c.kind === "text" && same(c.span, caption.span)) &&
    control.attributes.some(a => a.kind === "property" && a.name === "onClick" && !a.uncertain && !a.overriddenBy &&
      same(a.span, button.clickSpan) && same(a.valueSpan, event.span)))
  const call = location(update.span)
  check(call.file === event.span.file && call.file === write.span.file && call.file === value.span.file &&
    event.span.start < call.start && call.end === event.span.end && call.start === write.span.start &&
    write.span.end < value.span.start && value.span.end < call.end)
  const files = new Map<string, Site[]>()
  if (web) files.set("app/Action.jsx", [init, initial, event, write, value, read, event, caption])
  else {
    files.set("pages/home/index.js", [init, initial, caption, event, value, write])
    files.set("pages/home/index.wxml", [read, event, caption])
  }
  return { sites: [init, initial, read, event, write, value, caption], files, layout: false }
}

// 事件位置仍在组件中，不代表更正后的引用仍指向原处理函数。
function navigationEvent({ bindings, checkSpan }: Artifact, button: Record<string, unknown>, call: SourceSpan): Site {
  const span = location(button.handlerSpan), sites = bindings(span)
  check(sites.some(b => b.kind === "clientComponent" && b.component.origin.kind === "sdk" &&
    b.component.name === "Button" && spanKey(b.component.tagSpan) === spanKey(location(button.tagSpan)) &&
    b.component.attributes.some(a => a.kind === "property" && a.name === "onClick" && !a.overriddenBy &&
      !a.uncertain && spanKey(a.span) === spanKey(location(button.clickSpan)) && spanKey(a.valueSpan) === spanKey(span))))
  if (button.named === undefined) {
    check(call.file === span.file && span.start <= call.start && call.end <= span.end)
  } else {
    const named = record(button.named)
    const action = location(named.actionSpan), name = location(named.actionNameSpan)
    checkSpan(action)
    check(action.file === span.file && action.file === name.file && action.file === call.file &&
      action.start <= name.start && name.end <= call.start && call.end <= action.end && action.end <= span.start)
    const declarations = bindings(name).filter(b => b.kind === "declaration")
    const refs = sites.filter(b => b.kind === "reference" || b.kind === "missing-declaration")
    check(declarations.length === 1 && declarations[0]?.kind === "declaration" &&
      refs.length === 1 && refs[0]?.kind === "reference" && refs[0].declaration.id === declarations[0].declaration.id)
  }
  return { kind: "event", span }
}

// 只登记受检 IR 和同版图共同支持的来源。一次事件可同时出现在方法和模板绑定中。
function sources(artifact: Artifact, web: boolean) {
  const { plan, bindings } = artifact
  const root = record(web ? plan.document : plan.root)
  const body = record(web ? root.body : root.content)
  if (body.state !== undefined) return stateSources(artifact, web, record(root.page), body)
  const result: Site[] = []
  function component(kind: string, source: unknown, node: Record<string, unknown>, name: string) {
    const span = location(source)
    check(bindings(span).some(b => b.kind === "clientComponent" && b.component.origin.kind === "sdk" &&
      b.component.name === name && spanKey(b.component.tagSpan) === spanKey(location(node.tagSpan)) &&
      (!body.layout || spanKey(b.component.origin.importSpan) === spanKey(location(node.importSpan)) &&
        spanKey(b.component.span) === spanKey(location(node.span)))))
    result.push({ kind, span })
  }
  if (body.layout) {
    check(!list(body.texts).length && !body.button)
    visitLayout(body.layout, (kind, source, node) => {
      component(kind, source, node, kind[0]!.toUpperCase() + kind.slice(1))
    })
  }
  for (const raw of list(body.texts)) {
    const node = record(raw)
    component("text", node.valueSpan, node, "Text")
  }
  if (body.button) {
    const button = record(body.button), nav = record(button.navigation), arg = record(nav.parameter)
    const target = record(web ? plan.destination : plan.pushTarget), page = record(target.page)
    const reference = record(record(web ? target.body : target.content).reference)
    component("text", button.valueSpan, button, "Button")
    const call = location(nav.span), declaration = location(page.declaration)
    result.push(navigationEvent(artifact, button, call))
    // 目标声明可以原地不动，仍须核实本次路由路径。
    const path = location(page.pathSpan)
    check(bindings(path).some(b => b.kind === "clientPage" && b.page.route &&
      spanKey(b.page.declaration) === spanKey(declaration) && spanKey(b.page.route.pathSpan) === spanKey(path)))
    for (const [kind, span] of [["navigation", call], ["argument", location(arg.span)],
      ["value", location(arg.valueSpan)], ["parameter", location(record(page.parameter).span)]] as const) {
      check(bindings(span).some(b => b.kind === "clientNavigation" &&
        spanKey(b.navigation.span) === spanKey(call) && spanKey(b.navigation.target) === spanKey(declaration)))
      result.push({ kind, span })
    }
    const span = location(reference.expressionSpan), field = location(reference.fieldSpan)
    const direct = bindings(span).some(b => b.kind === "reference")
    check(direct || bindings(field).some(b => b.kind === "reference"))
    result.push({ kind: "read", span, ...(!direct && { field }) })
  }
  check(result.length)
  return { sites: result, layout: !!body.layout, files: undefined }
}

/** 宿主传入已独立核验的映射摘要和本次完整生成文件。只定位生成源码，不证明打包或运行。 */
export function locateGenerated(graph: SourceGraph, basis: Basis,
  files: { plan: Uint8Array; sourceMap: Uint8Array; generated: ReadonlyMap<string, Uint8Array> },
  query: { path: string; offset: number } | { span: SourceSpan }) {
  const web = basis.target === "browser"
  const artifact = clientArtifact(graph, basis, web, files)
  const { map } = artifact
  only(map, ["buildId", "target", "files"])
  check((web || basis.target === "wechat") && map.target === basis.target && map.buildId === basis.buildId)
  const { sites, layout, files: stateFiles } = sources(artifact, web)
  const known = new Map(sites.map(site => [site.kind + ":" + spanKey(site.span), site]))
  const texts = sites.filter(site => site.kind === "text")
  // 布局视图保留整个前序序列。微信另有一份按同一顺序写入的正文数据。
  const sequences = layout ? new Set(web ? [sites] : [sites, texts]) : undefined
  const seen = new Set<Site>(), paths = new Set<string>()
  const hits: (Position & Site)[] = []
  const source = "span" in query && spanKey(query.span)
  for (const raw of list(map.files)) {
    const file = record(raw)
    only(file, ["path", "sha256", "sites"])
    const path = moduleFile("package.json", text(file.path))
    const bytes = files.generated.get(path)
    check(!paths.has(path) && bytes && hash(bytes) === file.sha256 && isUtf8(bytes))
    paths.add(path)
    const entries = list(file.sites)
    if (templates.has(path)) check(web && !entries.length)
    let sequence: Site[] | undefined
    if (stateFiles && entries.length) {
      sequence = stateFiles.get(path)
      check(sequence && sequence.length === entries.length)
      stateFiles.delete(path)
    } else if (sequences && entries.length) {
      sequence = record(entries[0]).kind === "text" ? texts : sites
      check(sequences.delete(sequence) && entries.length === sequence.length)
    }
    let end = 0, index = 0
    for (const entry of entries) {
      const item = record(entry)
      only(item, ["kind", "span", "start", "end"])
      only(record(item.span), ["file", "start", "end"])
      const site = known.get(text(item.kind) + ":" + spanKey(location(item.span)))
      check(site && site.kind === item.kind)
      if (sequence) check(site === sequence[index++])
      else if (site.kind === "text") check(site === texts[index++])
      const start = count(item.start)
      check(end <= start)
      end = count(item.end)
      // 文件已核 UTF-8，两个边界都不能落在续字节上。
      check(start < end && end <= bytes.length &&
        (bytes[start]! & 0xc0) !== 0x80 && (end === bytes.length || (bytes[end]! & 0xc0) !== 0x80))
      seen.add(site)
      if ("path" in query ? path === query.path && start <= query.offset && query.offset < end
        : spanKey(site.span) === source) hits.push({ ...site, path, start, end })
    }
    check(sequence || !index || index === texts.length)
  }
  check(!stateFiles?.size && !sequences?.size && paths.size === files.generated.size && seen.size === sites.length)
  if (web) for (const path of templates) check(paths.has(path))
  if ("path" in query) check(paths.has(query.path) && count(query.offset) <= files.generated.get(query.path)!.length)
  return hits
}
