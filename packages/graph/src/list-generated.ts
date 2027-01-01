import { isDeepStrictEqual as equal } from "node:util"
import type { SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { bindArtifact, clientInput, hash, read, type SourceBasis } from "./artifact.js"
import { list, location, record, text } from "./evidence.js"
import { matchGenerated, matchesLabel, type GeneratedQuery } from "./generated.js"
import { maxRoots, ordered } from "./locations.js"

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

// 固定数组与首显回填共用本次 List 的组件、行参数和原字段引用。逐行原件由各自来源核查。
export function listRead({ body, component, bindings, target, checkSpan }: ReturnType<typeof clientInput>,
  spec: Record<string, unknown>) {
  const label = record(spec.text)
  const parent = component(body, "Page"), loop = component(spec, "List"), display = component(label, "Text")
  const site = bindings(loop.span).find(b => b.kind === "clientList" && equal(b.list.span, loop.span))
  check(site?.kind === "clientList")
  const { span, itemsSpan, sourceSpan, rowKey, keySpan, callbackSpan, rowSpan } = site.list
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
  return { parent, loop, display, item: site.list, array, expression, receiver, field, source: target(field) }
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
  const spec = record(artifact.body.list)
  const { loop, item, array, expression, source } = listRead(artifact, spec)
  const { declarations, rowKey, keySpan, itemsSpan } = item
  const rows = list(spec.rows).map(record)
  check(rows.length > 0 && rows.length === declarations.length && rows.length <= 509 && text(spec.textField) !== rowKey)
  // 同形字面量的属性引用由本版前端解析到首项。它只证明读取绑定，逐行位置仍取各自原列。
  check(source && equal(source.span, rows[0]?.textFieldSpan) &&
    (source.name === spec.textField || /^["']/u.test(source.name)))
  const keys = new Set<string>()
  let previous = array.start, bytes = 0
  const items = rows.map((row, i) => {
    const item = location(row.span), key = location(row.keyFieldSpan), value = location(row.keySpan)
    const column = location(row.textFieldSpan), literal = location(row.textSpan)
    check(typeof row.key === "string" && row.key.length && row.key.isWellFormed() && !keys.has(row.key) &&
      typeof row.text === "string" && row.text.isWellFormed() &&
      inside(array, item) && previous < item.start && equal(key, declarations[i]) &&
      [key, value, column, literal].every(s => inside(item, s)) &&
      (ordered(key, value, column, literal) || ordered(column, literal, key, value)))
    keys.add(row.key)
    bytes += Buffer.byteLength(row.key) + Buffer.byteLength(row.text)
    check(bytes <= 49152)
    previous = item.end
    return { span: item, keyFieldSpan: key, keySpan: value, textFieldSpan: column, textSpan: literal }
  })
  return { tag: { kind: "list", span: loop.tagSpan }, read: { kind: "read", span: expression }, keySpan, itemsSpan, items }
}

type Site = { kind: string; span: SourceSpan }

function browserSites(sites: Site[], verify: (kind: string, index: number, fragment: string) => void, sequence = sites) {
  const files = new Map([["app/page.jsx", sequence], ["app/layout.jsx", []], ["app/base.css", []]])
  return { files, sites, complete: true, layout: false, verify }
}

function tableSites(artifact: ReturnType<typeof clientInput>, graph: SourceGraph, revision: string) {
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
    headers.length === columns.length && rows.length > 0)

  // 显式行类型只有一处字段声明。实际单元格仍取同版原行赋值，不把类型声明当成首行。
  const typed = !inside(array, table.declarations[0]!)
  check(typed ? table.declarations.length === 1 && !equal(table.itemsSpan, array) : rows.length === table.declarations.length)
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
  function assignment(sites: readonly SourceSpan[], index: number, span: SourceSpan, name: string) {
    if (!typed) return check(equal(sites[index], span))
    check(!inside(array, sites[0]!))
    pending.push({ span, name })
    if (pending.length === maxRoots) verifyFields()
  }

  const sites: Site[] = [], values: string[] = []
  function mark(kind: string, span: SourceSpan, value: unknown) {
    check(typeof value === "string")
    sites.push({ kind, span })
    values.push(value)
  }
  mark("table", grid.tagSpan, "table")
  for (const [i, header] of headers.entries()) {
    const { column, table: owner } = columns[i]!
    check(owner === table && column.colKey === header.colKey && equal(column.span, header.span) &&
      equal(column.colKeySpan, header.colKeySpan) && equal(column.titleSpan, header.titleSpan))
    mark("column", column.colKeySpan, "th")
    mark("title", column.titleSpan, header.title)
  }
  let previous = array.start
  for (const [i, row] of rows.entries()) {
    const span = location(row.span), key = location(row.keyFieldSpan), value = location(row.keySpan)
    const cells = list(row.cells).map(record)
    check(inside(array, span) && previous < span.start && inside(span, key) && inside(span, value) &&
      ordered(key, value) && cells.length === columns.length)
    assignment(table.declarations, i, key, table.rowKey)
    previous = span.end
    mark("row", span, "tr")
    for (const [j, cell] of cells.entries()) {
      const { column } = columns[j]!
      const field = location(cell.fieldSpan), literal = location(cell.textSpan)
      check(column.colKey === cell.field && inside(span, field) && inside(span, literal) && ordered(field, literal))
      if (cell.field === table.rowKey) check(equal(field, key) && equal(literal, value) && cell.text === row.key)
      else assignment(column.declarations, i, field, column.colKey)
      mark("cell", field, "td")
      mark("text", literal, cell.text)
    }
  }
  verifyFields()
  return browserSites(sites, (kind, index, fragment) => {
    const value = values[index]!
    check(kind === "text" || kind === "title" ? matchesLabel(fragment, value) : fragment === value)
  })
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
    const sites = artifact.body.table === undefined ? listSites(artifact, web) : tableSites(artifact, graph, basis.revision)
    return matchGenerated(basis, read(sourceMap), generated, sites, query)
  })
}
