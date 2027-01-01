import { isDeepStrictEqual as equal } from "node:util"
import type { SourceSpan } from "@nowui/compiler"
import type { SourceGraph } from "./index.js"
import { bindArtifact, clientInput, hash, read, type SourceBasis } from "./artifact.js"
import { list, location, record, text } from "./evidence.js"
import { matchGenerated, type GeneratedQuery } from "./generated.js"
import { ordered } from "./locations.js"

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

// 生成文件与原生页块共用同一组已选位置。逐行只返回来源，不带键值和正文。
export function listSources(artifact: ReturnType<typeof clientInput>) {
  const { origin, plan, page, body, bindings, checkSpan } = artifact
  const spec = record(body.list)
  const owner = bindings(location(page.declaration))
  check(plan.destination === undefined && plan.pushTarget === undefined && page.parameter === undefined &&
    !list(body.texts).length && body.state === undefined && body.show === undefined && body.showList === undefined &&
    body.layout === undefined && body.button === undefined && body.reference === undefined && body.image === undefined &&
    owner.some(b => b.kind === "clientRoute" && equal(b.route, origin.initialRoute)) &&
    owner.some(b => b.kind === "clientPage" && equal(b.page.span, page.span) && equal(b.page.setupSpan, page.setupSpan)))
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
    const paths = new Map([
      ["app/page.jsx", [tag, ...texts.flatMap(site => [read, site])]],
      ["app/layout.jsx", []], ["app/base.css", []],
    ])
    // 容器之后每行固定为标签、字面量两个区间。
    function verify(kind: string, index: number, fragment: string) {
      if (kind === "text") literal((index - 2) / 2, fragment)
      else check(fragment === (kind === "list" ? "ol" : "li"))
    }
    return { files: paths, sites: [tag, read, ...texts], complete: true, layout: false, verify }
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
    return matchGenerated(basis, read(sourceMap), generated, listSites(artifact, web), query)
  })
}
