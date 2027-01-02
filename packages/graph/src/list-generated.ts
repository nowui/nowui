import { isDeepStrictEqual as equal } from "node:util"
import type { ComponentSite, ListSite, SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { bindArtifact, clientInput, hash, read, type SourceBasis } from "./artifact.js"
import { list, location, record, text } from "./evidence.js"
import { matchGenerated, matchesLabel, type GeneratedQuery } from "./generated.js"
import { maxRoots, ordered, spanKey } from "./locations.js"
import { collectionReferences } from "./lists.js"

type Files = {
  plan: Uint8Array
  input: Uint8Array
  sourceMap: Uint8Array
  generated: ReadonlyMap<string, Uint8Array>
  host?: { target: "wechat"; signal: AbortSignal; clientBuild: string; list: Uint8Array }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("只读列表与本次编写、行窗口或生成位置不符")
}

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start < inner.start && inner.end < outer.end
}

export function listRead(artifact: ReturnType<typeof clientInput>, spec: Record<string, unknown>, parent?: ComponentSite) {
  const loop = artifact.component(spec, "List")
  const site = artifact.bindings(loop.span).find(b => b.kind === "clientList" && equal(b.list.span, loop.span))
  check(site?.kind === "clientList")
  return rowRead(artifact, spec, loop, site.list, parent)
}

// 固定列表、树与首显回填都按本层形参核实读取，逐项赋值另查。
function rowRead({ body, component, target, checkSpan }: ReturnType<typeof clientInput>,
  spec: Record<string, unknown>, loop: ComponentSite, item: ListSite, parent = component(body, "Page")) {
  const label = record(spec.text)
  const display = component(label, "Text")
  const { span, itemsSpan, sourceSpan, rowKey, keySpan, callbackSpan, rowSpan } = item
  check(equal({ span, itemsSpan, sourceSpan, rowKey, keySpan, callbackSpan, rowSpan }, {
    span: spec.span, itemsSpan: spec.itemsSpan, sourceSpan: spec.sourceSpan, rowKey: spec.rowKey,
    keySpan: spec.keySpan, callbackSpan: spec.callbackSpan, rowSpan: spec.rowSpan,
  }))
  const array = location(spec.arraySpan), expression = location(label.expressionSpan)
  const receiver = location(label.receiverSpan), field = location(label.fieldSpan)
  checkSpan(array)
  check(parent.children.some(c => c.kind === "element" && equal(c.span, span)) &&
    (equal(itemsSpan, sourceSpan) ? equal(sourceSpan, array) : equal(target(itemsSpan)?.span, sourceSpan)) &&
    ordered(rowSpan, display.span) && display.span.end === callbackSpan.end &&
    display.children.some(c => c.kind === "expression" && inside(c.span, expression)) &&
    ordered(receiver, field) && equal(expression, { ...receiver, end: field.end }) &&
    equal(target(receiver)?.span, rowSpan))
  return { parent, loop, display, item, array, expression, receiver, field, source: target(field) }
}

function fixedPage({ origin, plan, page, body, bindings }: ReturnType<typeof clientInput>) {
  const owner = bindings(location(page.declaration))
  check(plan.destination === undefined && plan.pushTarget === undefined && page.parameter === undefined &&
    !list(body.texts).length && body.state === undefined && body.show === undefined && body.showList === undefined &&
    body.layout === undefined && body.button === undefined && body.reference === undefined && body.image === undefined &&
    owner.some(b => b.kind === "clientRoute" && equal(b.route, origin.initialRoute)) &&
    owner.some(b => b.kind === "clientPage" && equal(b.page.span, page.span) && equal(b.page.setupSpan, page.setupSpan)))
}

// 生成文件与原生页块共用同一组已选位置。逐行只返回来源，不带键值和正文。
export function listSources(artifact: ReturnType<typeof clientInput>) {
  fixedPage(artifact)
  return fixedList(artifact, record(artifact.body.list))
}

