import { bindArtifact, clientArtifact, clientInput, hash, parameterRead, read, stateSources, visitLayout, type SourceBasis } from "./artifact.js"
import { isDeepStrictEqual } from "node:util"
import type { SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { count, list, location, record, text } from "./evidence.js"
import { spanKey } from "./locations.js"
import { sourceChanges } from "./source-links.js"
import { imageInput, type ImageApproval, type ImageFiles } from "./image-generated.js"
import { indexListSources, listSources, tableSources, treeSources } from "./list-generated.js"
import {
  choiceSources, dialogSources, formSources, inputSources, numberSources, pickerSources, switchSources,
} from "./generated.js"

type Target = "macOS" | "windows" | "linux" | "iOS" | "android" | "harmonyOS"
type Site = { kind: string; span: SourceSpan }
type Snapshot = SourceBasis & { target: Target; manifestSha256: string }
type Files = { plan: Uint8Array; manifest: Uint8Array; sourceMap: Uint8Array }
type Failure = { page: number; reference?: number | null; reason: string }
type ListSources = ReturnType<typeof listSources>
type TableSources = ReturnType<typeof tableSources>
type TreeSources = ReturnType<typeof treeSources>
type IndexSources = ReturnType<typeof indexListSources>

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

function checkedManifest(basis: Snapshot, bytes: Uint8Array) {
  check(hash(bytes) === basis.manifestSha256)
  const manifest = read(bytes)
  check((desktop(basis.target) || ["iOS", "android", "harmonyOS"].includes(basis.target)) &&
    manifest.target === basis.target && manifest.version === 1 && manifest.entry === 1 &&
    manifest.buildId === basis.buildId)
  return manifest
}

/** 受信宿主将同一次拒绝与已独立核验的安装、产物及源码快照一起传入。
 * 不读取页块、执行编译或判断批准。编写修订与前端原件摘要是两种身份。 */
export function locateNativeFailure(graph: SourceGraph, basis: Snapshot, files: Files, failure: Failure) {
  const change = sourceChanges.get(graph)
  const manifest = checkedManifest(basis, files.manifest)
  const result = locate(clientArtifact(graph, basis, desktop(basis.target), files), basis, manifest, failure)
  check(sourceChanges.get(graph) === change)
  return result
}

// 集合另核本次输入和有效安装。引用只定位已核页块的源码，不是行键或显示记录。
export function nativeListFailure(graph: SourceGraph, files: Files & { input: Uint8Array },
  current: () => (Snapshot & { signal: AbortSignal }) | undefined) {
  return bindArtifact(current, (basis, _guard, failure: Failure) => {
    const manifest = checkedManifest(basis, files.manifest)
    check(hash(files.sourceMap) === basis.sourceMapSha256)
    const target = desktop(basis.target) ? "web" : "app"
    const input = clientInput(graph, { ...basis, target }, files)
    const collection = input.body.tree !== undefined ? { tree: treeSources(input, graph, basis.revision) }
      : input.body.table !== undefined ? { table: tableSources(input, graph, basis.revision) }
      : { list: input.body.indexList === undefined ? listSources(input) : indexListSources(input, graph, basis.revision) }
    return locate({ ...input, map: read(files.sourceMap) }, basis, manifest, failure, collection)
  }, graph)
}

// 只有受信宿主确认目标能力、归档、当前作用域与原件许可时才提供票据。
// 页块所需能力和拒绝原因都不能证明安装、解码或回退已发生。
export function nativeImageFailure(graph: SourceGraph, files: Files & ImageFiles & { host: { target: Target } },
  current: () => (Snapshot & { signal: AbortSignal; approval: ImageApproval<Target> }) | undefined) {
  return bindArtifact(current, (basis, guard, failure: Failure) => {
    const manifest = checkedManifest(basis, files.manifest)
    const stacked = record(manifest.required).stack === true
    check(!("usage" in basis.approval) && files.host.target === basis.target && isDeepStrictEqual(manifest.required,
      { content: true, text: stacked, button: false, disabled: false, loading: false,
        navigate: false, parameter: false, image: true, ...(stacked && { stack: true }) }))
    const { input, image } = imageInput(graph, files, basis, guard, desktop(basis.target), stacked)
    return locate({ ...input, map: read(files.sourceMap) }, basis, manifest, failure, { image })
  }, graph)
}

type IconApproval = Omit<ImageApproval<Target>, "source" | "fallback"> & {
  installation: number
  manifestSha256: string
  usage: {
    kind: "monochromeBoundary"
    reference: number
    source: ImageApproval["source"] & { reference: number; byteLength: number }
    access: { kind: "decorative"; reference: number } | { kind: "label"; reference: number; value: string }
  }
}

// 宿主独立核准单色用途、当前安装及预算。定位不能证明实际绘制、取色或镜像。
export function nativeIconFailure(graph: SourceGraph, files: Files & ImageFiles & {
  host: { target: Target; installation: number; usage: "monochromeBoundary" }
}, current: () => (Snapshot & { signal: AbortSignal; approval: IconApproval }) | undefined) {
  return bindArtifact(current, (basis, guard, failure: Failure) => {
    const { approval } = basis, { host } = files
    const manifest = checkedManifest(basis, files.manifest)
    check(approval.target === basis.target && approval.buildId === basis.buildId &&
      approval.manifestSha256 === basis.manifestSha256 && hash(files.sourceMap) === basis.sourceMapSha256 &&
      count(approval.installation) > 0 && count(approval.generation) > 0 &&
      /^[a-f0-9]{64}$/.test(text(approval.archiveSha256)) && !("source" in approval) && !("fallback" in approval) &&
      isDeepStrictEqual(manifest.required, { content: true, text: false, button: false, disabled: false,
        loading: false, navigate: false, parameter: false, icon: true }))
    const map = read(files.sourceMap)
    check(map.manifestSha256 === basis.manifestSha256)
    function live() {
      check(guard.active() && files.host === host && host.signal === guard.signal &&
        host.target === basis.target && host.installation === approval.installation &&
        host.generation === approval.generation && host.archiveSha256 === approval.archiveSha256 &&
        host.usage === "monochromeBoundary" && !("fallback" in host) && guard.active())
    }
    const target = desktop(basis.target) ? "web" : "app"
    const input = clientInput(graph, { ...basis, target }, {
      plan: files.plan, input: files.input,
      iconOriginals(icon) {
        const entries = list(record(icon.resources).entries)
        check(entries.length === 1)
        const { name, file, sha256, width, height, directional, byteLength } = record(entries[0])
        // 页和内容占前两个引用。先核准原调用、原件及辅助语义的完整用途，再取唯一的 source。
        const access = icon.decorative !== undefined ? { kind: "decorative", reference: 5 } :
          { kind: "label", reference: 5, value: record(icon.accessibilityLabel).value }
        check(isDeepStrictEqual(approval.usage, { kind: "monochromeBoundary", reference: 3,
          source: { reference: 4, name, file, sha256, width, height, directional, byteLength }, access }))
        live()
        const bytes = host.source
        live()
        return new Map([[text(file), bytes]])
      }
    })
    const result = locate({ ...input, map }, basis, manifest, failure, { icon: record(input.body.icon) })
    live()
    return result
  }, graph)
}

function imageRows(image: Record<string, unknown>, icon: boolean): Site[] {
  const rows = [{ kind: icon ? "icon" : "image", span: location(image.tagSpan) }]
  for (const kind of icon ? ["source"] : ["source", "fallback", "width", "height"]) {
    if (kind === "fallback" && image.fallback === undefined) continue
    const item = record(image[kind]), size = kind === "width" || kind === "height"
    if (size) check(count(item.value) > 0)
    rows.push({ kind, span: location(size ? item.valueSpan : item.span) })
  }
  if (image.decorative !== undefined) rows.push({ kind: "decorative", span: location(image.decorative) })
  else {
    const label = record(image.accessibilityLabel)
    text(label.value)
    rows.push({ kind: "accessibilityLabel", span: location(label.valueSpan) })
  }
  return rows
}

// 固定表只占一页。按同一次分配的引用保留命中项的关联，不把键值、标题或正文交给查询方。
function tableRows(rows: Site[], table: TableSources, reference: Failure["reference"]) {
  let selected
  rows.push(table.tag)
  for (const column of table.columns) {
    if (rows.push({ kind: "tableColumn", span: column.colKeySpan }) === reference) {
      selected = { direct: true, titleSpan: column.titleSpan }
    }
  }
  for (const { span, keyFieldSpan, keySpan, cells } of table.rows) {
    if (rows.push({ kind: "tableRow", span }) === reference) {
      selected = { direct: false, rowKeySpan: table.rowKeySpan, keyFieldSpan, keySpan }
    }
    for (const [i, cell] of cells.entries()) {
      if (rows.push({ kind: "tableCell", span: cell.textSpan }) === reference) {
        const { colKeySpan, titleSpan } = table.columns[i]!
        selected = { direct: false, rowSpan: span, keySpan, colKeySpan, titleSpan, fieldSpan: cell.fieldSpan }
      }
    }
  }
  return selected
}

// 直接父键已按原项和子数组核过。桌面只沿这些原键位置核深度，不使用浏览器的临时编号。
function treeRows(rows: Site[], tree: TreeSources, reference: Failure["reference"]) {
  check(!tree.label.includes("\0"))
  let selected
  if (rows.push(tree.tag) === reference) selected = { direct: true, labelSpan: tree.labelSpan }
  const ancestors: string[] = []
  for (const { node, text, textFieldSpan, textSpan } of tree.items) {
    const parent = node.parentKeySpan && spanKey(node.parentKeySpan)
    while (ancestors.length && ancestors.at(-1) !== parent) ancestors.pop()
    check(ancestors.at(-1) === parent && ancestors.length + 3 <= 16 && !text.includes("\0"))
    ancestors.push(spanKey(node.keySpan))
    if (rows.push({ kind: "treeNode", span: node.keySpan }) === reference) {
      const { span: nodeSpan, keyFieldSpan, childrenFieldSpan, childrenSpan, parentKeySpan } = node
      selected = { direct: true, nodeSpan, keyFieldSpan, childrenFieldSpan, childrenSpan,
        ...(parentKeySpan && { parentKeySpan }), textFieldSpan, textSpan, readSpan: tree.readSpan }
    }
  }
  return selected
}

function locate(artifact: ReturnType<typeof clientArtifact>, basis: Snapshot, manifest: Record<string, unknown>,
  failure: Failure, special?: { list: ListSources | IndexSources } | { table: TableSources } | { tree: TreeSources } |
    { image: Record<string, unknown> } | { icon: Record<string, unknown> }) {
  const { reference } = failure
  const collection = special && "list" in special ? special.list : undefined
  const icon = special && "icon" in special ? special.icon : undefined
  const image = special && "image" in special ? special.image : icon
  const web = desktop(basis.target)
  const { plan, origin, map, bindings, checkSpan } = artifact
  check(map.manifestSha256 === basis.manifestSha256 && manifest.sdkAbi === record(origin.sdk).abi &&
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
    const group = body.choiceInput !== undefined ? choiceSources(artifact, source, body) : undefined
    const picker = body.pickerInput !== undefined ? pickerSources(artifact, source, body) : undefined
    const editor = body.numberInput !== undefined ? numberSources(artifact, source, body, record(body.numberInput))
      : body.switchInput !== undefined ? switchSources(artifact, source, body) : picker ?? group
    const rawState = body.state === undefined ? undefined : record(body.state)
    const state = rawState?.form !== undefined ? formSources(artifact, source, body, rawState)
      : rawState?.input !== undefined ? inputSources(artifact, source, body, rawState)
      : rawState && stateSources(artifact, source, body)
    const rows = sites(source, body)
    const ranges: { firstRow: number; list: ListSources; part?: IndexSources["sections"][number] }[] = []
    const wrap = body.layout && record(body.layout).kind === "wrap"
    if (special || editor || body.dialog !== undefined || wrap || state && "input" in state) {
      const size = count(entry.bytes)
      check(size > 0 && size <= 65536 && /^[0-9a-f]{64}$/u.test(text(entry.sha256)))
    }
    let selected
    if (special && ("table" in special || "tree" in special)) {
      const kind = "tree" in special ? "tree" : "table"
      check(web && isDeepStrictEqual(manifest.required, { content: true, text: true, button: false, disabled: false,
        loading: false, navigate: false, parameter: false, [kind]: true }))
      selected = "tree" in special ? treeRows(rows, special.tree, reference) : tableRows(rows, special.table, reference)
    } else if (image) {
      const stack = body.stack === undefined ? undefined : record(body.stack)
      if (stack) rows.push({ kind: "stack", span: location(stack.tagSpan) })
      rows.push(...imageRows(image, !!icon))
      if (stack) rows.push({ kind: "text", span: location(record(stack.text).valueSpan) })
    } else if (collection) {
      const indexed = "sections" in collection
      check(!indexed || basis.target === "iOS")
      check(isDeepStrictEqual(manifest.required, { content: true, text: true, button: false, disabled: false,
        loading: false, navigate: false, parameter: false, list: true, ...(indexed && { indexList: true }) }))
      function append(list: ListSources, part?: IndexSources["sections"][number]) {
        if (part) rows.push(part.tag)
        ranges.push({ firstRow: rows.push(list.tag), list, ...(part && { part }) })
        for (const { span } of list.items) rows.push({ kind: "listRow", span })
      }
      if (indexed) {
        rows.push(collection.tag)
        for (const part of collection.sections) append(part.list, part)
      } else append(collection)
    } else if (body.dialog !== undefined) {
      check(isDeepStrictEqual(manifest.required, { content: true, text: true, button: true, disabled: false,
        loading: false, navigate: false, parameter: false, state: true, dialog: true }))
      const d = dialogSources(artifact, source, body)
      // 同文可共用页内字节，但五个来源分别计费。决定只标实际属性右值。
      check([...d.words.values()].reduce((n, word) => n + Buffer.byteLength(word), 0) <= 49152)
      rows.push(...d.states, d.tag, d.caption, d.event, ...d.trigger, d.read, d.panel, d.visible, d.title, d.message,
        d.yes.handler, ...d.confirm, d.no.handler, ...d.cancel)
    } else if (editor) {
      const kind = picker ? "pickerInput" : group ? "choiceInput"
        : body.switchInput !== undefined ? "switchInput" : "numberInput"
      if (picker) {
        const state = record(body.pickerInput)
        // 同文也要按两次实际用途计费。
        check(Buffer.byteLength(text(state.initial)) + Buffer.byteLength(text(record(state.input).label)) <= 49152)
      }
      const { disabled } = editor
      check(isDeepStrictEqual(manifest.required, { content: true, text: false, button: false, disabled: !!disabled,
        loading: false, navigate: false, parameter: false, state: true, [kind]: true }))
      rows.push(editor.init, editor.initial, { kind, span: editor.input.span }, editor.field, editor.label, editor.event)
      if (disabled) rows.push(disabled)
      if (group) {
        check(rows.length + group.choices.length <= 512)
        for (const { span } of group.choices) rows.push({ kind: "choiceOption", span })
      }
    } else if (state && "form" in state) {
      const { submitter: action, branches } = state
      check(isDeepStrictEqual(manifest.required, { content: true, text: true, button: !!action, disabled: false,
        loading: false, navigate: false, parameter: false, state: true,
        ...(branches ? { switchInput: true, switchForm: true } : { input: true, textForm: true }),
        ...(action && { column: true }) }))
      // 页块为表单的 onSubmit 和草稿字段各保留一次引用。按钮只提供显式提交的原位。
      rows.push(state.init, state.initial, state.form, state.fieldName, state.fieldInitial, state.event,
        state.parameter, state.write, state.receiver, state.argument)
      for (const { source } of branches ?? []) rows.push(source)
      if (action) rows.push(action.column)
      rows.push(state.item, state.draftField, state.label, branches ? { kind: "switchInput", span: state.input.span } : state.input)
      if (action) rows.push(action.button, action.type, action.caption)
      rows.push(state.read)
    } else if (state) {
      const input = "input" in state
      check(isDeepStrictEqual(manifest.required, { content: true, text: true, button: !input, disabled: false,
        loading: false, navigate: false, parameter: false, state: true, ...(input && { input: true }) }))
      rows.push(state.init, state.initial)
      if (input) {
        // 两次 read 分属输入框和回显。引用顺序取自页块，与 JSX 属性的排列无关。
        rows.push(state.input, state.field, state.label, state.event, state.parameter, state.write, state.argument, state.read)
      } else {
        rows.push(state.read, state.tag, state.caption, state.event, state.write, state.value)
      }
    } else if (wrap) {
      check(isDeepStrictEqual(manifest.required, { content: true, text: true, button: false, disabled: false,
        loading: false, navigate: false, parameter: false, wrap: true }))
    } else if (manifest.required !== undefined) {
      const required = record(manifest.required)
      check(required.state === undefined && required.input === undefined && required.list === undefined &&
        required.table === undefined && required.tree === undefined && required.indexList === undefined &&
        required.image === undefined && required.icon === undefined && required.numberInput === undefined &&
        required.pickerInput === undefined &&
        required.switchInput === undefined && required.choiceInput === undefined && required.textForm === undefined &&
        required.switchForm === undefined && required.dialog === undefined &&
        required.wrap === undefined && required.stack === undefined)
    }
    check(entry.route === (web ? item.address : item.route) && isDeepStrictEqual(rows, mappings[i]))
    const refs = list(entry.references)
    check(refs.length === rows.length && refs.every(r => r === next++))
    for (const { span } of rows) checkSpan(span)
    return { refs, rows, body, source, state: editor ?? state, literalSpan: picker?.literal.span, group, ranges, selected }
  })
  const reason = text(failure.reason)
  check(["Manifest", "Installation", "Digest", "Version", "Target", "Size", "Budget", "Encoding",
    "Instruction", "Capability", "Reference", "Navigation", "Options"].includes(reason))
  const page = index[count(failure.page)]
  check(page)
  if (reference == null) return { scope: "unknown" as const, reason }
  const indexInPage = page.refs.indexOf(count(reference))
  const site = page.rows[indexInPage]
  check(site)
  if (page.selected) return { scope: "site" as const, reason, ...site, ...page.selected }
  if (site.kind === "choiceOption") {
    // 页末各项按原数组排列。初值另按键关联，未选中的项没有对应初值位置。
    const { group } = page
    check(group)
    const firstOption = page.rows.length - group.choices.length
    const item = group.choices[indexInPage - firstOption]
    check(item)
    const initialSpan = group.selected.get(item.key)
    return { scope: "site" as const, reason, ...site, direct: false, keySpan: item.keySpan,
      labelSpan: item.labelSpan, ...(initialSpan && { initialSpan }) }
  }
  if (image && (site.kind === "source" || site.kind === "fallback")) {
    const use = record(image[site.kind])
    const hits = bindings(site.span).filter(b => b.kind === "clientResourceUse" && b.attribute === site.kind)
    const hit = hits[0]
    check(hits.length === 1 && hit?.kind === "clientResourceUse")
    const { declaration, span, widthSpan, heightSpan, directionalSpan } = hit.resource
    return { scope: "site" as const, reason, ...site, direct: true, memberSpan: location(use.memberSpan),
      declaration, catalogSpan: span, widthSpan, heightSpan, directionalSpan }
  }
  if (collection && site.kind === "indexList" && "sections" in collection) {
    return { scope: "site" as const, reason, ...site, direct: true, indexSpan: collection.span }
  }
  if (collection && (site.kind === "indexSection" || site.kind === "list" || site.kind === "listRow")) {
    // 按本次引用所在段定位。同一个数组可在多段使用，空段只有段头和列表。
    const range = page.ranges.find(r => indexInPage < r.firstRow + r.list.items.length)
    check(range)
    const { part, list, firstRow } = range
    const owner = part ? { indexSpan: part.indexSpan, section: part.section,
      ...(part.emptyTypeSpan && { emptyTypeSpan: part.emptyTypeSpan }) } : {}
    if (site.kind !== "listRow") return { scope: "site" as const, reason, ...site, direct: true, ...owner }
    const row = list.items[indexInPage - firstRow]
    check(row)
    return { scope: "site" as const, reason, kind: site.kind, direct: false, ...owner, ...row,
      rowKeySpan: list.keySpan, readSpan: list.read.span }
  }
  // 输入链已按控件逐处核过引用。按钮的常量只在 IR 中，读写各自核实。
  if (page.body.dialog !== undefined) {
    if (site.kind === "page") return { scope: "page" as const, reason, ...site, direct: true }
    return { scope: "site" as const, reason, ...site, direct: site.kind !== "value" }
  }
  if (page.state) {
    if (site.kind === "page") return { scope: "page" as const, reason, ...site, direct: true }
    if (site.kind === "initial" && page.literalSpan) {
      return { scope: "site" as const, reason, ...site, direct: true, literalSpan: page.literalSpan }
    }
    const direct = "input" in page.state || (site.kind !== "value" && (site.kind !== "read" || page.state.readBound) &&
      (site.kind !== "update" || page.state.writeBound))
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
        if (image && site.kind !== "content" && site.kind !== "stack" && site.kind !== "text") {
          return b.component.name === (icon ? "Icon" : "Image") && isDeepStrictEqual(b.component.span, image.span)
        }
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
