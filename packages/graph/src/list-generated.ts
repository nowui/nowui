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
  host: { target: "wechat"; signal: AbortSignal; clientBuild: string; list: Uint8Array }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("只读列表与本次编写、行窗口或生成位置不符")
}

function inside(outer: SourceSpan, inner: SourceSpan) {
  return outer.file === inner.file && outer.start < inner.start && inner.end < outer.end
}

function listSites({ origin, plan, page, body, bindings, component, target, checkSpan }: ReturnType<typeof clientInput>) {
  const spec = record(body.list), label = record(spec.text)
  const owner = bindings(location(page.declaration))
  check(plan.pushTarget === undefined && page.parameter === undefined && !list(body.texts).length &&
    body.state === undefined && body.show === undefined && body.layout === undefined && body.button === undefined &&
    body.reference === undefined && owner.some(b => b.kind === "clientRoute" && equal(b.route, origin.initialRoute)) &&
    owner.some(b => b.kind === "clientPage" && equal(b.page.span, page.span) && equal(b.page.setupSpan, page.setupSpan)))
  const parent = component(body, "Page"), loop = component(spec, "List"), display = component(label, "Text")
  const site = bindings(loop.span).find(b => b.kind === "clientList" && equal(b.list.span, loop.span))
  check(site?.kind === "clientList")
  const { span, itemsSpan, sourceSpan, rowKey, keySpan, callbackSpan, rowSpan, declarations } = site.list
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
  const rows = list(spec.rows).map(record)
  check(rows.length === declarations.length && rows.length <= 509 && text(spec.textField) !== rowKey)
  // 同形字面量的属性引用由本版前端解析到首项。它只证明读取绑定，逐行位置仍取各自原列。
  const source = target(field)
  check(source && equal(source.span, rows[0]?.textFieldSpan) &&
    (source.name === spec.textField || /^["']/u.test(source.name)))
  let previous = array.start
  const texts = rows.map((row, i) => {
    const item = location(row.span), key = location(row.keyFieldSpan), value = location(row.keySpan)
    const column = location(row.textFieldSpan), literal = location(row.textSpan)
    check(typeof row.text === "string" && inside(array, item) && previous < item.start && equal(key, declarations[i]) &&
      [key, value, column, literal].every(s => inside(item, s)) &&
      (ordered(key, value, column, literal) || ordered(column, literal, key, value)))
    previous = item.end
    return { kind: "text", span: literal }
  })
  const read = { kind: "read", span: expression }
  const script = [...texts, { kind: "rowKey", span: keySpan }, { kind: "items", span: itemsSpan }]
  const tag = { kind: "list", span: loop.tagSpan }
  const paths = new Map([
    ["pages/home/index.js", script],
    ["pages/home/index.wxml", [tag, ...texts.map(() => read)]],
  ])
  for (const path of ["app.js", "app.json", "app.wxss", "pages/home/index.json"]) paths.set(path, [])
  // 先按映射及原项次序核准用途，再核标出的字节。正文相同也不能互换来源。
  function verify(kind: string, index: number, fragment: string) {
    if (kind === "text") check(fragment.startsWith('"') && fragment.endsWith('"') && JSON.parse(fragment) === rows[index]!.text)
    else if (kind === "read") check(fragment === `rows[${index - 1}].text`)
    else check(fragment === (kind === "rowKey" ? "rowsHost" : kind === "items" ? "texts" : "view"))
  }
  return { files: paths, sites: [...script, tag, read], complete: true, layout: false, verify }
}

// 宿主独立核准当次物理页、实装与预算。这里仅交付已核准位置，不交付行内容或确认状态。
export function listGenerated(graph: SourceGraph, files: Files,
  current: () => (SourceBasis & { target: "wechat"; signal: AbortSignal }) | undefined) {
  return bindArtifact(current, (basis, signal, query: GeneratedQuery) => {
    const { host, sourceMap, generated } = files
    check(basis.target === "wechat" && host.target === basis.target && host.signal === signal &&
      host.clientBuild === basis.buildId && hash(sourceMap) === basis.sourceMapSha256)
    const artifact = clientInput(graph, { ...basis, target: "app" }, files)
    check(Buffer.compare(host.list, Buffer.from(JSON.stringify(artifact.body.list))) === 0)
    return matchGenerated(basis, read(sourceMap), generated, listSites(artifact), query)
  })
}