function fixedList(artifact: ReturnType<typeof clientInput>, spec: Record<string, unknown>,
  section?: { parent: ComponentSite; graph: SourceGraph; fields: ReturnType<typeof assignments>; emptyTypeSpan?: SourceSpan }) {
  const { loop, item, array, expression, field, source } = listRead(artifact, spec, section?.parent)
  const { declarations, rowKey, keySpan, itemsSpan } = item
  const empty = section?.emptyTypeSpan
  const rows = empty ? [] : list(spec.rows).map(record)
  const name = text(spec.textField)
  check(source && name !== rowKey && (source.name === name || /^["']/u.test(source.name)))
  const typed = section && !inside(array, declarations[0]!)
  if (empty) {
    artifact.checkSpan(empty)
    check(typed && spec.rows === undefined && ordered(item.sourceSpan, empty, array, loop.span))
  } else check(rows.length > 0 && rows.length <= 509)
  if (typed) {
    // 显式类型只有一处声明，即使此段无行也要核实原读取。行内赋值再按各自原位批查。
    check(declarations.length === 1 && ordered(item.sourceSpan, array, loop.span) &&
      collectionReferences.get(section.graph)?.get(spanKey(field)) === source.id)
  } else {
    // 同形字面量的属性引用由前端解析到首项。逐行位置仍取各自原列。
    check(rows.length === declarations.length && equal(source.span, rows[0]?.textFieldSpan))
  }
  const keys = new Set<string>()
  let previous = array.start, bytes = 0
  const items = rows.map((row, i) => {
    const item = location(row.span), key = location(row.keyFieldSpan), value = location(row.keySpan)
    const column = location(row.textFieldSpan), literal = location(row.textSpan)
    check(typeof row.key === "string" && row.key.length && row.key.isWellFormed() && !keys.has(row.key) &&
      typeof row.text === "string" && row.text.isWellFormed() &&
      inside(array, item) && previous < item.start &&
      [key, value, column, literal].every(s => inside(item, s)) &&
      (ordered(key, value, column, literal) || ordered(column, literal, key, value)))
    if (typed) {
      section.fields.field(key, rowKey)
      section.fields.field(column, name)
    } else check(equal(key, declarations[i]))
    keys.add(row.key)
    bytes += Buffer.byteLength(row.key) + Buffer.byteLength(row.text)
    check(bytes <= 49152)
    previous = item.end
    return { span: item, keyFieldSpan: key, keySpan: value, textFieldSpan: column, textSpan: literal }
  })
  return { tag: { kind: "list", span: loop.tagSpan }, read: { kind: "read", span: expression }, keySpan, itemsSpan, items, bytes }
}

// 索引、分段、直属列表均按编写位置关联。段值在全页唯一，行键只在本段内唯一。
export function indexListSources(artifact: ReturnType<typeof clientInput>, graph: SourceGraph, revision: string) {
  fixedPage(artifact)
  const { body, component, bindings } = artifact
  const spec = record(body.indexList), page = component(body, "Page"), owner = component(spec, "IndexList")
  const parts = list(spec.sections).map(record)
  const links = bindings(owner.span, true).filter(b => b.kind === "clientIndexSection")
  check(page.children.some(c => c.kind === "element" && equal(c.span, owner.span)) &&
    parts.length && 3 + parts.length * 2 <= 512 && parts.length === links.length &&
    parts.length === owner.children.filter(c => c.kind === "element").length)
  artifact.prepare(parts.flatMap(part => {
    const child = record(part.list), text = record(child.text)
    const positions = [part.tagSpan, child.tagSpan, child.span, text.tagSpan, text.receiverSpan, text.fieldSpan]
    if (!equal(child.itemsSpan, child.sourceSpan)) positions.push(child.itemsSpan)
    return positions.map(location)
  }))
  const values = new Set<string>()
  const fields = assignments(graph, revision)
  let nodes = 3, bytes = 0
  const sections = parts.map((part, i) => {
    const { indexSpan, section } = links[i]!
    const parent = component(part, "IndexSection"), child = record(part.list)
    check(equal(indexSpan, owner.span) && equal(section, { span: parent.span,
      valueSpan: part.valueSpan, labelSpan: part.labelSpan, listSpan: child.span }))
    const value = text(part.value), label = text(part.label)
    check(!values.has(value) && value.isWellFormed() && label.isWellFormed())
    values.add(value)
    const type = part.emptyTypeSpan === undefined ? {} : { emptyTypeSpan: location(part.emptyTypeSpan) }
    const list = fixedList(artifact, child, { parent, graph, fields, ...type })
    nodes += 2 + list.items.length
    bytes += Buffer.byteLength(value) + Buffer.byteLength(label) + list.bytes
    check(nodes <= 512 && bytes <= 49152)
    return { tag: { kind: "indexSection", span: parent.tagSpan }, list, indexSpan, section, ...type }
  })
  fields.verifyFields()
  return { tag: { kind: "indexList", span: owner.tagSpan }, span: owner.span, sections }
}

type Site = { kind: string; span: SourceSpan; readSpan?: SourceSpan }

function browserSites(sites: Site[], verify: (kind: string, index: number, fragment: string) => void, sequence = sites) {
  const files = new Map([["app/page.jsx", sequence], ["app/layout.jsx", []], ["app/base.css", []]])
  return { files, sites, complete: true, layout: false, verify }
}

function assignments(graph: SourceGraph, revision: string) {
  const pending: { span: SourceSpan; name: string }[] = []
  function verifyFields() {
    if (!pending.length) return
    const { results } = graph.query({ revision, roots: pending.map(({ span }) => ({ span })) })
    check(results.length === pending.length)
    for (const [i, result] of results.entries()) {
      // 字符串键没有独立标识符。已有普通声明时还须与这次原件相符。
      if (result.kind === "gap" && result.reason === "span-not-found") continue
      check(result.kind === "bindings")
      const [def, extra] = result.bindings.filter(b => b.kind === "declaration")
      check(!def || !extra && def.kind === "declaration" && def.declaration.name === pending[i]!.name)
    }
    pending.length = 0
  }
  function field(span: SourceSpan, name: string) {
    pending.push({ span, name })
    if (pending.length === maxRoots) verifyFields()
  }
  return { field, verifyFields }
}

// 标题和正文都可能重复。浏览器与桌面共用同一列序和逐行赋值位置。
export function tableSources(artifact: ReturnType<typeof clientInput>, graph: SourceGraph, revision: string) {
  fixedPage(artifact)
  const { body, component, bindings, target, checkSpan } = artifact
  const spec = record(body.table), parent = component(body, "Page"), grid = component(spec, "Table")
  const array = location(spec.arraySpan)
  checkSpan(array)
  // 同一处 columns 可跨查询页，须取齐本表各列，不能按标题或字段书写顺序配对。
  const bound = bindings(location(spec.columnsSpan), true)
  const table = bound.find(b => b.kind === "clientTable")?.table
  const columns = bound.filter(b => b.kind === "clientTableColumn")
  const headers = list(spec.columns).map(record), rows = list(spec.rows).map(record)
  check(table && !table.aliases && equal(table.span, grid.span) && equal(table.columnsSpan, spec.columnsSpan) &&
    equal(table.itemsSpan, spec.itemsSpan) && equal(table.sourceSpan, spec.sourceSpan) &&
    table.rowKey === spec.rowKey && equal(table.keySpan, spec.keySpan) &&
    parent.children.some(c => c.kind === "element" && equal(c.span, grid.span)) &&
    (equal(table.itemsSpan, table.sourceSpan) ? equal(table.sourceSpan, array) :
      equal(target(table.itemsSpan)?.span, table.sourceSpan) && ordered(table.sourceSpan, array, grid.span)) &&
    headers.length === columns.length && rows.length > 0 && 3 + columns.length + rows.length * (1 + columns.length) <= 512)

  // 显式行类型只有一处字段声明。实际单元格仍取同版原行赋值，不把类型声明当成首行。
  const typed = !inside(array, table.declarations[0]!)
  check(typed ? table.declarations.length === 1 && !equal(table.itemsSpan, array) : rows.length === table.declarations.length)
  const { field, verifyFields } = assignments(graph, revision)
  function assignment(sites: readonly SourceSpan[], index: number, span: SourceSpan, name: string) {
    if (!typed) return check(equal(sites[index], span))
    check(!inside(array, sites[0]!))
    field(span, name)
  }

  let bytes = 0
  const headings = headers.map((header, i) => {
    const { column, table: owner } = columns[i]!
    check(owner === table && column.colKey === header.colKey && equal(column.span, header.span) &&
      equal(column.colKeySpan, header.colKeySpan) && equal(column.titleSpan, header.titleSpan))
    const title = text(header.title)
    bytes += Buffer.byteLength(title)
    return { colKeySpan: column.colKeySpan, titleSpan: column.titleSpan, title }
  })
  const keys = new Set<string>()
  let previous = array.start
  const items = rows.map((row, i) => {
    const span = location(row.span), key = location(row.keyFieldSpan), value = location(row.keySpan)
    const cells = list(row.cells)
    check(inside(array, span) && previous < span.start && inside(span, key) && inside(span, value) &&
      ordered(key, value) && cells.length === columns.length &&
      typeof row.key === "string" && row.key.length && row.key.isWellFormed() && !keys.has(row.key))
    assignment(table.declarations, i, key, table.rowKey)
    keys.add(row.key)
    bytes += Buffer.byteLength(row.key)
    previous = span.end
    const values = cells.map((raw, j) => {
      const cell = record(raw), { column } = columns[j]!
      const field = location(cell.fieldSpan), literal = location(cell.textSpan)
      check(column.colKey === cell.field && inside(span, field) && inside(span, literal) && ordered(field, literal) &&
        typeof cell.text === "string" && cell.text.isWellFormed())
      if (cell.field === table.rowKey) check(equal(field, key) && equal(literal, value) && cell.text === row.key)
      else assignment(column.declarations, i, field, column.colKey)
      bytes += Buffer.byteLength(cell.text)
      check(bytes <= 49152)
      return { fieldSpan: field, textSpan: literal, text: cell.text }
    })
    return { span, keyFieldSpan: key, keySpan: value, cells: values }
  })
  verifyFields()
  return { tag: { kind: "table", span: grid.tagSpan }, rowKeySpan: table.keySpan, columns: headings, rows: items }
}

function tableSites(table: ReturnType<typeof tableSources>) {
  const sites: Site[] = [table.tag], values: string[] = ["table"]
  for (const column of table.columns) {
    sites.push({ kind: "column", span: column.colKeySpan }, { kind: "title", span: column.titleSpan })
    values.push("th", column.title)
  }
  for (const row of table.rows) {
    sites.push({ kind: "row", span: row.span })
    values.push("tr")
    for (const cell of row.cells) {
      sites.push({ kind: "cell", span: cell.fieldSpan }, { kind: "text", span: cell.textSpan })
      values.push("td", cell.text)
    }
  }
  return browserSites(sites, (kind, index, fragment) => {
    const value = values[index]!
    check(kind === "text" || kind === "title" ? matchesLabel(fragment, value) : fragment === value)
  })
}

export function treeSources(artifact: ReturnType<typeof clientInput>, graph: SourceGraph, revision: string) {
  fixedPage(artifact)
  const spec = record(artifact.body.tree), loop = artifact.component(spec, "Tree")
  const bound = artifact.bindings(loop.span, true)
  const tree = bound.find(b => b.kind === "clientTree")?.tree
  const nodes = bound.filter(b => b.kind === "clientTreeNode")
  const rows = list(spec.nodes).map(record)
  const label = loop.attributes.find(a => a.kind === "property" && a.name === "accessibilityLabel")
  check(tree && !tree.aliases && tree.childrenKey === spec.childrenKey && equal(tree.childrenKeySpan, spec.childrenKeySpan) &&
    equal(tree.arraySpan, spec.arraySpan) && !loop.key && loop.attributes.length === 4 &&
    label?.kind === "property" && !label.overriddenBy && !label.uncertain && equal(label.valueSpan, spec.labelSpan) &&
    rows.length === nodes.length && rows.length > 0 && rows.length <= 509)
  const { field, source, expression, array } = rowRead(artifact, spec, loop, tree)
  const original = collectionReferences.get(graph)?.get(spanKey(field))
  const name = text(spec.textField)
  check(source && name !== tree.rowKey && name !== tree.childrenKey && original === source.id &&
    (source.name === name || /^["']/u.test(source.name)))
  const typed = !inside(array, tree.declarations[0]!)
  check(typed ? ordered(tree.sourceSpan, source.span, array) :
    rows.some(n => !n.parentKeySpan && equal(n.textFieldSpan, source.span)))

  const labelText = text(spec.label)
  let bytes = Buffer.byteLength(labelText)
  const keys = new Set<string>(), fields = assignments(graph, revision)
  const items = rows.map((entry, index) => {
    const { key, text: value, textFieldSpan, textSpan, ...raw } = entry
    const { node, treeSpan } = nodes[index]!
    check(equal(treeSpan, loop.span) && equal(raw, node) &&
      typeof key === "string" && key.length && key.isWellFormed() && !keys.has(key))
    keys.add(key)
    const content = text(value)
    bytes += Buffer.byteLength(key) + Buffer.byteLength(content)
    check(bytes <= 49152)
    const { span, keyFieldSpan, keySpan, childrenFieldSpan, childrenSpan } = node
    const column = location(textFieldSpan), literal = location(textSpan)
    // 父项也包含后代。正文必须直接属于本项，可写在子数组之前或之后。
    check(inside(span, column) && inside(span, literal) && ordered(column, literal) &&
      (ordered(keySpan, column) || ordered(literal, keyFieldSpan)) &&
      (ordered(childrenSpan, column) || ordered(literal, childrenFieldSpan)))
    if (!equal(column, source.span)) fields.field(column, name)
    return { node, textFieldSpan: column, textSpan: literal, text: content }
  })
  fields.verifyFields()
  return { tag: { kind: "tree", span: loop.tagSpan }, labelSpan: label.valueSpan, label: labelText,
    readSpan: expression, items }
}

function treeSites({ tag, labelSpan, label, readSpan, items }: ReturnType<typeof treeSources>) {
  // 一个父键可被多次标出。位置只登记一次，生成顺序保留每次使用。
  const title = { kind: "label", span: labelSpan }
  const sites: Site[] = [tag, title], sequence: Site[] = [title]
  const parents = new Map<string, Site>()
  const values = new Map<Site, string>([[title, label]])
  for (const { node: { keySpan, parentKeySpan }, textSpan, text } of items) {
    const item = { kind: "node", span: keySpan }
    sites.push(item)
    sequence.push(item)
    if (parentKeySpan) {
      const at = spanKey(parentKeySpan)
      let parent = parents.get(at)
      if (!parent) {
        parent = { kind: "parent", span: parentKeySpan }
        parents.set(at, parent)
        sites.push(parent)
      }
      sequence.push(parent)
    }
    const itemText = { kind: "text", span: textSpan, readSpan }
    sites.push(itemText)
    sequence.push(itemText)
    values.set(itemText, text)
  }
  // 编号只在这份产物内核唯一性及直接父项。组件局部名由生成器决定。
  const numbers = new Map<string, string>()
  function verify(kind: string, i: number, fragment: string) {
    if (kind === "tree") return
    const site = sequence[i]!
    if (kind === "node") {
      const id = Number(fragment)
      check(Number.isInteger(id) && id >= 0 && id < items.length && String(id) === fragment && !numbers.has(fragment))
      numbers.set(fragment, spanKey(site.span))
    } else if (kind === "parent") check(numbers.get(fragment) === spanKey(site.span))
    else check(matchesLabel(fragment, values.get(site)))
  }
  const result = browserSites(sites, verify, [tag])
  result.files.set("app/Tree.jsx", sequence)
  return result
}

function listSites(artifact: ReturnType<typeof clientInput>, web: boolean) {
  const { tag, read, keySpan, itemsSpan, items } = listSources(artifact)
  const rows = list(record(artifact.body.list).rows).map(record)
  const texts = items.map(item => ({ kind: "text", span: item.textSpan }))
  // 同一个读取表达式逐行展开。仅按原序核标出的字节，不以同文或行号建立绑定。
  function literal(index: number, fragment: string) {
    const value = rows[index]!.text
    check(typeof value === "string" && !value.includes("\0") && (!web || !value.includes("\r")) &&
      fragment.startsWith('"') && fragment.endsWith('"') && JSON.parse(fragment) === value)
  }
  if (web) {
    // 容器之后每行固定为标签、字面量两个区间。
    function verify(kind: string, index: number, fragment: string) {
      if (kind === "text") literal((index - 2) / 2, fragment)
      else check(fragment === (kind === "list" ? "ol" : "li"))
    }
    return browserSites([tag, read, ...texts], verify, [tag, ...texts.flatMap(site => [read, site])])
  }
  const script = [...texts, { kind: "rowKey", span: keySpan }, { kind: "items", span: itemsSpan }]
  const paths = new Map([
    ["pages/home/index.js", script],
    ["pages/home/index.wxml", [tag, ...texts.map(() => read)]],
  ])
  for (const path of ["app.js", "app.json", "app.wxss", "pages/home/index.json"]) paths.set(path, [])
  function verify(kind: string, index: number, fragment: string) {
    if (kind === "text") literal(index, fragment)
    else if (kind === "read") check(fragment === `rows[${index - 1}].text`)
    else check(fragment === (kind === "rowKey" ? "rowsHost" : kind === "items" ? "texts" : "view"))
  }
  return { files: paths, sites: [...script, tag, read], complete: true, layout: false, verify }
}

// 两端都要求当前批准。浏览器静态展开没有行窗口，微信另核同一次宿主接线。
export function listGenerated(graph: SourceGraph, files: Files,
  current: () => (SourceBasis & { target: "browser" | "wechat"; signal: AbortSignal }) | undefined) {
  return bindArtifact(current, (basis, { signal }, query: GeneratedQuery) => {
    const { host, sourceMap, generated } = files
    const web = basis.target === "browser"
    check(hash(sourceMap) === basis.sourceMapSha256)
    const artifact = clientInput(graph, { ...basis, target: web ? "web" : "app" }, files)
    if (web) check(host === undefined)
    else check(basis.target === "wechat" && host?.target === basis.target && host.signal === signal &&
      host.clientBuild === basis.buildId && Buffer.compare(host.list, Buffer.from(JSON.stringify(artifact.body.list))) === 0)
    const sites = artifact.body.tree !== undefined ? treeSites(treeSources(artifact, graph, basis.revision))
      : artifact.body.table !== undefined ? tableSites(tableSources(artifact, graph, basis.revision)) : listSites(artifact, web)
    return matchGenerated(basis, read(sourceMap), generated, sites, query)
  }, graph)
}
