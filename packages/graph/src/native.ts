import { bindArtifact, clientArtifact, clientInput, hash, parameterRead, read, stateSources, visitLayout, type SourceBasis } from "./artifact.js"
import { isDeepStrictEqual } from "node:util"
import type { SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { count, list, location, record, text } from "./evidence.js"
import { spanKey } from "./locations.js"
import { listSources } from "./list-generated.js"

type Target = "macOS" | "windows" | "linux" | "iOS" | "android" | "harmonyOS"
type Site = { kind: string; span: SourceSpan }
type Snapshot = SourceBasis & { target: Target; manifestSha256: string }
type Files = { plan: Uint8Array; manifest: Uint8Array; sourceMap: Uint8Array }
type Failure = { page: number; reference?: number | null; reason: string }

function desktop(target: Target) {
  return ["macOS", "windows", "linux"].includes(target)
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("原生引用与受信清单、构建或源码版本不符")
}

// 只对照已核 IR 的来源次序。保留同名设置的每次求值，跨页目标不另占编号。
function sites(page: Record<string, unknown>, body: Record<string, unknown>) {
  const rows: Site[] = []
  function add(kind: string, raw: unknown) {
    rows.push({ kind, span: location(raw) })
  }
  add("page", page.declaration)
  add("content", body.tagSpan)
  if (body.layout) visitLayout(body.layout, add)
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
export function locateNativeFailure(graph: SourceGraph, basis: Snapshot, files: Files, failure: Failure) {
  return locate(clientArtifact(graph, basis, desktop(basis.target), files), basis, files.manifest, failure)
}

// 列表另核本次输入和有效安装。引用只定位已核页块的源码，不是行键或显示记录。
export function nativeListFailure(graph: SourceGraph, files: Files & { input: Uint8Array },
  current: () => (Snapshot & { signal: AbortSignal }) | undefined) {
  return bindArtifact(current, (basis, _signal, failure: Failure) => {
    check(hash(files.sourceMap) === basis.sourceMapSha256)
    const target = desktop(basis.target) ? "web" : "app"
    const input = clientInput(graph, { ...basis, target }, files)
    return locate({ ...input, map: read(files.sourceMap) }, basis, files.manifest, failure, listSources(input))
  })
}

function locate(artifact: ReturnType<typeof clientArtifact>, basis: Snapshot, bytes: Uint8Array,
  failure: Failure, collection?: ReturnType<typeof listSources>) {
  check(hash(bytes) === basis.manifestSha256)
  const manifest = read(bytes), web = desktop(basis.target)
  const { plan, origin, map, bindings, checkSpan } = artifact
  check((web || ["iOS", "android", "harmonyOS"].includes(basis.target)) && manifest.target === basis.target &&
    manifest.version === 1 && manifest.entry === 1 && map.manifestSha256 === basis.manifestSha256 &&
    manifest.buildId === basis.buildId && manifest.sdkAbi === record(origin.sdk).abi &&
    manifest.theme === record(origin.theme).digest)
  const pages = web ? [plan.document, plan.destination] : [plan.root, plan.pushTarget]
  if (pages[1] === undefined) pages.pop()
  const entries = list(manifest.pages), mappings = list(map.pages)
  check(entries.length === pages.length && mappings.length === pages.length)
  let next = 1
  const index = pages.map((raw, i) => {
    const item = record(raw), entry = record(entries[i])
    const body = record(web ? item.body : item.content)
    const source = record(item.page)
    const state = body.state === undefined ? undefined : stateSources(artifact, source, body)
    const rows = sites(source, body)
    let firstRow
    if (collection) {
      const size = count(entry.bytes)
      check(size > 0 && size <= 65536 && /^[0-9a-f]{64}$/u.test(text(entry.sha256)))
      check(isDeepStrictEqual(manifest.required, { content: true, text: true, button: false, disabled: false,
        loading: false, navigate: false, parameter: false, list: true }))
      firstRow = rows.push(collection.tag)
      for (const { span } of collection.items) rows.push({ kind: "listRow", span })
    } else if (state) {
      check(isDeepStrictEqual(manifest.required, { content: true, text: true, button: true, disabled: false,
        loading: false, navigate: false, parameter: false, state: true }))
      rows.push(state.init, state.initial, state.read, state.tag, state.caption, state.event, state.write, state.value)
    } else if (manifest.required !== undefined) {
      const required = record(manifest.required)
      check(required.state === undefined && required.list === undefined)
    }
    check(entry.route === (web ? item.address : item.route) && isDeepStrictEqual(rows, mappings[i]))
    const refs = list(entry.references)
    check(refs.length === rows.length && refs.every(r => r === next++))
    for (const { span } of rows) checkSpan(span)
    return { refs, rows, body, source, state, firstRow }
  })
  const reason = text(failure.reason)
  check(["Manifest", "Installation", "Digest", "Version", "Target", "Size", "Budget", "Encoding",
    "Instruction", "Capability", "Reference", "Navigation", "Options"].includes(reason))
  const page = index[count(failure.page)]
  check(page)
  if (failure.reference == null) return { scope: "unknown" as const, reason }
  const indexInPage = page.refs.indexOf(count(failure.reference))
  const site = page.rows[indexInPage]
  check(site)
  if (collection && site.kind === "listRow") {
    // 整行只在 IR 保留。各行共用读取表达式，属性声明和两个值的位置均取本行。
    check(page.firstRow !== undefined)
    const row = collection.items[indexInPage - page.firstRow]
    check(row)
    return { scope: "site" as const, reason, kind: site.kind, direct: false, ...row,
      rowKeySpan: collection.keySpan, readSpan: collection.read.span }
  }
  // 设置值只有 IR 调用内的位置。一次引用更正只影响对应的读或写，不能借另一处补证。
  if (page.state) {
    if (site.kind === "page") return { scope: "page" as const, reason, ...site, direct: true }
    const direct = site.kind !== "value" && (site.kind !== "read" || page.state.readBound) &&
      (site.kind !== "update" || page.state.writeBound)
    return { scope: "site" as const, reason, ...site, direct }
  }
  // 导航的完整读取表达式可能仅在 IR 中有整段位置。
  if (site.kind === "read") {
    const read = parameterRead(artifact, page.source, record(page.body.reference))
    return { scope: "site" as const, reason, ...site, ...(read ?? { direct: false }) }
  }
  const direct = bindings(site.span).some(b => {
    switch (site.kind) {
      case "page": case "parameter": return b.kind === "clientPage"
      case "navigation": case "argument": return b.kind === "clientNavigation"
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
  return { scope: "site" as const, reason, ...site, direct }
}
