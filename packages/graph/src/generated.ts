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

// 只登记受检 IR 和同版图共同支持的来源。一次事件可同时出现在方法和模板绑定中。
function sources({ plan, bindings }: ReturnType<typeof clientArtifact>, web: boolean) {
  const root = record(web ? plan.document : plan.root)
  const body = record(web ? root.body : root.content)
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
    component("event", button.handlerSpan, button, "Button")
    const call = location(nav.span), declaration = location(page.declaration)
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
  return { sites: result, layout: !!body.layout }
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
  const { sites, layout } = sources(artifact, web)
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
    if (sequences && entries.length) {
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
  check(!sequences?.size && paths.size === files.generated.size && seen.size === sites.length)
  if (web) for (const path of templates) check(paths.has(path))
  if ("path" in query) check(paths.has(query.path) && count(query.offset) <= files.generated.get(query.path)!.length)
  return hits
}
