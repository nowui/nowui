import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { count, exactNumber, list, location, record, text } from "./evidence.js"
import { spanKey } from "./locations.js"

type Target = "macOS" | "windows" | "linux" | "iOS" | "android" | "harmonyOS"
type Site = { kind: string; span: SourceSpan }
type Snapshot = {
  revision: string
  sources: readonly { file: string; length: number; sha256: string }[]
  target: Target
  buildId: string
  manifestSha256: string
  sourceMapSha256: string
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("原生引用与受信清单、构建或源码版本不符")
}

function hash(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex")
}

function read(bytes: Uint8Array) {
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  const data = record(JSON.parse(raw, exactNumber))
  check(JSON.stringify(data) === raw)
  return data
}

// 只对照已核 IR 的来源次序。保留同名设置的每次求值，跨页目标不另占编号。
function sites(page: Record<string, unknown>, body: Record<string, unknown>) {
  const rows: Site[] = []
  function add(kind: string, raw: unknown) {
    rows.push({ kind, span: location(raw) })
  }
  function visit(raw: unknown) {
    const node = record(raw)
    if (node.kind === "text") return add("text", node.valueSpan)
    check(node.kind === "row" || node.kind === "column" || node.kind === "expanded")
    add(node.kind, node.tagSpan)
    list(node.children).forEach(visit)
  }
  add("page", page.declaration)
  add("content", body.tagSpan)
  if (body.layout) visit(body.layout)
  for (const item of list(body.texts)) add("text", record(item).valueSpan)
  if (body.button) {
    const button = record(body.button)
    add("button", button.tagSpan)
    for (const item of button.named ? list(record(button.named).attributes) : []) {
      const attr = record(item)
      for (const prop of attr.kind === "spread" ? list(attr.properties) : [attr]) {
        const { name, nameSpan } = record(prop)
        if (name === "onClick") continue
        check(name === "disabled" || name === "loading")
        add(name, nameSpan)
      }
    }
    const nav = record(button.navigation)
    add("navigation", nav.span)
    add("argument", record(nav.parameter).span)
  }
  if (body.reference) {
    add("read", record(body.reference).expressionSpan)
    add("parameter", record(page.parameter).span)
  }
  return rows
}

/** 受信宿主将同一次拒绝与已独立核验的安装、产物及源码快照一起传入。
 * 不读取页块、执行编译或判断批准。编写修订与前端原件摘要是两种身份。 */
export function locateNativeFailure(graph: SourceGraph, basis: Snapshot,
  files: { plan: Uint8Array; manifest: Uint8Array; sourceMap: Uint8Array },
  failure: { page: number; reference?: number | null; reason: string }) {
  check(hash(files.manifest) === basis.manifestSha256 && hash(files.sourceMap) === basis.sourceMapSha256)
  const plan = read(files.plan), manifest = read(files.manifest), map = read(files.sourceMap)
  const origin = record(plan.origin)
  const web = ["macOS", "windows", "linux"].includes(basis.target)
  check((web || ["iOS", "android", "harmonyOS"].includes(basis.target)) &&
    plan.kind === (web ? "webDocument" : "appNavigation") && manifest.target === basis.target &&
    manifest.version === 1 && manifest.entry === 1 && map.manifestSha256 === basis.manifestSha256 &&
    manifest.buildId === basis.buildId && plan.buildId === basis.buildId &&
    hash(JSON.stringify({ ...plan, buildId: "" })) === basis.buildId &&
    manifest.sdkAbi === record(origin.sdk).abi && manifest.theme === record(origin.theme).digest &&
    isDeepStrictEqual(origin.sources, basis.sources))
  const lengths = new Map(basis.sources.map(s => [s.file, s.length]))
  check(lengths.size === basis.sources.length)
  function bindings(span: SourceSpan) {
    const [result] = graph.query({ revision: basis.revision, roots: [{ span }] }).results
    if (result?.kind === "gap" && result.reason === "span-not-found") return []
    check(result?.kind === "bindings")
    return result.bindings
  }
  check(bindings(location(origin.entry)).some(b => b.kind === "clientEntry" &&
    b.target === (web ? "web" : "app") && b.applicationId === record(origin.application).id &&
    b.sdk.abi === manifest.sdkAbi && b.theme.digest === manifest.theme))
  const pages = web ? [plan.document, plan.destination] : [plan.root, plan.pushTarget]
  if (pages[1] === undefined) pages.pop()
  const entries = list(manifest.pages), mappings = list(map.pages)
  check(entries.length === pages.length && mappings.length === pages.length)
  let next = 1
  const index = pages.map((raw, i) => {
    const item = record(raw), entry = record(entries[i])
    const body = record(web ? item.body : item.content)
    const rows = sites(record(item.page), body)
    check(entry.route === (web ? item.address : item.route) && isDeepStrictEqual(rows, mappings[i]))
    const refs = list(entry.references)
    check(refs.length === rows.length && refs.every(r => r === next++))
    for (const { span } of rows) {
      spanKey(span)
      check(span.end <= (lengths.get(span.file) ?? 0))
    }
    return { refs, rows, body }
  })
  const reason = text(failure.reason)
  check(["Manifest", "Installation", "Digest", "Version", "Target", "Size", "Budget", "Encoding",
    "Instruction", "Capability", "Reference", "Navigation", "Options"].includes(reason))
  const page = index[count(failure.page)]
  check(page)
  if (failure.reference == null) return { scope: "unknown" as const, reason }
  const site = page.rows[page.refs.indexOf(count(failure.reference))]
  check(site)
  // 页级错误可携带页首引用，只给页面位置。完整读取表达式可能仅在 IR 中有整段位置。
  const direct = bindings(site.span).some(b => {
    switch (site.kind) {
      case "page": case "parameter": return b.kind === "clientPage"
      case "navigation": case "argument": return b.kind === "clientNavigation"
      case "read": return b.kind === "reference"
      default: {
        if (b.kind !== "clientComponent" || b.component.origin.kind !== "sdk") return false
        if (site.kind === "disabled" || site.kind === "loading") {
          return b.component.name === "Button" && b.component.attributes.some(a =>
            (a.kind === "property" ? [a] : a.properties ?? []).some(p =>
              p.name === site.kind && spanKey(p.nameSpan) === spanKey(site.span)))
        }
        return b.component.name === (site.kind === "content" ? "Page" : site.kind[0]!.toUpperCase() + site.kind.slice(1))
      }
    }
  })
  if (site.kind === "page") return { scope: "page" as const, reason, ...site, direct }
  if (!direct && site.kind === "read") {
    const field = location(record(page.body.reference).fieldSpan)
    if (bindings(field).some(b => b.kind === "reference")) {
      return { scope: "site" as const, reason, ...site, direct, field }
    }
  }
  return { scope: "site" as const, reason, ...site, direct }
}
