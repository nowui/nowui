import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { clientArtifact, clientInput, clientPlan } from "../dist/artifact.js"
import { locateNativeFailure, nativeIconFailure, nativeImageFailure, nativeListFailure } from "../dist/native.js"
import { iconGenerated, imageGenerated } from "../dist/image-generated.js"
import { listGenerated } from "../dist/list-generated.js"
import { locateGenerated } from "../dist/generated.js"
import { showBatch, showGenerated, showListSources, showSources } from "../dist/show.js"
import { bindShowQuery } from "../dist/show-query.js"
import { ApiGraph, SourceGraph } from "@nowui/graph"

const field = { id: "field", name: "id", span: { file: "model.ts", start: 6, end: 8 } }
const local = { id: "local", name: "id", span: { file: "view.ts", start: 8, end: 10 } }
const read = { file: "view.ts", start: 16, end: 18 }

function withoutCursor({ offset, ...result }) {
  if (result.kind !== "gap") assert.equal(typeof offset, "string")
  return result
}

test("同名声明按身份区分，解构位置同时声明局部变量和读取字段", () => {
  const facts = {
    revision: "v1",
    declarations: [field, local],
    references: [
      { target: field.id, span: read },
      { target: field.id, span: local.span },
    ],
  }
  const graph = new SourceGraph(facts)
  const answer = graph.query({ revision: "v1", roots: [{ id: field.id }, { span: local.span }, { id: local.id }] })
  assert.deepEqual({ ...answer, results: answer.results.map(withoutCursor) }, {
    revision: "v1",
    coverage: "provided-facts",
    results: [
      { kind: "references", declaration: field, references: [local.span, read], verifiedZero: false },
      { kind: "bindings", bindings: [
        { kind: "declaration", declaration: local },
        { kind: "reference", declaration: field },
      ] },
      { kind: "references", declaration: local, references: [], verifiedZero: false },
    ],
  })
})

test("缺少目标、缺少起点和版本不符分别报告，不猜测同名绑定", () => {
  const graph = new SourceGraph({
    revision: "v1", declarations: [local], references: [{ target: field.id, span: read }],
  })
  const roots = [{ span: read }, { id: field.id }, { span: field.span }]
  assert.deepEqual(graph.query({ revision: "v1", roots }).results.map(withoutCursor), [
    { kind: "bindings", bindings: [{ kind: "missing-declaration", target: field.id }] },
    { kind: "gap", reason: "declaration-not-found" },
    { kind: "gap", reason: "span-not-found" },
  ])
  assert.deepEqual(graph.query({ revision: "v2", roots }).results,
    roots.map(() => ({ kind: "gap", reason: "revision-mismatch" })))
})

test("查询只交付定位字段，输入或上一页被修改后仍能复核同版结果", () => {
  const source = { ...field, span: { ...field.span, text: "private" }, extra: "private" }
  const use = { ...read }
  const graph = new SourceGraph({
    revision: "v1", declarations: [source], references: [{ target: field.id, span: use }],
  })
  const query = { revision: "v1", roots: [{ id: field.id }] }
  source.span.start = 0
  use.start = 0
  const [first] = graph.query(query).results
  first.references.length = 0
  assert.deepEqual(JSON.parse(JSON.stringify(graph.query(query))).results.map(withoutCursor), [
    { kind: "references", declaration: field, references: [read], verifiedZero: false },
  ])
})

test("切换版本同时撤下旧引用和旧绑定，失败或迟到的更新不能覆盖有效版", () => {
  const v1 = { revision: "v1", declarations: [field], references: [{ target: field.id, span: read }] }
  const v2 = { revision: "v2", declarations: [field], references: [] }
  const graph = new SourceGraph(v1)
  assert.throws(() => graph.update("v1", { ...v2, declarations: [field, field] }), /重复/)
  assert.equal(graph.update("v1", v2), true)
  assert.equal(graph.update("v1", { ...v1, revision: "late" }), false)
  assert.equal(graph.update("v2", { ...v1, revision: "v2" }), false)
  assert.deepEqual(graph.query({ revision: "v2", roots: [{ id: field.id }, { span: read }] }).results.map(withoutCursor), [
    { kind: "references", declaration: field, references: [], verifiedZero: false },
    { kind: "gap", reason: "span-not-found" },
  ])
})

test("限制每批起点和每页结果，按原位置继续读取", () => {
  const roots = Array.from({ length: 33 }, () => ({ id: field.id }))
  const references = roots.map((root, i) => ({
    target: root.id, span: { file: "view.ts", start: i * 3, end: i * 3 + 2 },
  }))
  const graph = new SourceGraph({ revision: "v1", declarations: [field], references })
  assert.throws(() => graph.query({ revision: "v1", roots }), RangeError)
  const query = (offset) => graph.query({ revision: "v1", roots: [{ id: field.id, offset }] }).results[0]
  const first = query()
  assert.equal(first.references.length, 32)
  assert.equal(typeof first.nextOffset, "string")
  assert.deepEqual(query(first.offset), first)
  const last = query(first.nextOffset)
  assert.equal(last.nextOffset, undefined)
  assert.deepEqual([...first.references, ...last.references], references.map(ref => ref.span))
  const other = new SourceGraph({ revision: "v1", declarations: [field], references })
  const borrowed = [first.offset, first.nextOffset].map(offset => ({ id: field.id, offset }))
  assert.deepEqual(other.query({ revision: "v1", roots: borrowed }).results.map(r => r.reason),
    ["stale-offset", "stale-offset"])
  assert.equal(query(32).reason, "stale-offset")
  assert.equal(query(first.nextOffset + "x").reason, "stale-offset")
})

test("同目标同位置重复不能补足引用覆盖，同位多目标和同目标异位分别保留", () => {
  const revision = "v1"
  const report = { revision, file: read.file, producer: "fixture", status: "checked", version: 1, referenceCount: 2 }
  const ref = { target: field.id, span: read }
  const graph = new SourceGraph({ revision, declarations: [field, local], coverage: [report],
    references: [ref, structuredClone(ref)] })
  const query = () => graph.query({ revision, roots: [{ id: local.id, file: read.file }] }).results[0]
  assert.equal(query().scope.status, "incomplete")
  assert.equal(query().verifiedZero, false)
  const correct = (version, second) => graph.update(revision, { revision, declarations: [],
    coverage: [{ ...report, version, replaces: version - 1 }], references: [ref, second] })
  assert.ok(correct(2, { ...ref, target: local.id }))
  assert.equal(query().scope.status, "checked")
  assert.deepEqual(query().references, [read])
  assert.ok(correct(3, ref))
  assert.equal(query().scope.status, "incomplete")
  assert.ok(correct(4, { ...ref, span: local.span }))
  assert.equal(query().verifiedZero, true)
})

test("已检查的空文件有范围依据，漏收记录或未解目标时不能证明零引用", () => {
  const revision = "v1"
  const check = (referenceCount, references) => {
    const coverage = [{ revision, file: read.file, producer: "fixture", status: "checked", version: 1, referenceCount }]
    const graph = new SourceGraph({ revision, declarations: [field], references, coverage })
    return graph.query({ revision, roots: [{ id: field.id, file: read.file }] }).results[0]
  }
  assert.equal(check(0, []).verifiedZero, true)
  assert.equal(check(1, []).scope.status, "incomplete")
  assert.equal(check(1, []).verifiedZero, false)
  assert.equal(check(1, [{ target: "absent", span: read }]).verifiedZero, false)
})

function importedClass() {
  const revision = "draft"
  const point = (start, file = "read.ts") => ({ file, start, end: start + 1 })
  const type = { id: "type", name: "T", span: point(1, field.span.file) }
  const via = { span: point(8, "export.ts"), reexport: true, moduleSpan: point(16, "export.ts"), uses: [] }
  const first = { span: point(14), originalSpan: point(9), moduleSpan: point(22), reexport: false,
    viaSpan: via.span, uses: [{ span: point(75), fieldSpan: point(84) }] }
  const second = { span: point(48), originalSpan: point(43), moduleSpan: point(56), reexport: false,
    uses: [{ span: point(90), fieldSpan: point(99) }] }
  const importBindings = [first, second, via]
  const references = importBindings.flatMap(({ span, uses }) => [
    { span, target: type.id }, ...uses.flatMap(use => [
      { span: use.span, target: type.id }, { span: use.fieldSpan, target: field.id },
    ]),
  ])
  const coverage = ["read.ts", "export.ts", field.span.file].map(file => ({
    file, revision, version: 1, producer: "compiler", status: "checked",
    referenceCount: references.filter(r => r.span.file === file).length,
  }))
  return { revision, declarations: [type, field], references, coverage, importBindings }
}

test("同一字段经两个别名读取，更正中转引用只撤相关路径，保留普通终点", () => {
  const facts = importedClass()
  const { revision, importBindings: [first, second, via] } = facts
  const graph = new SourceGraph(facts)
  const at = (span, offset) => graph.query({ revision, roots: [{ span, offset }] }).results[0]
  const [a, b] = [first, second].map(item => item.uses[0].fieldSpan)
  const original = at(a), direct = at(b)
  assert.deepEqual(original.bindings[1].binding.viaSpan, via.span)
  assert.deepEqual(at(via.span).bindings.slice(1).map(x => x.binding.span), [first.span, via.span])
  assert.deepEqual(at(first.originalSpan).bindings[0].use, first.uses[0])
  const ref = facts.references.find(r => r.span.file === via.span.file)
  const correct = (version, references) => graph.update(revision, { revision, declarations: [], references,
    coverage: [{ ...facts.coverage[1], version, replaces: version - 1, referenceCount: references.length }] })
  for (const [i, refs] of [[], [ref, ref], [{ ...ref, target: field.id }]].entries()) {
    assert.ok(correct(2 + i, refs))
    assert.deepEqual(at(a).bindings, [{ kind: "reference", declaration: field }])
    assert.deepEqual(at(b, direct.offset), direct)
  }
  assert.ok(correct(5, [ref]))
  assert.deepEqual(at(a).bindings, original.bindings)
  assert.equal(at(a, original.offset).reason, "stale-offset")
  assert.equal(correct(5, []), false)
  const remaining = facts.references.filter(r => r.span.file === a.file && r.span !== a)
  assert.ok(graph.update(revision, { revision, declarations: [], references: remaining,
    coverage: [{ ...facts.coverage[0], replaces: 1, version: 2, referenceCount: remaining.length }] }))
  assert.equal(at(a).reason, "span-not-found")
  assert.deepEqual(at(first.uses[0].span).bindings[1].use, { span: first.uses[0].span })
  assert.deepEqual(at(b).bindings, direct.bindings)
  facts.importBindings.pop()
  const lost = new SourceGraph(facts).query({ revision, roots: [{ span: a }, { span: b }] })
  assert.deepEqual(lost.results.map(x => x.bindings.length), [1, 2])
})

test("具名导入逐次分页，重复归属不借相同声明补证", () => {
  const facts = importedClass()
  const [first, second] = facts.importBindings
  for (let start = 100; start < 132; start++) {
    const span = { file: first.span.file, start, end: start + 1 }
    first.uses.push({ span })
    facts.references.push({ span, target: "type" })
    facts.coverage[0].referenceCount++
  }
  const graph = new SourceGraph(facts)
  const read = offset => graph.query({ revision: facts.revision, roots: [{ span: first.span, offset }] }).results[0]
  const head = read(), tail = read(head.nextOffset)
  assert.deepEqual([head.bindings.length, tail.bindings.length], [32, 2])
  const links = [...head.bindings.slice(1), ...tail.bindings]
  assert.deepEqual(links.map(link => link.use), first.uses)
  assert.ok(links.every(link => !("uses" in link.binding)))
  second.uses.push(first.uses[0])
  const roots = [first.uses[0].span, first.uses[0].fieldSpan, second.uses[0].span].map(span => ({ span }))
  const result = new SourceGraph(facts).query({ revision: facts.revision, roots })
  assert.deepEqual(result.results.map(item => item.bindings.length), [1, 1, 2])
})

function clientFacts(target = "web") {
  const revision = "first"
  const entry = { file: "src/main.tsx", start: 100, end: 160 }
  const app = { id: "00000000-0000-4000-8000-000000000001", name: "app", version: "1", manifest: "package.json" }
  const lib = { id: "00000000-0000-4000-8000-000000000002", name: "lib", version: "1", manifest: "../lib/package.json" }
  const declaration = { file: `../lib/${target}/start.tsx`, start: 60, end: 65 }
  const span = { ...entry, start: 120, end: 131 }
  const at = (start, end) => ({ file: declaration.file, start, end })
  const files = [entry.file, declaration.file]
  return {
    revision, declarations: [{ id: "page", name: "Start", span: declaration }],
    references: [{ target: "page", span: { ...span, end: 125 } }],
    coverage: files.map((file, i) => ({ revision, producer: "compiler", file, version: 1,
      status: "checked", referenceCount: 1 - i })),
    client: { theme: { algorithm: "test", source: "c".repeat(64), brand: "#123456", digest: "f".repeat(64) },
      components: [], revision, target, entry, application: app, packages: [app, lib],
      pages: [{ declaration, span: at(66, 300), setupSpan: at(100, 298), hooks: [],
        route: { span: at(72, 95), pathSpan: at(76, 85), params: [] } }],
      routes: [{ name: "initialRoute", span, declaration }],
      imports: [{ consumerId: app.id, providerId: lib.id, specifier: `lib/${target}/start`, target: declaration.file,
        span: { ...entry, start: 50, end: 65 }, reexport: false }],
      sdk: { name: `@nowui/${target}`, version: "1", abi: "a".repeat(64), declaration: "dist/index.d.ts",
        references: [app, lib].map((p, i) => ({ consumerId: p.id, reexport: false,
          span: { file: files[i], start: 15, end: 27 } })),
        jsxImportSource: `@nowui/${target}`, jsxRuntime: `@nowui/${target}/jsx-runtime`,
        jsxDeclaration: "dist/jsx-runtime.d.ts", jsxFiles: files },
    },
  }
}

test("同一 Core 导入可追到多次调用，换版分别核实际类型和实现摘要", () => {
  const facts = clientFacts()
  const { client } = facts, { span: moduleSpan, target } = client.imports[0]
  const here = (start, end) => ({ file: client.entry.file, start, end })
  const there = (start, end) => ({ file: target, start, end })
  const via = [
    { span: here(35, 40), moduleSpan, reexport: false },
    { span: there(42, 47), originalSpan: there(30, 38), moduleSpan: there(49, 58), reexport: true },
  ]
  const parses = [180, 210].map(i => ({ name: "TimeOnly", span: here(i, i + 19),
    receiverSpan: here(i, i + 5), methodSpan: here(i + 6, i + 11), via }))
  client.core = { digest: "d".repeat(64), parses }
  const graph = new SourceGraph(facts)
  const at = span => graph.query({ revision: facts.revision, roots: [{ span }] }).results[0]
  const uses = span => at(span).bindings.filter(b => b.kind === "clientCoreParse")
  for (const span of [via[0].span, moduleSpan, via[1].span, via[1].originalSpan, via[1].moduleSpan]) {
    assert.deepEqual(uses(span).map(b => b.parse), parses)
  }
  assert.equal(at(moduleSpan).bindings[0].kind, "clientImport")
  for (const p of parses) for (const span of [p.span, p.receiverSpan, p.methodSpan]) {
    assert.deepEqual(uses(span).map(b => b.parse), [p])
  }
  const report = facts.coverage[0]
  const update = (version, references) => graph.update(facts.revision, {
    revision: facts.revision, declarations: [], references,
    coverage: [{ ...report, version, replaces: version - 1, referenceCount: references.length }],
  })
  assert.ok(update(2, [...facts.references, { target: "page", span: parses[1].receiverSpan }]))
  assert.deepEqual(uses(moduleSpan).map(b => b.parse), [parses[0]])
  assert.deepEqual(at(parses[1].receiverSpan).bindings.map(b => b.kind), ["reference"])
  assert.ok(update(3, facts.references))
  assert.equal(uses(moduleSpan).length, 2)
  client.core.digest = "e".repeat(64)
  assert.equal(uses(moduleSpan)[0].digest, "d".repeat(64))
  assert.equal(graph.update(facts.revision, facts), false)
  const replacement = new SourceGraph(facts)
  assert.equal(replacement.query({ revision: facts.revision, roots: [{ span: parses[0].span }] })
    .results[0].bindings[0].digest, client.core.digest)
  const before = facts.revision
  facts.revision = client.revision = "next"
  for (const report of facts.coverage) report.revision = facts.revision
  for (const p of parses) p.name = "DateOnly"
  assert.ok(replacement.update(before, facts))
  const changed = replacement.query({ revision: facts.revision, roots: [{ span: parses[0].span }] })
  assert.equal(changed.results[0].bindings[0].parse.name, "DateOnly")
  parses[1].span = here(186, 205)
  parses[1].receiverSpan = parses[0].methodSpan
  parses[1].methodSpan = here(192, 197)
  assert.throws(() => new SourceGraph(facts))
  parses.pop()
  via.pop()
  assert.throws(() => new SourceGraph(facts))
  client.core.parses = []
  assert.equal(new SourceGraph(facts).query({ revision: facts.revision, roots: [{ span: parses[0].span }] }).results[0].reason,
    "span-not-found")
})

test("入口、路由声明和导入按实际端与声明摘要绑定，换稿不复用旧位置", () => {
  const facts = clientFacts()
  const { client, revision } = facts
  const graph = new SourceGraph(facts)
  const query = span => graph.query({ revision, roots: [{ span }] }).results[0]
  const [route] = client.routes
  const entry = query(client.entry)
  assert.equal(entry.bindings[0].kind, "clientEntry")
  assert.deepEqual(query(route.declaration).bindings.map(b => b.kind), ["declaration", "clientRoute", "clientPage"])
  assert.deepEqual(query(route.span).bindings[0].route, route)
  assert.deepEqual(query(client.imports[0].span).bindings[0].site, client.imports[0])
  for (const ref of client.sdk.references) {
    const [site] = query(ref.span).bindings
    assert.equal(site.kind, "clientSdk")
    assert.equal(site.sdk.abi, client.sdk.abi)
    assert.equal(site.consumerId, ref.consumerId)
  }
  client.sdk.abi = "b".repeat(64)
  const replacement = new SourceGraph(facts)
  const roots = [{ span: client.entry, offset: entry.offset }]
  assert.equal(replacement.query({ revision, roots }).results[0].reason, "stale-offset")
  assert.equal(query(client.entry).bindings[0].sdk.abi, "a".repeat(64))
  assert.equal(graph.update(revision, { revision: "draft", declarations: [], references: [] }), true)
  assert.equal(query(client.entry).reason, "revision-mismatch")
  assert.equal(graph.query({ revision: "draft", roots }).results[0].kind, "gap")
})

test("拒绝串端、错修订、未加载来源和脱离原引用的路由", () => {
  for (const edit of [
    c => c.target = "app", c => c.revision = "other", c => c.sdk.abi = "",
    c => c.sdk.jsxRuntime = "@nowui/app/jsx-runtime", c => c.sdk.jsxFiles.pop(),
    c => c.imports[0].specifier = "lib/app/start", c => c.imports[0].target = "../lib/web/other.tsx",
    c => c.sdk.references[0].consumerId = c.packages[1].id,
    c => c.routes[0].span.start++, c => c.routes[0].declaration = { ...c.entry },
  ]) {
    const facts = clientFacts()
    edit(facts.client)
    assert.throws(() => new SourceGraph(facts), /客户端来源/)
  }
})

test("单文件更正不能沿用整份入口关联，独立声明仍可查", () => {
  const facts = clientFacts()
  const graph = new SourceGraph(facts)
  const { revision, client } = facts
  assert.equal(graph.update(revision, {
    revision, declarations: [], references: [],
    coverage: [{ ...facts.coverage[0], version: 2, replaces: 1, referenceCount: 0 }],
  }), true)
  const roots = [{ span: client.routes[0].declaration }, { span: client.entry }]
  const [page, entry] = graph.query({ revision, roots }).results
  assert.deepEqual(page.bindings.map(b => b.kind), ["declaration"])
  assert.equal(entry.kind, "gap")
})

function componentFacts() {
  const facts = clientFacts()
  const { client } = facts
  const at = (start, end) => ({ file: client.routes[0].declaration.file, start, end })
  const attribute = { kind: "property", name: "disabled", value: false,
    span: at(130, 146), nameSpan: at(130, 138), valueSpan: at(140, 145), uncertain: true }
  const spread = { kind: "spread", span: at(116, 129), valueSpan: at(120, 128), dynamic: false,
    properties: [{ kind: "property", name: "disabled", value: true,
      span: at(70, 84), nameSpan: at(70, 78), valueSpan: at(80, 84), overriddenBy: attribute.nameSpan }] }
  const key = { index: 2, span: at(147, 154), nameSpan: at(147, 150), valueSpan: at(151, 154), uncertain: true }
  key.previous = [{ index: 0, span: at(85, 92), nameSpan: at(85, 88), valueSpan: at(89, 92), overriddenBy: key.nameSpan }]
  client.components.push({
    name: "Control", span: at(105, 190), tagSpan: at(106, 115),
    origin: { kind: "sdk", importSpan: client.sdk.references[1].span },
    attributes: [spread, attribute, { kind: "spread", span: at(155, 164), valueSpan: at(159, 163), dynamic: true }],
    key, children: [{ kind: "text", span: at(164, 165) }, { kind: "expression", span: at(165, 169) }],
  })
  return facts
}

test("组件按原位置关联展开、覆盖、实例键和子项，共用导入只列使用点", () => {
  const facts = componentFacts()
  const { client, revision } = facts
  const [c] = client.components
  const other = structuredClone(c)
  other.span = { ...c.span, start: 200, end: 211 }
  other.tagSpan = { ...c.tagSpan, start: 201, end: 209 }
  other.attributes = []
  other.children = []
  delete other.key
  client.components.push(other)
  const graph = new SourceGraph(facts)
  const query = (span, rev = revision) => graph.query({ revision: rev, roots: [{ span }] }).results[0]
  const uses = query(c.origin.importSpan).bindings.slice(1)
  assert.deepEqual(uses.map(b => b.tagSpan), [c.tagSpan, other.tagSpan])
  assert.ok(uses.every(b => b.kind === "clientComponentUse" && !b.component))
  const [first] = query(c.tagSpan).bindings
  assert.deepEqual(first.component, c)
  for (const span of [c.span, c.attributes[0].valueSpan, c.attributes[0].properties[0].span,
    c.attributes[1].nameSpan, c.key.previous[0].valueSpan, c.key.nameSpan, ...c.children.map(child => child.span)]) {
    const { bindings } = query(span)
    assert.equal(bindings.length, 1)
    assert.equal(bindings[0], first)
  }
  c.attributes[1].value = true
  assert.equal(first.component.attributes[1].value, false)
  const replacement = clientFacts()
  replacement.revision = replacement.client.revision = "next"
  for (const record of replacement.coverage) record.revision = "next"
  assert(graph.update(revision, replacement))
  assert.equal(query(c.tagSpan, "next").kind, "gap")
  assert.equal(query(c.origin.importSpan, "next").bindings.length, 1)
})

test("同一源码组件的标签改绑时只撤该使用点，保留普通引用，不补推新组件", () => {
  const facts = clientFacts()
  const { client, revision } = facts
  const report = facts.coverage[1]
  const at = (start, end) => ({ file: report.file, start, end })
  const original = { id: "original", name: "View", span: at(31, 35) }
  const other = { id: "other", name: "View", span: { file: client.entry.file, start: 34, end: 38 } }
  facts.declarations.push(original, other)
  for (const start of [130, 180]) {
    const tagSpan = at(start + 1, start + 5)
    client.components.push({ name: original.name, origin: { kind: "source", declaration: original.span },
      span: at(start, start + 8), tagSpan, children: [], attributes: [] })
    facts.references.push({ span: tagSpan, target: original.id })
  }
  report.referenceCount = 2
  const [, first, second] = facts.references
  const changed = { ...first, target: other.id }
  const graph = new SourceGraph(facts)
  const sites = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
  const uses = d => sites(d.span).filter(b => b.kind === "clientComponentUse").map(b => b.tagSpan)
  let version = report.version
  function update(...references) {
    assert.ok(graph.update(revision, { revision, declarations: [], references,
      coverage: [{ ...report, replaces: version, version: ++version, referenceCount: references.length }] }))
  }
  assert.deepEqual(uses(original), [first.span, second.span])
  for (const refs of [[], [changed], [first, changed], [changed, first]]) {
    update(...refs, second)
    assert.deepEqual(uses(original), [second.span])
    assert.deepEqual(uses(other), [])
    assert.deepEqual(sites(first.span).map(b => b.kind), refs.map(() => "reference"))
  }
  update(first, second)
  assert.deepEqual(uses(original), [first.span, second.span])
})

test("同名源码组件按声明反查，拒绝错导入、原文值、串属性覆盖和错位实例键", () => {
  const facts = componentFacts()
  const { client, revision } = facts
  const declaration = client.routes[0].declaration
  facts.declarations[0].name = client.components[0].name
  client.components[0].origin = { kind: "source", declaration }
  const graph = new SourceGraph(facts)
  const [result] = graph.query({ revision, roots: [{ span: declaration }] }).results
  assert.equal(result.bindings.at(-1).kind, "clientComponentUse")
  for (const edit of [
    c => c.origin.importSpan = client.imports[0].span,
    c => c.attributes[1].value = "private",
    c => c.attributes[0].properties[0].overriddenBy = c.key.nameSpan,
    c => c.attributes[0].properties[0].uncertain = true,
    c => delete c.attributes[1].uncertain,
    c => delete c.key.uncertain,
    c => c.key.index = 1,
    c => c.children[0].span.start = c.children[0].span.end,
    c => c.children[1].span = c.tagSpan,
  ]) {
    const invalid = componentFacts()
    edit(invalid.client.components[0])
    assert.throws(() => new SourceGraph(invalid))
  }
})

test("更正常量展开只撤回失去原引用的组件，部分属性和仅含实例键时也核原绑定", () => {
  for (const [onlyKey, missing] of [[false, false], [true, false], [false, true]]) {
    const facts = componentFacts()
    const { revision, client, coverage } = facts
    const [first] = client.components
    const spread = first.attributes[0]
    if (onlyKey) spread.properties = []
    else spread.dynamic = true
    const file = spread.span.file
    const at = (start, end) => ({ file, start, end })
    facts.declarations.push({ id: "a", name: "one", span: at(28, 31) }, { id: "b", name: "two", span: at(35, 38) })
    const other = { ...first, span: at(200, 230), tagSpan: at(201, 210), children: [],
      attributes: [{ ...spread, span: at(211, 219), valueSpan: at(215, 218),
        properties: spread.properties.map(({ overriddenBy, ...p }) => p) }],
      key: { index: 0, span: at(85, 92), nameSpan: at(85, 88), valueSpan: at(89, 92) } }
    client.components.push(other)
    const kept = { target: "a", span: other.attributes[0].valueSpan }
    const original = { target: "a", span: spread.valueSpan }, wrong = { ...original, target: "b" }
    facts.references.push(kept)
    if (missing) coverage[1].status = "incomplete"
    else facts.references.push(original)
    coverage[1].referenceCount = missing ? 1 : 2
    const graph = new SourceGraph(facts)
    const rows = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
    const tags = span => rows(span).filter(b => b.kind === "clientComponent").map(b => b.component.tagSpan)
    const positions = [other.key.valueSpan, ...spread.properties.map(p => p.valueSpan)]
    for (const pos of positions) assert.deepEqual(tags(pos), [first.tagSpan, other.tagSpan])
    const changes = missing ? [[wrong], [original]] : [[], [wrong], [original, wrong], [original]]
    for (const [i, refs] of changes.entries()) {
      const references = [kept, ...refs]
      assert.ok(graph.update(revision, { revision, declarations: [], references,
        coverage: [{ ...coverage[1], status: "checked", replaces: i + 1, version: i + 2, referenceCount: references.length }] }))
      const restored = !missing && refs.length === 1 && refs[0] === original
      assert.deepEqual(rows(spread.valueSpan).filter(b => b.kind === "reference").map(b => b.declaration.id),
        refs.map(r => r.target))
      assert.deepEqual(tags(first.tagSpan), restored ? [first.tagSpan] : [])
      for (const pos of positions) assert.deepEqual(tags(pos), restored ? [first.tagSpan, other.tagSpan] : [other.tagSpan])
    }
  }
})

function catalogFacts() {
  const facts = clientFacts()
  const { client, revision } = facts
  const at = file => (start, end) => ({ file, start, end })
  const meta = at("src/localization/catalog.json")
  const translation = at("src/localization/en/messages.json")
  const declaration = at("src/localization/messages.d.ts")(80, 84)
  const use = at(client.entry.file)
  facts.declarations.push({ id: "message", name: "size", span: declaration })
  facts.references.push({ target: "message", span: use(191, 195) })
  facts.coverage[0].referenceCount++
  facts.coverage.push({ file: declaration.file, revision, producer: "compiler", version: 1,
    referenceCount: 0, status: "checked" })
  const consumerId = client.application.id
  client.imports.push({ consumerId, providerId: consumerId, target: declaration.file, reexport: false,
    specifier: "./localization/messages", span: use(68, 94) })
  client.localization = {
    manifest: meta(0, 46), digest: "d".repeat(64), locales: [{ name: "en", span: meta(12, 16) }],
    fallback: [{ name: "en", span: meta(34, 38) }],
    messages: [{ name: "size", declaration, translations: [{ locale: "en", span: translation(1, 7),
      branches: [{ name: "one", span: translation(9, 14) }, { name: "other", span: translation(29, 36) }] }] }],
    calls: [{ name: "size", span: use(180, 207), calleeSpan: use(180, 181), keySpan: use(182, 195),
      argumentSpan: use(197, 206), countSpan: use(199, 204) }],
  }
  return facts
}

test("消息原声明串联各译项和使用处，语言回退与实际选择分开", () => {
  const facts = catalogFacts()
  const { revision, client: { localization: loc } } = facts
  const graph = new SourceGraph(facts)
  const [message] = loc.messages, [call] = loc.calls
  const query = span => graph.query({ revision, roots: [{ span }] }).results[0]
  const [branch] = message.translations[0].branches
  const item = query(branch.span)
  assert.deepEqual(item.bindings[0].declaration, message.declaration)
  assert.deepEqual(query(message.declaration).bindings.map(b => b.kind),
    ["declaration", "clientMessage", "clientTranslation", "clientMessageCall"])
  assert.deepEqual(query(loc.manifest).bindings.map(b => b.role), ["locales", "fallback", undefined])
  assert.deepEqual(query(call.countSpan).bindings[0].call, call)
  assert.deepEqual(query(facts.references[1].span).bindings.map(b => b.kind), ["reference", "clientMessageCall"])
  loc.digest = "e".repeat(64)
  const changed = new SourceGraph(facts)
  assert.equal(changed.query({ revision, roots: [{ span: branch.span, offset: item.offset }] }).results[0].reason,
    "stale-offset")
})

test("消息键同时指向同名局部声明时只撤下该次调用，引用更正后可恢复", () => {
  const facts = catalogFacts()
  const { revision, references, coverage, client: { localization } } = facts
  const [first] = localization.calls
  const [route, key] = references
  const move = ({ file, start, end }) => ({ file, start: start + 40, end: end + 40 })
  const second = { ...first, span: move(first.span), calleeSpan: move(first.calleeSpan),
    keySpan: move(first.keySpan), argumentSpan: move(first.argumentSpan), countSpan: move(first.countSpan) }
  localization.calls.push(second)
  const other = { ...key, span: move(key.span) }
  const local = { target: "local", span: key.span }
  facts.declarations.push({ id: local.target, name: first.name, span: { ...key.span, start: 165, end: 169 } })
  for (const conflict of [[key, local], [local, key]]) {
    const refs = [route, ...conflict, other]
    coverage[0].referenceCount = refs.length
    const graph = new SourceGraph({ ...facts, references: refs })
    const at = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
    const calls = span => at(span).filter(b => b.kind === "clientMessageCall").map(b => b.call)
    function verify(keys) {
      assert.deepEqual(at(key.span).filter(b => b.kind === "reference").map(b => b.declaration.id),
        keys.map(k => k.target))
      const valid = keys.length === 1
      for (const span of [first.span, first.calleeSpan, first.keySpan, key.span, first.argumentSpan, first.countSpan]) {
        assert.deepEqual(calls(span), valid ? [first] : [])
      }
      assert.deepEqual(calls(localization.messages[0].declaration), valid ? [first, second] : [second])
      assert.deepEqual(calls(other.span), [second])
    }
    verify(conflict)
    for (const [i, keys] of [[key], conflict, [key]].entries()) {
      const references = [route, ...keys, other]
      assert.ok(graph.update(revision, { revision, declarations: [], references,
        coverage: [{ ...coverage[0], referenceCount: references.length, replaces: i + 1, version: i + 2 }] }))
      verify(keys)
    }
  }
})

test("消息不能串用另一语言、参数位置或同形引用", () => {
  for (const edit of [
    loc => loc.fallback[0].name = "fr",
    loc => loc.messages[0].translations[0].locale = "fr",
    loc => loc.messages[0].translations[0].branches[0].span.file = "../outside",
    loc => loc.messages[0].translations[0].branches.shift(),
    loc => loc.calls[0].keySpan.end--,
    loc => delete loc.calls[0].countSpan,
    loc => loc.calls[0].countSpan = loc.calls[0].keySpan,
  ]) {
    const facts = catalogFacts()
    edit(facts.client.localization)
    assert.throws(() => new SourceGraph(facts), /消息位置/)
  }
})

test("品牌按入口与本端组件双向定位，显式同色保留原文位置，同名声明不借用", () => {
  const facts = componentFacts()
  const { client, revision } = facts
  const [control] = client.components
  control.name = "Button"
  const literal = { ...client.entry, start: 139, end: 148 }
  const query = (g, span) => g.query({ revision, roots: [{ span }] }).results[0]
  const base = new SourceGraph(facts)
  const entry = query(base, client.entry)
  assert.deepEqual(entry.bindings.map(b => b.kind), ["clientEntry", "clientComponentUse"])
  assert.equal(entry.bindings[0].theme.span, undefined)
  assert.deepEqual(entry.bindings[1].tagSpan, control.tagSpan)
  client.theme.span = literal
  const explicit = new SourceGraph(facts)
  assert.deepEqual(query(explicit, literal).bindings, query(explicit, client.entry).bindings)
  assert.deepEqual(query(explicit, control.tagSpan).bindings[0].theme, client.theme)
  assert.equal(query(explicit, literal).bindings[0].theme.digest, entry.bindings[0].theme.digest)
  const roots = [{ span: client.entry, offset: entry.offset }]
  assert.equal(explicit.query({ revision, roots }).results[0].reason, "stale-offset")
  control.origin = { kind: "source", declaration: facts.declarations[0].span }
  facts.declarations[0].name = control.name
  const local = new SourceGraph(facts)
  assert.equal(query(local, control.tagSpan).bindings[0].theme, undefined)
  assert.equal(query(local, literal).bindings.length, 1)
})

test("主题双向定位独立输入和双端单色图标，平台默认色不借用", () => {
  function check(graph, revision, span, expected) {
    const query = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings
    const control = query(span).find(b => b.kind === "clientComponent")
    const entry = query(control.entry)
    const theme = expected ? entry.find(b => b.kind === "clientEntry").theme : undefined
    assert.deepEqual(control.theme, theme)
    const uses = entry.filter(b => b.kind === "clientComponentUse" && b.name === control.component.name)
    assert.deepEqual(uses.map(b => b.tagSpan), expected ? [control.component.tagSpan] : [])
  }
  for (const target of ["web", "app"]) {
    const input = inputFixture(target === "web" ? "browser" : "wechat")
    check(input.graph, input.revision, input.state.input.tagSpan, true)
    const number = directEditorFixture(target, "InputNumber")
    check(number.graph, number.revision, number.body.numberInput.input.tagSpan, target === "web")
    for (const name of ["DatePicker", "TimePicker"]) {
      const picker = directEditorFixture(target, name)
      check(picker.graph, picker.revision, picker.body.pickerInput.input.tagSpan, target === "web")
    }
    const toggle = directEditorFixture(target, "Switch")
    check(toggle.graph, toggle.revision, toggle.body.switchInput.input.tagSpan, target === "web")
    const group = directEditorFixture(target, "CheckboxGroup")
    check(group.graph, group.revision, group.body.choiceInput.input.tagSpan, target === "web")
    for (const icon of [false, true]) {
      const facts = resourceFacts(target, icon)
      check(new SourceGraph(facts), facts.revision, facts.client.components[0].tagSpan, icon)
    }
  }
  const app = formFacts("app")
  const input = app.client.components.find(c => c.name === "Input")
  check(new SourceGraph(app), app.revision, input.tagSpan, false)
})

test("拒绝脱离入口的主题、冒用路由的位置与不完整摘要", () => {
  for (const edit of [
    c => c.theme.span = c.routes[0].span,
    c => c.theme.span = c.routes[0].declaration,
    c => c.theme.brand = "#123",
    c => c.theme.source = "invalid",
    c => delete c.theme.digest,
  ]) {
    const facts = clientFacts()
    edit(facts.client)
    assert.throws(() => new SourceGraph(facts), /客户端来源/)
  }
})

function resourceFacts(target, icon = false) {
  const facts = clientFacts(target)
  const { client, revision } = facts
  const at = file => (start, end) => ({ file, start, end })
  const index = at("src/resources/index.d.ts")
  const manifest = at("src/resources/catalog.json")
  const use = at(client.entry.file)
  const entries = (icon ? ["first"] : ["first", "second"]).map((name, i) => ({
    name, kind: icon ? "icon" : "image", sha256: "1".repeat(64), width: 16, height: i ? 8 : 16, directional: !i,
    span: manifest(2 + i * 100, 10 + i * 100), declaration: index(80 + i * 40, 80 + i * 40 + name.length),
    widthSpan: manifest(40 + i * 100, 45 + i * 100), heightSpan: manifest(20 + i * 100, 22 + i * 100),
    directionalSpan: i ? manifest(160, 165) : manifest(60, 64),
  }))
  const declaration = index(0, 180)
  const consumerId = client.application.id
  client.imports.push({ consumerId, providerId: consumerId, target: declaration.file, reexport: false,
    specifier: "./resources", span: use(70, 83) })
  facts.coverage.push({ file: declaration.file, revision, producer: "compiler", version: 1,
    referenceCount: 0, status: "checked" })
  const attributes = (icon ? ["source"] : ["source", "fallback"]).map((name, i) => {
    const start = 190 + i * 30
    return { kind: "property", name, value: "dynamic", span: use(start, start + 28),
      nameSpan: use(start, start + name.length), valueSpan: use(start + 11, start + 27) }
  })
  client.components.push({ name: icon ? "Icon" : "Image", tagSpan: use(184, icon ? 188 : 189), span: use(183, 251), attributes,
    origin: { kind: "sdk", importSpan: client.sdk.references[0].span }, children: [] })
  const uses = entries.map(({ name, declaration }, i) => {
    const { span, valueSpan } = attributes[i]
    facts.declarations.push({ id: name, name, span: declaration })
    facts.references.push({ target: name, span: use(valueSpan.end - name.length, valueSpan.end) })
    facts.coverage[0].referenceCount++
    return { name, span: valueSpan, attributeSpan: span }
  })
  client.resources = { digest: "a".repeat(64), declaration, entries, uses }
  return facts
}

test("清单、派生声明和本端属性沿原成员双向关联，主图与回退分别列出", () => {
  const facts = resourceFacts()
  const { revision, client: { resources, components } } = facts
  const graph = new SourceGraph(facts)
  const query = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings
  const [image] = components
  const sites = query(image.tagSpan).filter(b => b.kind === "clientResourceUse")
  assert.deepEqual(sites.map(s => s.attribute), ["source", "fallback"])
  assert.deepEqual(query(resources.declaration).map(b => b.resource), resources.entries)
  for (const [i, site] of sites.entries()) {
    const entry = resources.entries[i]
    assert.deepEqual(site.resource, entry)
    assert.deepEqual(site.use, resources.uses[i])
    for (const span of [entry.widthSpan, entry.heightSpan, entry.directionalSpan]) {
      assert.deepEqual(query(span).map(b => b.kind), ["clientResource", "clientResourceUse"])
      assert.equal(query(span)[0].resource, site.resource)
      assert.equal(query(span)[1].use.name, entry.name)
    }
    for (const span of [entry.span, entry.declaration, site.use.span, site.use.attributeSpan, facts.references[i + 1].span]) {
      assert.deepEqual(query(span).filter(b => b.kind === "clientResourceUse"), [site])
    }
  }
})

function imageFixture(filename = "a.png", bytes = Buffer.of(1), target = "web", { named = false, icon = false, stacked = false } = {}) {
  const facts = resourceFacts(target, icon), { client, revision } = facts
  const { application, entry, sdk, theme, resources, routes: [initialRoute], components: [image] } = client
  const encode = x => Buffer.from(JSON.stringify(x))
  const hash = x => createHash("sha256").update(x).digest("hex")
  const at = (start, end) => ({ file: entry.file, start, end })
  const declaration = at(85, 90), span = at(91, 340), setupSpan = at(161, 335)
  facts.declarations[0].span = initialRoute.declaration = declaration
  const page = { declaration, span, setupSpan }
  client.pages = [{ ...page, hooks: [], route: { span: at(92, 99), pathSpan: at(93, 98), params: [] } }]
  const importSpan = image.origin.importSpan, tagSpan = at(171, 175)
  client.components.unshift({ name: "Page", origin: image.origin, span: at(170, 325), tagSpan,
    attributes: [], children: [{ kind: "element", span: image.span }] })
  image.span.end = 320
  const spec = { span: image.span, tagSpan: image.tagSpan, importSpan, resourceImportSpan: client.imports[1].span }
  for (const [i, attr] of image.attributes.entries()) {
    spec[attr.name] = { ...resources.uses[i], nameSpan: attr.nameSpan, memberSpan: facts.references[i + 1].span }
  }
  const sizes = icon ? [] : ["width", "height"]
  for (const [i, name] of [...sizes, named ? "accessibilityLabel" : "decorative"].entries()) {
    const start = 250 + i * 20, label = name === "accessibilityLabel"
    const span = at(start, start + (label ? 24 : 10)), valueSpan = label ? at(start + 19, start + 24) : at(start + 8, start + 9)
    const flag = name === "decorative"
    image.attributes.push({ kind: "property", name, span, nameSpan: at(start, start + name.length),
      valueSpan: flag ? span : valueSpan, value: flag || "dynamic" })
    spec[name] = flag ? span : { value: label ? "A&B" : 1, span, valueSpan }
  }
  const file = "src/resources/" + filename
  let catalog = "{", index = "export declare const resources: {"
  for (const resource of resources.entries) {
    const { name, declaration } = resource
    Object.assign(declaration, { start: index.length, end: index.length + name.length })
    index += name + ": unknown; "
    function add(span, value) {
      span.start = catalog.length
      catalog += JSON.stringify(value)
      span.end = catalog.length
    }
    if (catalog.length > 1) catalog += ","
    add(resource.span, name)
    resource.sha256 = hash(bytes)
    catalog += ':{"kind":' + JSON.stringify(resource.kind) + ',"file":' + JSON.stringify(filename)
    catalog += ',"sha256":"' + resource.sha256 + '"'
    for (const key of ["width", "height", "directional"]) {
      catalog += ',"' + key + '":'
      add(resource[key + "Span"], resource[key])
    }
    catalog += "}"
  }
  catalog += "}"
  index += "}"
  resources.declaration.end = index.length
  resources.digest = hash(encode([catalog, index]))
  const { digest, entries } = resources
  spec.resources = { digest, declaration: resources.declaration, entries: entries.map(e => ({ ...e, file, byteLength: bytes.length })),
    catalog: { file: entries[0].span.file, length: catalog.length, sha256: hash(catalog) } }
  const sources = facts.coverage.map(({ file }) => file === resources.declaration.file
    ? { file, length: index.length, sha256: hash(index) } : { file, length: 340, sha256: hash(file) })
  const source = { application, entry, sdk, theme, initialRoute, sources }
  const body = { span: at(170, 325), tagSpan, importSpan, texts: [], [icon ? "icon" : "image"]: spec }
  if (stacked) addStack(facts, body)
  const graph = new SourceGraph(facts)
  const binding = hash(encode([application.id, sdk.abi, sources, body.stack ?? spec]))
  const input = encode({ kind: "client", target, ...source, imageSource: { catalog, declaration: index, binding },
    page: { ...page, path: "/", root: body } })
  const base = { buildId: "", origin: { ...source, compilerVersion: "test", revision: hash(input) } }
  const plan = target === "web" ? { ...base, kind: "webDocument", document: { address: "/", page, body } }
    : { ...base, kind: "appNavigation", root: { route: "/", page, content: body } }
  const buildId = plan.buildId = hash(encode(plan))
  const basis = { buildId, revision, sources, target }
  const files = { input, plan: encode(plan), originals: new Map([[file, bytes]]) }
  return { files, basis, graph, facts, plan, file, encode, hash, entries, spec }
}

test("Icon 核原始声明和清单，不借用 Image 取件或普通页块来源", () => {
  for (const target of ["web", "app"]) {
    const web = target === "web"
    const { graph, basis, files, plan, spec, encode, hash } =
      imageFixture("a.svg", Buffer.of(1), target, { named: web, icon: true })
    const checked = clientInput(graph, basis, files)
    const [entry] = spec.resources.entries
    assert.deepEqual(checked.target(spec.source.memberSpan).span, entry.declaration)
    assert.equal(checked.bindings(entry.directionalSpan).find(b => b.kind === "clientResourceUse").resource.kind, "icon")
    assert.throws(() => clientInput(graph, basis, { ...files, originals: new Map() }))
    let requested = false
    assert.throws(() => clientInput(graph, basis, { ...files, originals() { requested = true } }))
    assert.equal(requested, false)
    const sourceMap = encode({})
    assert.throws(() => clientArtifact(graph, { ...basis, sourceMapSha256: hash(sourceMap) }, web, { ...files, sourceMap }))
    const body = web ? plan.document.body : plan.root.content
    body.image = body.icon
    delete body.icon
    plan.buildId = ""
    plan.buildId = hash(encode(plan))
    assert.throws(() => clientPlan(graph, { ...basis, buildId: plan.buildId }, web, encode(plan)))
  }
})

test("图标固有宽高相等时，来源和计划一起交换位置仍须与原清单核同", () => {
  const { facts, basis, files, plan, spec, encode, hash } =
    imageFixture("a.svg", Buffer.of(1), "web", { icon: true })
  const [entry] = spec.resources.entries
  assert.equal(entry.width, entry.height)
  const { widthSpan, heightSpan } = entry
  for (const item of [entry, facts.client.resources.entries[0]]) {
    Object.assign(item, { widthSpan: heightSpan, heightSpan: widthSpan })
  }
  const input = JSON.parse(files.input)
  input.page.root.icon = spec
  input.imageSource.binding = hash(encode([input.application.id, input.sdk.abi, input.sources, spec]))
  files.input = encode(input)
  plan.origin.revision = hash(files.input)
  plan.buildId = ""
  basis.buildId = plan.buildId = hash(encode(plan))
  files.plan = encode(plan)
  const graph = new SourceGraph(facts)
  clientPlan(graph, basis, true, files.plan)
  assert.throws(() => clientInput(graph, basis, files))
})

function addStack(facts, body) {
  const { image, importSpan } = body
  const at = (start, end) => ({ file: body.span.file, start, end })
  image.span.end = 301
  const text = { span: at(302, 316), tagSpan: at(303, 307), importSpan, value: "1", valueSpan: at(308, 309) }
  const stack = { span: at(176, 324), tagSpan: at(177, 182), importSpan, image, text }
  delete body.image
  body.stack = stack
  const [page] = facts.client.components
  const child = ({ span }) => ({ kind: "element", span })
  page.children = [child(stack)]
  const tag = (name, { span, tagSpan }, children) => ({ name, span, tagSpan, origin: page.origin, attributes: [], children })
  facts.client.components.splice(1, 0, tag("Stack", stack, [child(image), child(text)]))
  facts.client.components.push(tag("Text", text, [{ kind: "text", span: text.valueSpan }]))
}

test("Stack 按整组核装饰图和正文，同文的尺寸原位不能代替正文", () => {
  const { facts, files, basis, plan, encode, hash } = imageFixture()
  const { body } = plan.document
  addStack(facts, body)
  const { stack } = body, { image, text } = stack
  const graph = new SourceGraph(facts)
  const input = JSON.parse(files.input)
  input.page.root = body
  const seal = () => {
    files.input = encode(input)
    plan.origin.revision = hash(files.input)
    plan.buildId = ""
    basis.buildId = plan.buildId = hash(encode(plan))
    files.plan = encode(plan)
  }
  seal()
  assert.throws(() => clientInput(graph, basis, files))
  input.imageSource.binding = hash(encode([input.application.id, input.sdk.abi, input.sources, stack]))
  seal()
  assert.deepEqual(clientInput(graph, basis, files).body.stack, stack)
  let requested = false
  assert.throws(() => clientInput(graph, basis, { ...files, originals() { requested = true } }))
  assert.equal(requested, false)
  const sourceMap = encode({})
  assert.throws(() => clientArtifact(graph, { ...basis, sourceMapSha256: hash(sourceMap) }, true, { ...files, sourceMap }))
  text.valueSpan = image.width.valueSpan
  seal()
  assert.throws(() => clientPlan(graph, basis, true, files.plan))
})

test("普通页面的清单不能额外声明图标或叠放能力", () => {
  const facts = clientFacts(), graph = new SourceGraph(facts)
  const { application, entry, sdk, theme, pages: [page] } = facts.client
  const encode = x => Buffer.from(JSON.stringify(x))
  const hash = x => createHash("sha256").update(x).digest("hex")
  const sources = facts.coverage.map(({ file }) => ({ file, length: 300, sha256: hash(file) }))
  const body = { texts: [], tagSpan: { file: page.span.file, start: 160, end: 164 } }
  const plan = { kind: "webDocument", buildId: "", origin: { application, entry, sdk, theme, sources },
    document: { address: "/", page, body } }
  const buildId = plan.buildId = hash(encode(plan)), target = "linux"
  function locate(required) {
    const manifest = encode({ version: 1, entry: 1, target, buildId, sdkAbi: sdk.abi, theme: theme.digest,
      required, pages: [{ route: "/", references: [1, 2] }] })
    const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages: [
      [{ kind: "page", span: page.declaration }, { kind: "content", span: body.tagSpan }]] })
    const basis = { revision: facts.revision, sources, target, buildId, manifestSha256, sourceMapSha256: hash(sourceMap) }
    return locateNativeFailure(graph, basis, { plan: encode(plan), manifest, sourceMap },
      { page: 0, reference: 1, reason: "Capability" })
  }
  const required = { content: true, text: false, button: false, disabled: false, loading: false,
    navigate: false, parameter: false }
  assert.equal(locate(required).kind, "page")
  assert.throws(() => locate({ ...required, icon: true }))
  assert.throws(() => locate({ ...required, stack: true }))
})

// 在同一次宿主取件中撤去主图引用并恢复。下一次可重新核对，本次不能交付。
function checkImageCorrection(graph, facts, host, read) {
  const { revision, references } = facts
  function publish(version, refs) {
    const coverage = [{ ...facts.coverage[0], version, replaces: version - 1, referenceCount: refs.length }]
    return graph.update(revision, { revision, declarations: [], references: refs, coverage })
  }
  const source = facts.client.resources.entries[0].name
  let restored = false
  const changing = { ...host, get source() {
    restored = publish(2, references.filter(r => r.target !== source)) && publish(3, references)
    return host.source
  } }
  assert.equal(read(changing), undefined)
  assert.equal(restored, true)
  assert.ok(read(host))
}

test("原生图标按单色用途逐个核引用，普通批准、相同摘要和重新授权均不能补证", () => {
  const bytes = Buffer.from("<svg/>")
  const { files, basis, graph, spec, hash, encode, plan, facts } = imageFixture("a.svg", bytes, "app", { icon: true })
  const { page, content } = plan.root, { sdk, theme } = plan.origin
  const { name, file, width, height, directional, sha256, byteLength } = spec.resources.entries[0]
  const source = { name, file, width, height, directional, sha256, byteLength, reference: 4 }
  const usage = { kind: "monochromeBoundary", reference: 3, source, access: { kind: "decorative", reference: 5 } }
  const target = "android", signal = new AbortController().signal
  const required = { content: true, text: false, button: false, disabled: false, loading: false,
    navigate: false, parameter: false, icon: true }
  const manifest = encode({ version: 1, target, buildId: basis.buildId, sdkAbi: sdk.abi, theme: theme.digest, entry: 1,
    required, pages: [{ route: "/", bytes: 118, sha256: "a".repeat(64), references: [1, 2, 3, 4, 5] }] })
  const sites = [["page", page.declaration], ["content", content.tagSpan], ["icon", spec.tagSpan],
    ["source", spec.source.span], ["decorative", spec.decorative]].map(([kind, span]) => ({ kind, span }))
  const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages: [sites] })
  const pin = { target, installation: 2, generation: 1, archiveSha256: "b".repeat(64) }
  const approval = { ...pin, usage, manifestSha256, buildId: basis.buildId }
  const ticket = { ...basis, target, signal, approval, manifestSha256, sourceMapSha256: hash(sourceMap) }
  let active = ticket, reads = 0
  const host = { ...pin, signal, usage: usage.kind, get source() { reads++; return bytes } }
  const data = { plan: files.plan, input: files.input, manifest, sourceMap, host }
  const probe = { page: 0, reason: "Instruction", reference: 3 }
  const open = () => nativeIconFailure(graph, data, () => active)
  assert.throws(() => locateNativeFailure(graph, ticket, data, probe))
  assert.equal(nativeImageFailure(graph, data, () => ticket)(probe), undefined)
  for (const change of [{ installation: 1 }, { generation: 2 }, { target: "iOS" }, { usage: { kind: "image" } },
    { usage: { ...usage, source: { ...source, reference: 5 } } }, { usage: { ...usage, reference: 4 } },
    { usage: { ...usage, access: { ...usage.access, reference: 3 } } }]) {
    active = { ...ticket, approval: { ...approval, ...change } }
    assert.equal(open()(probe), undefined)
  }
  assert.equal(reads, 0)
  active = ticket
  const locate = open()
  for (const [i, site] of sites.entries()) {
    const hit = locate({ ...probe, reference: i + 1 })
    assert.equal(hit.kind, site.kind)
    assert.deepEqual(hit.span, site.span)
    assert.equal(hit.direct, true)
  }
  active = { ...ticket }
  assert.equal(locate(probe), undefined)
  active = ticket
  assert.equal(locate(probe), undefined)
  assert.equal(open()(probe).kind, "icon")
  checkImageCorrection(graph, facts, host, h => nativeIconFailure(graph, { ...data, host: h }, () => active)(probe))
  const before = reads
  Object.defineProperty(host, "usage", { get() { active = undefined; return usage.kind } })
  assert.equal(open()(probe), undefined)
  assert.equal(reads, before)
})

for (const stacked of [false, true]) test((stacked ? "原生叠放" : "原生单图") + "逐槽核同文件的两份成员批准，撤权后停止取件和交付", () => {
  const bytes = Buffer.from("<svg/>")
  const { files, basis, graph, spec, file, hash, encode, entries, plan, facts } = imageFixture("a.svg", bytes, "web", { stacked })
  const [source, fallback] = entries.map(({ name, sha256, width, height, directional }) =>
    ({ name, file, sha256, width, height, directional }))
  const { page, body } = plan.document, { sdk, theme } = plan.origin
  const target = "linux", signal = new AbortController().signal
  const approval = { target, generation: 1, buildId: basis.buildId, archiveSha256: "a".repeat(64), source, fallback }
  const host = { target, signal, generation: 1, archiveSha256: approval.archiveSha256, source: bytes, fallback: bytes }
  const required = { content: true, text: false, button: false, disabled: false, loading: false,
    navigate: false, parameter: false, image: true }
  const sites = [["page", page.declaration], ["content", body.tagSpan], ["image", spec.tagSpan],
    ["source", spec.source.span], ["fallback", spec.fallback.span], ["width", spec.width.valueSpan],
    ["height", spec.height.valueSpan], ["decorative", spec.decorative]].map(([kind, span]) => ({ kind, span }))
  if (stacked) {
    Object.assign(required, { text: true, stack: true })
    sites.splice(2, 0, { kind: "stack", span: body.stack.tagSpan })
    sites.push({ kind: "text", span: body.stack.text.valueSpan })
  }
  const slot = sites.findIndex(s => s.kind === "source")
  const failure = { page: 0, reference: slot + 1, reason: "Encoding" }
  function open(material = host, grant = approval) {
    const manifest = encode({ version: 1, target, buildId: basis.buildId, sdkAbi: sdk.abi, theme: theme.digest,
      entry: 1, required, pages: [{ route: "/", bytes: 210, sha256: "b".repeat(64), references: sites.map((_, i) => i + 1) }] })
    const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages: [sites] })
    const ticket = { ...basis, target, signal, approval: grant, manifestSha256, sourceMapSha256: hash(sourceMap) }
    const data = { plan: files.plan, input: files.input, manifest, sourceMap, host: material }
    return nativeImageFailure(graph, data, () => active ? ticket : undefined)
  }
  let active = true
  const locate = open()
  if (stacked) {
    for (const reference of [3, sites.length]) {
      assert.deepEqual(locate({ ...failure, reference }), { scope: "site", reason: "Encoding", direct: true,
        ...sites[reference - 1] })
    }
    sites.at(-1).span = spec.width.valueSpan
    assert.equal(open()(failure), undefined)
    sites.at(-1).span = body.stack.text.valueSpan
  }
  for (const [i, kind] of ["source", "fallback"].entries()) {
    const { declaration, span, widthSpan, heightSpan, directionalSpan } = entries[i]
    assert.deepEqual(locate({ ...failure, reference: slot + 1 + i }), { scope: "site", reason: "Encoding", direct: true,
      kind, span: spec[kind].span, memberSpan: spec[kind].memberSpan, declaration, catalogSpan: span,
      widthSpan, heightSpan, directionalSpan })
  }
  assert.deepEqual(locate({ page: 0, reason: "Installation" }), { scope: "unknown", reason: "Installation" })
  assert.equal(open(host, { ...approval, target: "windows" })(failure), undefined)
  assert.equal(open({ ...host, generation: 2 })(failure), undefined)
  assert.equal(open({ ...host, fallback: Buffer.from("x") })(failure), undefined)
  sites.splice(slot, 2, sites[slot + 1], sites[slot])
  assert.equal(open()(failure), undefined)
  sites.splice(slot, 2, sites[slot + 1], sites[slot])
  let reads = 0
  const interrupted = { ...host, get source() { reads++; active = false; return bytes }, get fallback() { reads++; return bytes } }
  if (stacked) {
    delete required.stack
    required.text = false
    assert.equal(open(interrupted)(failure), undefined)
    assert.equal(reads, 0)
    Object.assign(required, { text: true, stack: true })
  }
  assert.equal(open(interrupted, { ...approval, fallback: source })(failure), undefined)
  assert.equal(reads, 0)
  required.image = false
  assert.equal(open(interrupted)(failure), undefined)
  assert.equal(reads, 0)
  required.image = true
  const old = open(interrupted)
  assert.equal(old(failure), undefined)
  assert.equal(reads, 1)
  active = true
  assert.equal(old(failure), undefined)
  assert.equal(open()(failure).kind, "source")
  checkImageCorrection(graph, facts, host, h => open(h)(failure))
})

test("单图按资源目录与原属性核对同文件的两次使用，普通页块不能只交容器", () => {
  const { graph, basis, files, entries, encode, hash, file, plan, facts } = imageFixture()
  const checked = clientInput(graph, basis, files)
  assert.equal(checked.bindings(entries[1].directionalSpan).find(b => b.kind === "clientResourceUse").attribute, "fallback")
  const sourceMap = encode({})
  assert.throws(() => clientArtifact(graph, { ...basis, sourceMapSha256: hash(sourceMap) }, true, { ...files, sourceMap }))
  assert.throws(() => clientInput(graph, basis, { ...files, originals: new Map([[file, Buffer.of(2)]]) }))
  assert.throws(() => clientInput(graph, basis, { ...files, originals: undefined }))
  for (const edit of [s => delete s.fallback, s => [s.fallback, s.source] = [s.source, s.fallback],
    s => s.resources.entries.reverse(), s => s.width.valueSpan = s.height.valueSpan]) {
    const copy = structuredClone(plan)
    edit(copy.document.body.image)
    copy.buildId = ""
    copy.buildId = hash(encode(copy))
    assert.throws(() => clientPlan(graph, { ...basis, buildId: copy.buildId }, true, encode(copy)), /图片来源/)
  }
  for (const edit of [r => r.digest = "0".repeat(64), r => r.entries[0].height++]) {
    const changed = structuredClone(facts)
    edit(changed.client.resources)
    assert.throws(() => clientInput(new SourceGraph(changed), basis, files))
  }
})

test("浏览器图标按独立布局框核对样式和辅助语义，读取元数据撤权后不取原件", () => {
  const bytes = Buffer.from("<svg/>")
  const { graph, files, basis, spec, hash, encode, facts } = imageFixture("a.svg", bytes, "web", { icon: true })
  const [entry] = spec.resources.entries
  const { name, file, sha256, width, height, directional } = entry
  const source = { name, file, sha256, width, height, directional }
  const signal = new AbortController().signal, frame = { width: 24, height: 30 }
  const pin = { generation: 1, archiveSha256: "b".repeat(64) }
  const approval = { ...pin, source, buildId: basis.buildId, target: frame }
  const host = { ...pin, signal, usage: "browserMask", frame, source: bytes }
  const url = "/images/" + sha256 + ".svg"
  const generated = new Map(["app/layout.jsx", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
    "next.config.mjs"].map(path => [path, Buffer.alloc(0)]))
  generated.set("public" + url, bytes)
  const positions = new Map()
  function add(path, code, fragments) {
    const sites = fragments.map(([kind, span, text]) => {
      const start = Buffer.byteLength(code)
      code += text + " "
      return { kind, span, start, end: start + Buffer.byteLength(text) }
    })
    generated.set(path, Buffer.from(code))
    positions.set(path, sites)
  }
  add("app/page.jsx", "", [["icon", spec.tagSpan, "span"], ["decorative", spec.decorative, 'aria-hidden="true"']])
  add("app/base.css", ".icon{display:block;width:24px;height:30px}", [
    ["source", spec.source.span, JSON.stringify(url)],
    ["directional", entry.directionalSpan, ".icon:dir(rtl){transform:scaleX(-1)}"]])
  const sourceMap = encode({ target: "browser", buildId: basis.buildId,
    files: [...generated].map(([path, b]) => ({ path, sha256: hash(b), sites: positions.get(path) ?? [] })) })
  const data = { input: files.input, plan: files.plan, sourceMap, generated, host }
  const ticket = { ...basis, signal, target: "browser", approval, sourceMapSha256: hash(sourceMap) }
  let active = ticket
  const open = (h = host) => iconGenerated(graph, { ...data, host: h }, () => active)
  const locate = open(), query = { span: spec.source.span }
  for (const [path, sites] of positions) for (const site of sites) {
    assert.deepEqual(locate({ span: site.span }), [{ ...site, path }])
    assert.deepEqual(locate({ path, offset: site.start }), [{ ...site, path }])
  }
  assert.deepEqual(locate({ span: entry.widthSpan }), [])
  assert.equal(imageGenerated(graph, data, () => ticket)(query), undefined)
  assert.throws(() => locateGenerated(graph, ticket, data, query))
  active = { ...ticket, approval: { ...approval, target: { width, height } } }
  assert.equal(open({ ...host, frame: { width, height } })(query), undefined)
  active = ticket
  let reads = 0
  const stale = open({ ...host, get frame() { active = undefined; return frame }, get source() { reads++; return bytes } })
  assert.equal(stale(query), undefined)
  active = ticket
  assert.equal(stale(query), undefined)
  assert.equal(reads, 0)
  checkImageCorrection(graph, facts, host, h => open(h)(query))
})

for (const stacked of [false, true]) test((stacked ? "叠放图文" : "静态图片") + "逐用途核独立批准和生成区间，同字节不能串用位置或复用旧批准", () => {
  const bytes = Buffer.from("<svg/>")
  const { files, basis, graph, spec, file, hash, encode, entries, facts, plan } = imageFixture("a.svg", bytes, "web", { stacked })
  const { stack } = plan.document.body
  const [source, fallback] = entries.map(({ name, sha256, width, height, directional }) =>
    ({ name, file, sha256, width, height, directional }))
  const controller = new AbortController(), signal = controller.signal
  const approval = { target: "browser", generation: 1, buildId: basis.buildId, archiveSha256: "e".repeat(64), source, fallback }
  const host = { generation: 1, archiveSha256: approval.archiveSha256, signal, source: bytes, fallback: bytes }
  const url = "/images/" + source.sha256 + ".svg", path = "app/Picture.jsx"
  let code = ""
  const sites = [
    ["image", spec.tagSpan, "img"], ["width", spec.width.valueSpan, "1"], ["height", spec.height.valueSpan, "1"],
    ["decorative", spec.decorative, '""'], ["fallback", spec.fallback.span, JSON.stringify(url)],
    ["source", spec.source.span, JSON.stringify(url)],
  ].map(([kind, span, fragment]) => {
    const start = code.length
    code += fragment + " "
    return { kind, span, start, end: code.length - 1 }
  })
  const generated = new Map(["app/base.css", "app/layout.jsx", "app/page.jsx", "package.json",
    "pnpm-lock.yaml", "pnpm-workspace.yaml", "next.config.mjs"].map(p => [p, Buffer.alloc(0)]))
  generated.set(path, Buffer.from(code))
  generated.set("public" + url, bytes)
  const page = "app/page.jsx"
  const layers = stack ? [{ kind: "stack", span: stack.tagSpan, start: 0, end: 5 },
    { kind: "text", span: stack.text.valueSpan, start: 6, end: 9 }] : []
  if (stack) generated.set(page, Buffer.from('stack "1"'))
  const map = rows => encode({ target: "browser", buildId: basis.buildId,
    files: [...generated].map(([p, b]) => ({ path: p, sha256: hash(b), sites: p === path ? rows : p === page ? layers : [] })) })
  const sourceMap = map(sites)
  const data = { plan: files.plan, input: files.input, generated, sourceMap, host }
  const ticket = { ...basis, target: "browser", approval, signal, sourceMapSha256: hash(sourceMap) }
  let current = ticket
  const open = (b = data) => imageGenerated(graph, b, () => current)
  const locate = open(), query = { span: spec.source.span }, reverse = { path, offset: sites.at(-1).start }
  function reject(data) {
    assert.equal(open(data)(query), undefined)
    assert.equal(open(data)(reverse), undefined)
  }
  for (const site of layers) {
    const result = [{ ...site, path: page }]
    assert.deepEqual(locate({ span: site.span }), result)
    assert.deepEqual(locate({ path: page, offset: site.start }), result)
  }
  for (const site of sites) {
    const result = [{ ...site, path }]
    assert.deepEqual(locate({ span: site.span }), result)
    assert.deepEqual(locate({ path, offset: site.end - 1 }), result)
  }
  assert.equal(imageGenerated(graph, data, () => undefined), undefined)
  for (const rows of [sites, [], sites.map(s => s.kind === "source" ? { ...s, span: spec.fallback.span } : s)]) {
    const sourceMap = map(rows)
    current = { ...ticket, sourceMapSha256: hash(sourceMap) }
    assert.throws(() => locateGenerated(graph, current, { ...data, sourceMap }, query))
    assert.throws(() => locateGenerated(graph, current, { ...data, sourceMap }, reverse))
    if (rows !== sites) reject({ ...data, sourceMap })
  }
  for (const change of [{ target: undefined }, { target: "wechat" }, { generation: 0 },
    { archiveSha256: "d".repeat(64) }, { buildId: "a".repeat(64) },
    { source: fallback, fallback: source }, { fallback: undefined }, { fallback: { ...fallback, directional: true } }]) {
    current = { ...ticket, approval: { ...approval, ...change } }
    reject()
  }
  current = ticket
  for (const change of [{ source: Buffer.from("<svg />") }, { fallback: undefined }]) {
    reject({ ...data, host: { ...host, ...change } })
  }
  const changed = new Map(generated)
  changed.set("public" + url, Buffer.from("<svg />"))
  reject({ ...data, generated: changed })
  let checks = 0
  const interrupted = imageGenerated(graph, data, () => ++checks === 3 ? undefined : ticket)
  assert.equal(interrupted(reverse), undefined)
  assert.equal(interrupted(query), undefined)
  controller.abort()
  const next = new AbortController().signal
  current = { ...ticket, signal: next, approval: { ...approval, generation: 2 } }
  assert.equal(locate(query), undefined)
  assert.equal(open()(query), undefined)
  assert.deepEqual(open({ ...data, host: { ...host, signal: next, generation: 2 } })(query), [{ ...sites.at(-1), path }])
  checkImageCorrection(graph, facts, { ...host, signal: next, generation: 2 }, h => open({ ...data, host: h })(query))
})

for (const named of [false, true]) test("微信单图分文件核标签、尺寸与" + (named ? "辅助名" : "装饰用途"), () => {
  const bytes = Buffer.from("<svg/>")
  const { files, basis, graph, spec, file, hash, encode, entries } = imageFixture("a.svg", bytes, "app", { named })
  const [source, fallback] = entries.map(({ name, sha256, width, height, directional }) =>
    ({ name, file, sha256, width, height, directional }))
  const target = "wechat", signal = new AbortController().signal
  const approval = { target, generation: Number.MAX_SAFE_INTEGER, buildId: basis.buildId,
    archiveSha256: "f".repeat(64), source, fallback }
  const host = { signal, generation: approval.generation, archiveSha256: approval.archiveSha256, source: bytes, fallback: bytes }
  const url = "/images/" + source.sha256 + ".svg"
  const generated = new Map(["app.js", "app.json", "app.wxss", "pages/home/index.json"].map(p => [p, Buffer.alloc(0)]))
  generated.set(url.slice(1), bytes)
  const paths = new Map()
  function mark(path, fragments) {
    let code = ""
    paths.set(path, fragments.map(([kind, span, fragment]) => {
      const start = code.length
      code += fragment + " "
      return { kind, span, start, end: code.length - 1 }
    }))
    generated.set(path, Buffer.from(code))
  }
  const view = "pages/home/index.wxml", style = "pages/home/index.wxss", script = "pages/home/index.js"
  mark(view, [...(named ? [] : [["decorative", spec.decorative, 'aria-hidden="true"']]),
    ["image", spec.tagSpan, "image"], ["source", spec.source.span, url], ["fallback", spec.fallback.span, url]])
  mark(style, [["width", spec.width.valueSpan, "1"], ["height", spec.height.valueSpan, "1"]])
  mark(script, named ? [["accessibilityLabel", spec.accessibilityLabel.valueSpan, '"A\\u0026B"']] : [])
  function open(permit, generation = host.generation) {
    const sourceMap = encode({ target, buildId: basis.buildId,
      files: [...generated].map(([path, b]) => ({ path, sha256: hash(b), sites: paths.get(path) ?? [] })) })
    const ticket = { ...basis, target, approval: permit, signal, sourceMapSha256: hash(sourceMap) }
    const data = { plan: files.plan, input: files.input, generated, sourceMap, host: { ...host, generation } }
    assert.throws(() => locateGenerated(graph, ticket, data, { span: spec.tagSpan }))
    return imageGenerated(graph, data, () => ticket)
  }
  const locate = open(approval)
  for (const [path, sites] of paths) for (const site of sites) {
    assert.deepEqual(locate({ span: site.span }), [{ ...site, path }])
    assert.deepEqual(locate({ path, offset: site.start }), [{ ...site, path }])
  }
  const q = { span: spec.source.span }
  for (const other of ["browser", undefined]) assert.equal(open({ ...approval, target: other })(q), undefined)
  for (const generation of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, "1"]) {
    assert.equal(open({ ...approval, generation }, generation)(q), undefined)
  }
  const css = paths.get(style)
  paths.set(style, paths.get(script))
  paths.set(script, css)
  assert.equal(open(approval)(q), undefined)
})

test("拒绝遗漏、串用或脱离真实资源属性的证据", () => {
  for (const edit of [
    c => delete c.resources,
    c => c.resources.uses.reverse(),
    c => c.resources.uses.pop(),
    c => c.resources.uses[0].name = c.resources.entries[1].name,
    c => c.resources.entries[1].kind = "icon",
    c => c.resources.entries[0].span.file = "../outside",
    c => c.resources.entries[1].sha256 = "unknown",
    c => c.resources.entries[0].width = 0,
    c => c.resources.entries[0].height = 1.5,
    c => c.resources.entries[0].directional = 1,
    c => c.resources.entries[0].directional = false,
    c => delete c.resources.entries[0].widthSpan,
    c => c.resources.entries[0].heightSpan.file = c.entry.file,
    c => c.resources.entries[0].heightSpan = c.resources.entries[0].widthSpan,
    c => c.resources.entries[0].widthSpan.start = c.resources.entries[0].heightSpan.end - 1,
    c => c.resources.entries[0].widthSpan = c.resources.entries[1].widthSpan,
    c => c.resources.entries[0].widthSpan = { ...c.resources.entries[0].widthSpan, start: 115, end: 117 },
    c => c.components[0].name = "Text",
  ]) {
    const facts = resourceFacts()
    edit(facts.client)
    assert.throws(() => new SourceGraph(facts), /资源来源/)
  }
})

test("同一资源成员引用出现两个目标时停止关联，更正后恢复原值位置", () => {
  const facts = resourceFacts()
  const { revision, references, client: { resources } } = facts
  const { widthSpan, declaration } = resources.entries[0]
  const graph = new SourceGraph(facts)
  const query = span => graph.query({ revision, roots: [{ span }] }).results[0]
  function correct(version, refs) {
    assert(graph.update(revision, { revision, declarations: [], references: refs,
      coverage: [{ ...facts.coverage[0], replaces: version, version: version + 1, referenceCount: refs.length }] }))
  }
  for (const target of [references[2].target, references[0].target]) {
    const mixed = [...references, { span: references[1].span, target }]
    assert.throws(() => new SourceGraph({ ...facts, references: mixed,
      coverage: [{ ...facts.coverage[0], referenceCount: mixed.length }, ...facts.coverage.slice(1)] }), /资源来源/)
  }
  correct(1, [...references, { span: references[1].span, target: references[0].target }])
  assert.equal(query(widthSpan).reason, "span-not-found")
  assert.deepEqual(query(declaration).bindings.map(b => b.kind), ["declaration"])
  correct(2, references)
  assert.deepEqual(query(widthSpan).bindings.map(b => b.kind), ["clientResource", "clientResourceUse"])
})

function formFacts(target = "web") {
  const facts = clientFacts(target)
  const { client } = facts
  const file = client.entry.file
  const at = (start, end) => ({ file, start, end })
  const attr = (name, start, valueSpan) => ({ kind: "property", name, nameSpan: at(start, start + name.length),
    span: at(start, valueSpan.end + 1), valueSpan, value: "dynamic" })
  const origin = { kind: "sdk", importSpan: client.sdk.references[0].span }
  client.forms = []
  for (const start of [200, 500]) {
    const pos = (a, b) => at(start + a, start + b)
    const form = { span: pos(0, 220), initialSpan: pos(21, 55), submitSpan: pos(67, 76),
      callbackSpan: pos(83, 205), draftSpan: pos(83, 88) }
    const binding = { itemSpan: pos(93, 193), fieldSpan: pos(112, 129), editor: "Input", editorSpan: pos(150, 159) }
    const field = { name: "note", kind: "text", nameSpan: pos(23, 27), valueSpan: pos(29, 31), binding }
    const spare = { name: "flag", kind: "boolean", nameSpan: pos(33, 37), valueSpan: pos(39, 44) }
    client.forms.push({ ...form, fields: [field, spare] })
    client.components.push(
      { name: "Form", span: form.span, tagSpan: pos(1, 5), origin,
        attributes: [attr("initialValues", start + 6, form.initialSpan), attr("onSubmit", start + 57, form.submitSpan)],
        children: [{ kind: "expression", span: pos(82, 206) }] },
      { name: "FormItem", span: binding.itemSpan, tagSpan: pos(94, 102), origin,
        attributes: [attr("field", start + 103, binding.fieldSpan)], children: [{ kind: "element", span: binding.editorSpan }] },
      { name: "Input", span: binding.editorSpan, tagSpan: pos(151, 156), origin, attributes: [], children: [] })
    for (const [name, span, ref] of [["draft", form.draftSpan, pos(112, 117)],
      [field.name, field.nameSpan, pos(125, 129)], [spare.name, spare.nameSpan]]) {
      const id = name + start
      facts.declarations.push({ id, span, name })
      if (ref) facts.references.push({ target: id, span: ref })
    }
    facts.coverage[0].referenceCount += 2
  }
  return facts
}

test("从原草稿、初值、字段访问及编辑器只回到本表单，未绑定初值不补编辑器", () => {
  const facts = formFacts()
  const graph = new SourceGraph(facts)
  const query = span => graph.query({ revision: facts.revision, roots: [{ span }] }).results[0].bindings
    .filter(b => b.kind === "clientFormField")
  for (const { fields, ...form } of facts.client.forms) {
    const [field, spare] = fields
    for (const root of Object.values(form)) assert.deepEqual(query(root).map(b => b.field), fields)
    for (const root of [field.nameSpan, field.valueSpan, field.binding.fieldSpan, field.binding.editorSpan]) {
      const hits = query(root)
      assert.equal(hits.length, 1)
      assert.deepEqual(hits[0].field, field)
      assert.deepEqual(hits[0].form, form)
    }
    assert.equal(query(spare.nameSpan)[0].field.binding, undefined)
  }
})

test("提交按钮只回到同一草稿下的表单，不从普通按钮或失效属性补推", () => {
  const facts = formFacts()
  const { forms, components } = facts.client
  const [owner, item] = components
  const { origin, span: { file } } = owner
  const at = (start, end) => ({ file, start, end })
  const columnSpan = at(289, 420), buttonSpan = at(394, 416), typeSpan = at(402, 410)
  const type = { kind: "property", name: "type", value: "dynamic",
    span: at(397, 410), nameSpan: at(397, 401), valueSpan: typeSpan }
  const column = { name: "Column", span: columnSpan, tagSpan: at(290, 291), origin, attributes: [],
    children: [item.span, buttonSpan].map(span => ({ kind: "element", span })) }
  const button = { name: "Button", span: buttonSpan, tagSpan: at(395, 396), origin, attributes: [type],
    children: [{ kind: "text", span: at(411, 412) }] }
  forms[0].span.end = 432
  forms[0].callbackSpan.end = columnSpan.end
  owner.children[0].span.end = columnSpan.end + 1
  components.splice(1, 0, column)
  components.splice(4, 0, button)
  const roots = [column.tagSpan, buttonSpan, button.tagSpan, typeSpan, button.children[0].span].map(span => ({ span }))
  function query() {
    return new SourceGraph(facts).query({ revision: facts.revision, roots }).results
      .map(r => r.bindings.filter(b => b.kind !== "clientComponent").map(b => [b.kind, b.form.submitSpan, b.form.submitter]))
  }
  const none = roots.map(() => [])
  assert.deepEqual(query(), none)
  const submitter = { columnSpan, buttonSpan, typeSpan }
  forms[0].submitter = submitter
  forms[1].submitter = submitter
  assert.deepEqual(query(), roots.map(() => [["clientForm", forms[0].submitSpan, submitter]]))
  forms[0].submitter = { columnSpan, buttonSpan, typeSpan: type.nameSpan }
  assert.deepEqual(query(), none)
  forms[0].submitter = submitter
  type.uncertain = true
  assert.deepEqual(query(), none)
})

test("同版更正出现重叠草稿或字段引用时，仅撤下有歧义的主编辑器关联", () => {
  const facts = formFacts()
  const { revision, references, coverage: [report] } = facts
  const graph = new SourceGraph(facts)
  const roots = facts.client.forms.map(f => ({ span: f.fields[0].binding.editorSpan }))
  let version = report.version
  function replace(refs) {
    const coverage = [{ ...report, referenceCount: refs.length, replaces: version, version: ++version }]
    assert.ok(graph.update(revision, { revision, coverage, declarations: [], references: refs }))
    return graph.query({ revision, roots }).results.map(r => r.bindings.some(b => b.kind === "clientFormField"))
  }
  for (const name of ["draft", "note"]) {
    const ref = references.find(r => r.target === name + 200)
    for (const target of [ref.target, name + 500]) {
      assert.deepEqual(replace([...references, { ...ref, target }]), [false, true])
      assert.deepEqual(replace(references), [true, true])
    }
  }
})

test("直接返回的表单项可与回调同尾，不能越界或与回调同位", () => {
  const facts = formFacts()
  const form = facts.client.forms[0]
  const { itemSpan } = form.fields[0].binding
  form.callbackSpan.end = itemSpan.end
  const graph = new SourceGraph(facts)
  const [result] = graph.query({ revision: facts.revision, roots: [{ span: itemSpan }] }).results
  assert.deepEqual(result.bindings.find(b => b.kind === "clientFormField").form.callbackSpan, form.callbackSpan)

  const short = structuredClone(facts)
  short.client.forms[0].callbackSpan.end--
  assert.throws(() => new SourceGraph(short), /表单与本层/)
  itemSpan.start = form.callbackSpan.start
  assert.throws(() => new SourceGraph(facts), /表单与本层/)
})

test("拒绝跨实例拼接、错误编辑器、漏项和错序", () => {
  for (const edit of [
    (a, b) => a.fields[0].binding = b.fields[0].binding,
    (a, b) => a.fields[0].binding.editorSpan = b.fields[0].binding.editorSpan,
    (a, b) => a.draftSpan = b.draftSpan,
    a => a.fields[0].binding.editor = "Switch",
    a => delete a.fields[0].binding,
    a => a.fields.reverse(),
  ]) {
    const facts = formFacts()
    edit(...facts.client.forms)
    assert.throws(() => new SourceGraph(facts), /表单与本层/)
  }
})

test("同一主编辑器不可再接收独立值，变更稿不沿用旧表单位置", () => {
  const facts = formFacts()
  const editor = facts.client.components[2]
  const at = (start, end) => ({ file: editor.span.file, start, end })
  editor.span.end += 14
  editor.attributes.push({ kind: "property", name: "value", value: "dynamic",
    span: at(357, 369), nameSpan: at(357, 362), valueSpan: at(364, 368) })
  assert.throws(() => new SourceGraph(facts), /表单与本层/)
  const first = formFacts()
  const graph = new SourceGraph(first)
  const span = first.client.forms[0].draftSpan
  const query = (revision, offset) => graph.query({ revision, roots: [{ span, offset }] }).results[0]
  const { offset } = query(first.revision)
  const next = formFacts()
  next.revision = next.client.revision = "next"
  for (const row of next.coverage) row.revision = next.revision
  assert(graph.update(first.revision, next))
  assert.equal(query(first.revision).reason, "revision-mismatch")
  assert.equal(query(next.revision, offset).reason, "stale-offset")
  assert(graph.update(next.revision, { revision: "failed", declarations: [], references: [] }))
  assert.equal(query("failed").reason, "span-not-found")
})

function tableFacts() {
  const facts = clientFacts()
  const { client } = facts
  const page = client.pages[0]
  page.span.end = 400
  page.setupSpan.end = 390
  const at = (start, end) => ({ file: page.span.file, start, end })
  const field = (name, start) => {
    const span = at(start, start + 1)
    facts.declarations.push({ id: String(start), name, span })
    return span
  }
  const span = at(230, 365), itemsSpan = at(244, 245), sourceSpan = field("s", 170)
  const keySpan = at(254, 257), columnsSpan = at(269, 360)
  const columns = [
    { span: at(270, 306), colKey: "b", colKeySpan: at(280, 283), titleSpan: at(295, 298),
      declarations: [field("b", 192), field("b", 200)] },
    { span: at(310, 350), colKey: "a", titleSpan: at(320, 323), colKeySpan: at(337, 340),
      declarations: [field("a", 186), field("a", 212)] },
  ]
  const table = { span, itemsSpan, sourceSpan, keySpan, rowKey: "k", columnsSpan,
    declarations: [field("k", 180), field("k", 206)] }
  client.tables = [{ ...table, columns }]
  client.components.push({ name: "Table", origin: { kind: "sdk", importSpan: client.sdk.references[1].span },
    span, tagSpan: at(231, 236), children: [], attributes: [
      { name: "items", span: at(237, 246), nameSpan: at(237, 242), valueSpan: itemsSpan },
      { name: "rowKey", span: at(247, 257), nameSpan: at(247, 253), valueSpan: keySpan },
      { name: "columns", span: at(258, 361), nameSpan: at(258, 265), valueSpan: columnsSpan },
    ].map(a => ({ ...a, kind: "property", value: "dynamic" })) })
  facts.references.push({ target: "170", span: itemsSpan })
  facts.coverage[1].referenceCount++
  return { facts, at, table, columns }
}

test("Web 表格按展示列回查每行原字段和键，字段书写顺序不影响对应", () => {
  const { facts, table, at, columns } = tableFacts()
  const { itemsSpan, sourceSpan, columnsSpan } = table
  const { revision } = facts
  const graph = new SourceGraph(facts)
  const atSite = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
  const from = span => atSite(span).filter(b => b.kind === "clientTableColumn")
  assert.deepEqual(from(columnsSpan).map(b => b.column), columns)
  for (const column of columns) {
    for (const site of [column.span, column.titleSpan, column.colKeySpan, ...column.declarations]) {
      assert.deepEqual(from(site).map(b => [b.table, b.column]), [[table, column]])
    }
  }
  for (const key of table.declarations) {
    assert.deepEqual(atSite(key).find(b => b.kind === "clientTable").table, table)
    assert.deepEqual(from(key), [])
  }
  for (const change of [c => c.declarations.reverse(), c => c.declarations.pop(),
    c => c.colKey = "a", c => c.titleSpan = c.colKeySpan, c => c.declarations[0] = columns[1].declarations[0]]) {
    const copy = structuredClone(facts)
    change(copy.client.tables[0].columns[0])
    assert.throws(() => new SourceGraph(copy), /表格/)
  }
  const repeated = structuredClone(facts)
  for (const column of repeated.client.tables[0].columns) column.declarations[0] = at(185, 188)
  assert.throws(() => new SourceGraph(repeated), /表格/)
  const original = facts.references.filter(r => r.span.file === itemsSpan.file)
  const references = [...original, { target: "180", span: itemsSpan }]
  assert(graph.update(revision, { revision, declarations: [], references,
    coverage: [{ ...facts.coverage[1], referenceCount: references.length, version: 2, replaces: 1 }] }))
  assert.deepEqual(from(columnsSpan), [])
  assert(atSite(sourceSpan).some(b => b.kind === "declaration"))
  assert(graph.update(revision, { revision, declarations: [], references: original,
    coverage: [{ ...facts.coverage[1], version: 3, replaces: 2 }] }))
  assert.deepEqual(from(columnsSpan).map(b => b.column), columns)
})

test("Web 树按子数组和直接父键反查，常量转交改绑只撤下该树", () => {
  const facts = clientFacts(), { client, revision } = facts
  const file = client.entry.file
  const at = (start, end) => ({ file, start, end })
  function field(name, start) {
    const span = at(start, start + 1)
    facts.declarations.push({ id: String(start), name, span })
    return span
  }
  function node(start, end, parent) {
    return { span: at(start, end), keyFieldSpan: field("k", start + 1), keySpan: at(start + 3, start + 6),
      childrenFieldSpan: field("c", start + 7), childrenSpan: at(start + 9, end - 1),
      ...(parent && { parentKeySpan: parent.keySpan }) }
  }
  const a = node(175, 204), b = node(205, 234)
  const nodes = [a, node(185, 197, a), b, node(215, 227, b)]
  const span = at(250, 350), itemsSpan = at(263, 264), keySpan = at(273, 276), childrenKeySpan = at(289, 292)
  const tree = { span, itemsSpan, sourceSpan: field("s", 170), arraySpan: at(174, 235),
    aliases: [{ declaration: field("a", 240), initializer: at(242, 243) }],
    rowKey: "k", keySpan, declarations: [a.keyFieldSpan, b.keyFieldSpan],
    childrenKey: "c", childrenKeySpan, callbackSpan: at(320, 340), rowSpan: field("r", 320) }
  client.trees = [{ ...tree, nodes }]
  client.components.push({ name: "Tree", origin: { kind: "sdk", importSpan: client.sdk.references[0].span },
    span, tagSpan: at(251, 255), children: [{ kind: "expression", span: at(319, 341) }], attributes: [
      { name: "items", span: at(256, 265), nameSpan: at(256, 261), valueSpan: itemsSpan },
      { name: "rowKey", span: at(266, 276), nameSpan: at(266, 272), valueSpan: keySpan },
      { name: "childrenKey", span: at(277, 292), nameSpan: at(277, 288), valueSpan: childrenKeySpan },
      { name: "accessibilityLabel", span: at(293, 316), nameSpan: at(293, 311), valueSpan: at(312, 316) },
    ].map(p => ({ ...p, kind: "property", value: "dynamic" })) })
  const use = at(330, 331)
  facts.references.push({ span: itemsSpan, target: "240" }, { span: tree.aliases[0].initializer, target: "170" },
    { span: use, target: String(tree.rowSpan.start) })
  facts.coverage[0].referenceCount += 3
  const graph = new SourceGraph(facts)
  const bindings = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
  const from = span => bindings(span).filter(b => b.kind === "clientTreeNode").map(b => b.node)
  assert.deepEqual(bindings(use).find(b => b.kind === "clientTree").tree, tree)
  assert(bindings(at(312, 316)).some(b => b.kind === "clientComponent" && b.component.name === "Tree"))
  assert.deepEqual(from(span), nodes)
  assert.deepEqual(from(tree.arraySpan), [a, b])
  assert.deepEqual(from(a.childrenSpan), nodes.slice(0, 2))
  assert.deepEqual(from(nodes[3].keySpan), [nodes[3]])
  assert.deepEqual(from(nodes[3].childrenSpan), [nodes[3]])
  for (const change of [t => t.nodes[3].parentKeySpan = a.keySpan, t => delete t.nodes[1].parentKeySpan,
    t => t.nodes[1].childrenSpan = b.childrenSpan, t => t.nodes.reverse(),
    t => t.nodes[0].childrenFieldSpan = a.keyFieldSpan, t => t.childrenKeySpan = keySpan,
    t => t.declarations.pop()]) {
    const copy = structuredClone(facts)
    change(copy.client.trees[0])
    assert.throws(() => new SourceGraph(copy), /树/)
  }
  function replace(references, version) {
    assert(graph.update(revision, { revision, declarations: [], references,
      coverage: [{ ...facts.coverage[0], referenceCount: references.length, version, replaces: version - 1 }] }))
  }
  replace(facts.references.with(-2, { span: tree.aliases[0].initializer, target: "240" }), 2)
  assert.deepEqual(from(span), [])
  assert(bindings(span).some(b => b.kind === "clientComponent"))
  replace(facts.references, 3)
  assert.deepEqual(from(span), nodes)
  replace([...facts.references, { span: use, target: "170" }], 4)
  assert(!bindings(use).some(b => b.kind === "clientTree"))
  assert.deepEqual(from(span), nodes)
})

test("列表逐项回查原行键和本层回调，引用未查全时保留已知位置", () => {
  const facts = clientFacts()
  const { client, revision } = facts
  const file = client.entry.file
  const pos = (start, end) => ({ file, start, end })
  const span = pos(210, 320), itemsSpan = pos(224, 228), sourceSpan = pos(170, 174)
  const keySpan = pos(237, 241), rowSpan = pos(244, 247), use = pos(250, 253)
  const declarations = [pos(180, 182), pos(192, 194)]
  const list = { span, itemsSpan, sourceSpan, rowKey: "id", keySpan, declarations, callbackSpan: pos(244, 300), rowSpan }
  client.lists = [list]
  client.components.push({ name: "List", origin: { kind: "sdk", importSpan: client.sdk.references[0].span },
    span, tagSpan: pos(211, 215), attributes: [
      { kind: "property", name: "items", span: pos(217, 229), nameSpan: pos(217, 222), valueSpan: itemsSpan, value: "dynamic" },
      { kind: "property", name: "rowKey", span: pos(230, 241), nameSpan: pos(230, 236), valueSpan: keySpan, value: "dynamic" },
    ], children: [{ kind: "expression", span: pos(243, 301) }] })
  facts.declarations.push({ id: "rows", name: "rows", span: sourceSpan }, { id: "row", name: "row", span: rowSpan },
    ...declarations.map((span, i) => ({ id: "key" + i, name: "id", span })))
  facts.references.push({ target: "rows", span: itemsSpan }, { target: "row", span: use })
  facts.coverage[0].referenceCount += 2
  const graph = new SourceGraph(facts)
  const roots = [span, itemsSpan, sourceSpan, keySpan, ...declarations, list.callbackSpan, rowSpan, use].map(span => ({ span }))
  for (const result of graph.query({ revision, roots }).results) {
    assert.deepEqual(result.bindings.filter(b => b.kind === "clientList").map(b => b.list), [list])
  }
  for (const change of [{ rowKey: "other" }, { keySpan: itemsSpan }, { rowSpan: sourceSpan },
    { declarations: declarations.toReversed() }]) {
    client.lists = [{ ...list, ...change }]
    assert.throws(() => new SourceGraph(facts), /列表/)
  }
  client.lists = [list]
  facts.coverage[0].status = "incomplete"
  facts.references.pop()
  assert.throws(() => new SourceGraph(facts))
  facts.coverage[0].referenceCount--
  const [row, key] = new SourceGraph(facts).query({ revision, roots: [{ id: "row", file }, { span: keySpan }] }).results
  assert.equal(row.scope.status, "incomplete")
  assert.equal(row.verifiedZero, false)
  assert.ok(key.bindings.some(b => b.kind === "clientList"))
})

test("App 索引段只关联直属列表，集合改绑时保留另一段和原组件", () => {
  const facts = clientFacts("app"), { client, revision } = facts
  const file = client.entry.file, origin = { kind: "sdk", importSpan: client.sdk.references[0].span }
  const at = (start, end) => ({ file, start, end })
  const child = span => ({ kind: "element", span })
  const attr = (name, valueSpan) => ({ kind: "property", name, valueSpan, value: "dynamic",
    span: at(valueSpan.start - 9, valueSpan.end), nameSpan: at(valueSpan.start - 9, valueSpan.start - 3) })
  const owner = at(200, 492), sections = []
  client.indexLists = [{ span: owner, sections }]
  client.lists = []
  for (const [i, start] of [[220, 170], [350, 180]]) {
    const span = at(i, i + 129), valueSpan = at(i + 24, i + 27), labelSpan = at(i + 37, i + 40)
    const listSpan = at(i + 41, i + 111), itemsSpan = at(i + 56, i + 57), keySpan = at(i + 68, i + 71)
    const sourceSpan = at(start, start + 1), rowSpan = at(i + 74, i + 75)
    sections.push({ span, valueSpan, labelSpan, listSpan })
    client.components.push({ name: "IndexSection", origin, span, tagSpan: at(i + 1, i + 13),
      attributes: [attr("value", valueSpan), attr("label", labelSpan)], children: [child(listSpan)] },
      { name: "List", origin, span: listSpan, tagSpan: at(i + 42, i + 46),
        attributes: [attr("items", itemsSpan), attr("rowKey", keySpan)],
        children: [{ kind: "expression", span: at(i + 73, i + 103) }] })
    client.lists.push({ span: listSpan, itemsSpan, sourceSpan, keySpan, rowKey: "id", declarations: [at(40, 42)],
      rowSpan, callbackSpan: at(i + 74, i + 102) })
    facts.declarations.push({ id: "s" + i, name: "s" + i, span: sourceSpan }, { id: "r" + i, name: "r", span: rowSpan })
    facts.references.push({ target: "s" + i, span: itemsSpan })
  }
  client.components.unshift({ name: "IndexList", origin, span: owner, tagSpan: at(201, 210),
    attributes: [], children: sections.map(s => child(s.span)) })
  facts.coverage[0].referenceCount += 2
  const graph = new SourceGraph(facts)
  const from = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings
  const indexed = span => from(span).filter(b => b.kind === "clientIndexSection").map(b => b.section)
  const [first, next] = sections
  assert.deepEqual(indexed(owner), sections)
  for (const span of Object.values(first)) assert.deepEqual(indexed(span), [first])
  assert.deepEqual(from(first.listSpan).find(b => b.kind === "clientList").list, client.lists[0])
  for (const key of ["valueSpan", "labelSpan", "listSpan"]) {
    const copy = structuredClone(facts)
    copy.client.indexLists[0].sections[0][key] = next[key]
    assert.throws(() => new SourceGraph(copy), /列表/)
  }
  const references = facts.references.slice()
  references[1] = { ...references[1], target: facts.references[2].target }
  assert(graph.update(revision, { revision, declarations: [], references,
    coverage: [{ ...facts.coverage[0], replaces: 1, version: 2, referenceCount: references.length }] }))
  assert.deepEqual(indexed(owner), [next])
  assert.deepEqual(indexed(first.valueSpan), [])
  assert(from(first.valueSpan).some(b => b.kind === "clientComponent"))
})

function listFixture(target = "wechat") {
  const web = target === "browser"
  const facts = clientFacts(web ? "web" : "app"), { client } = facts
  const { span } = client.pages[0]
  const at = (start, end) => ({ file: span.file, start, end })
  const importSpan = client.sdk.references[1].span
  const rows = [114, 139].map((i, n) => ({
    span: at(i, i + 22), key: String(n), keyFieldSpan: at(i + 1, i + 3), keySpan: at(i + 5, i + 8),
    text: "甲", textFieldSpan: at(i + 10, i + 14), textSpan: at(i + 16, i + 19),
  }))
  const label = { span: at(223, 246), tagSpan: at(224, 228), importSpan, expressionSpan: at(230, 238),
    receiverSpan: at(230, 233), fieldSpan: at(234, 238) }
  const loop = { span: at(180, 255), itemsSpan: at(193, 197), sourceSpan: at(104, 108),
    rowKey: "id", keySpan: at(206, 210), callbackSpan: at(213, 246), rowSpan: at(213, 216) }
  client.lists = [{ ...loop, declarations: rows.map(r => r.keyFieldSpan) }]
  const spec = { ...loop, tagSpan: at(181, 185), importSpan, arraySpan: at(111, 163), rows, textField: "text", text: label }
  const root = { span: at(173, 262), tagSpan: at(174, 178), importSpan, texts: [], list: spec }
  const origin = { kind: "sdk", importSpan }
  client.components = [
    { name: "Page", span: root.span, tagSpan: root.tagSpan, origin, attributes: [], children: [{ kind: "element", span: loop.span }] },
    { name: "List", span: loop.span, tagSpan: spec.tagSpan, origin, attributes: [
      { kind: "property", name: "items", span: at(186, 198), nameSpan: at(186, 191), valueSpan: loop.itemsSpan, value: "dynamic" },
      { kind: "property", name: "rowKey", span: at(199, 210), nameSpan: at(199, 205), valueSpan: loop.keySpan, value: "dynamic" },
    ], children: [{ kind: "expression", span: at(212, 247) }] },
    { name: "Text", span: label.span, tagSpan: label.tagSpan, origin, attributes: [], children: [{ kind: "expression", span: at(229, 239) }] },
  ]
  for (const [id, span, use] of [["rows", loop.sourceSpan, loop.itemsSpan], ["row", loop.rowSpan, label.receiverSpan],
    ["text", rows[0].textFieldSpan, label.fieldSpan]]) {
    facts.declarations.push({ id, name: id, span })
    facts.references.push({ target: id, span: use })
  }
  facts.coverage[1].referenceCount = 3
  return collectionFixture(target, facts, root)
}

function collectionPlan(target, facts, root) {
  const web = target === "browser", { client, revision } = facts
  const { application, sdk, theme, entry } = client
  const { declaration, span, setupSpan, route } = client.pages[0]
  const graph = new SourceGraph(facts)
  const hash = bytes => createHash("sha256").update(bytes).digest("hex")
  const encode = value => Buffer.from(JSON.stringify(value))
  const sources = facts.coverage.map(({ file }) => ({ file, length: span.end + 10, sha256: hash(file) }))
  const source = { entry, sdk, theme, application, sources, initialRoute: client.routes[0] }
  const page = { declaration, span, setupSpan, pathSpan: route.pathSpan }
  const input = encode({ kind: "client", target: client.target, ...source, page: { ...page, path: "/", root } })
  const base = { buildId: "", origin: { ...source, compilerVersion: "test", revision: hash(input) } }
  const plan = web ? { ...base, kind: "webDocument", document: { address: "/", page, body: root } }
    : { ...base, kind: "appNavigation", root: { route: "/", page, content: root } }
  const buildId = plan.buildId = hash(encode(plan))
  return { graph, hash, encode, sources, input, plan, buildId, revision, web }
}

function collectionFixture(target, facts, root) {
  const { graph, hash, encode, sources, input, plan, buildId, revision, web } = collectionPlan(target, facts, root)
  const spec = root.list ?? root.table ?? root.tree, { rows, text: label } = spec
  const js = "pages/home/index.js", view = web ? "app/page.jsx" : "pages/home/index.wxml"
  const paths = web ? ["app/layout.jsx", "app/base.css", "package.json", "next.config.mjs", "pnpm-lock.yaml", "pnpm-workspace.yaml"]
    : ["app.js", "app.json", "app.wxss", "pages/home/index.json"]
  const generated = new Map(paths.map(path => [path, Buffer.alloc(0)]))
  const sites = new Map()
  function mark(path, parts) {
    const bytes = []
    sites.set(path, parts.map(([kind, span, token]) => {
      const start = bytes.length
      bytes.push(...Buffer.from(token))
      return { kind, span, start, end: bytes.length }
    }))
    generated.set(path, Buffer.from(bytes))
  }
  if (root.tree) {
    mark(view, [["tree", spec.tagSpan, "Outline"]])
    mark("app/Tree.jsx", [["label", spec.labelSpan, JSON.stringify(spec.label)], ...spec.nodes.flatMap((n, i) => [
      ["node", n.keySpan, String(i)],
      ...(n.parentKeySpan ? [["parent", n.parentKeySpan, "1"]] : []),
      ["text", n.textSpan, JSON.stringify(n.text)],
    ])])
  } else if (root.table) {
    mark(view, [["table", spec.tagSpan, "table"],
      ...spec.columns.flatMap(c => [["column", c.colKeySpan, "th"], ["title", c.titleSpan, JSON.stringify(c.title)]]),
      ...rows.flatMap(r => [["row", r.span, "tr"],
        ...r.cells.flatMap(c => [["cell", c.fieldSpan, "td"], ["text", c.textSpan, JSON.stringify(c.text)]])])])
  } else if (web) {
    mark(view, [["list", spec.tagSpan, "ol"], ...rows.flatMap(r =>
      [["read", label.expressionSpan, "li"], ["text", r.textSpan, JSON.stringify(r.text)]])])
  } else {
    mark(js, [...rows.map(r => ["text", r.textSpan, JSON.stringify(r.text)]),
      ["rowKey", spec.keySpan, "rowsHost"], ["items", spec.itemsSpan, "texts"]])
    mark(view, [["list", spec.tagSpan, "view"], ...rows.map((_, i) => ["read", label.expressionSpan, `rows[${i}].text`])])
  }
  const map = () => encode({ buildId, target, files: [...generated].map(([path, bytes]) =>
    ({ path, sha256: hash(bytes), sites: sites.get(path) ?? [] })) })
  const signal = new AbortController().signal
  const basis = { revision, sources, buildId, signal, target, sourceMapSha256: hash(map()) }
  const host = { signal, target, clientBuild: buildId, list: encode(spec) }
  const files = { ...(!web && { host }), plan: encode(plan), input, sourceMap: map(), generated }
  return { graph, facts, files, basis, sites, rows, js, view, map, hash, query: { span: label?.expressionSpan ?? spec.tagSpan } }
}

function tableFixture() {
  const { facts, table, columns, at } = tableFacts()
  const { span, tagSpan, origin } = facts.client.components[0]
  const { importSpan } = origin
  const { declarations, ...site } = table
  const value = s => at(s.end + 1, s.end + 4)
  const rows = [at(179, 198), at(199, 218)].map((span, i) => ({
    span, key: String(i), keyFieldSpan: declarations[i], keySpan: value(declarations[i]),
    cells: columns.map(c => ({ field: c.colKey, fieldSpan: c.declarations[i],
      text: "甲", textSpan: value(c.declarations[i]) })),
  }))
  const root = { span: at(223, 378), tagSpan: at(224, 228), importSpan, texts: [],
    table: { ...site, tagSpan, importSpan, rows, arraySpan: at(177, 220),
      columns: columns.map(({ declarations, ...c }) => ({ ...c, title: "乙" })) } }
  facts.client.components.unshift({ name: "Page", span: root.span, tagSpan: root.tagSpan, origin,
    attributes: [], children: [{ kind: "element", span }] })
  return { facts, root, rows, at }
}

test("浏览器表格按列和原项核生成区间，同标题、同文不能互换", () => {
  const { facts, root, rows, at } = tableFixture()
  const { graph, files, basis, view, sites, query, map, hash } = collectionFixture("browser", facts, root)
  const read = listGenerated(graph, files, () => basis)
  for (const entry of sites.get(view)) {
    const expected = [{ path: view, ...entry }]
    assert.deepEqual(read({ span: entry.span }), expected)
    assert.deepEqual(read({ path: view, offset: entry.start }), expected)
  }
  assert.deepEqual(read({ span: rows[0].keySpan }), [])
  assert.throws(() => locateGenerated(graph, basis, files, query))
  const typed = structuredClone(facts)
  const [source] = typed.client.tables
  for (const [i, field] of [source, ...source.columns].entries()) {
    const span = at(30 + i * 10, 31 + i * 10)
    typed.declarations.push({ span, name: field.colKey ?? field.rowKey, id: "type" + i })
    field.declarations = [span]
  }
  const typedGraph = new SourceGraph(typed), lookup = typedGraph.query.bind(typedGraph)
  const batches = []
  typedGraph.query = request => {
    if (request.roots.length > 1) batches.push(request.roots.length)
    return lookup(request)
  }
  const explicit = listGenerated(typedGraph, files, () => basis)
  assert.deepEqual(explicit({ span: source.columns[0].declarations[0] }), [])
  assert.deepEqual(batches, [6])
  for (const row of rows) {
    const field = { span: row.cells[0].fieldSpan }
    assert.deepEqual(explicit(field), read(field))
  }
  const last = rows.at(-1).cells.at(-1)
  typed.declarations.find(d => d.span.start === last.fieldSpan.start).name = "b"
  assert.equal(listGenerated(new SourceGraph(typed), files, () => basis)(query), undefined)
  for (const kind of ["title", "row", "cell", "text"]) {
    const copy = JSON.parse(map())
    const [a, b] = copy.files.find(f => f.path === view).sites.filter(s => s.kind === kind)
    const old = a.span
    a.span = b.span
    b.span = old
    const sourceMap = Buffer.from(JSON.stringify(copy))
    const current = { ...basis, sourceMapSha256: hash(sourceMap) }
    assert.equal(listGenerated(graph, { ...files, sourceMap }, () => current)(query), undefined)
  }
  let checks = 0, changed = false
  const late = listGenerated(graph, files, () => {
    if (++checks === 3) changed = graph.update(facts.revision, { revision: facts.revision, declarations: [], references: [],
      coverage: [{ ...facts.coverage[1], replaces: 1, version: 2, referenceCount: 0 }] })
    return basis
  })
  assert.equal(late(query), undefined)
  assert(changed)
  assert.equal(read(query), undefined)
})

function treeFixture() {
  const facts = clientFacts(), { client } = facts
  const at = (start, end) => ({ file: client.pages[0].span.file, start, end })
  const importSpan = client.sdk.references[1].span, origin = { kind: "sdk", importSpan }
  function node(i, end, parent) {
    return { span: at(i, end), keyFieldSpan: at(i + 1, i + 2), keySpan: at(i + 3, i + 6),
      textFieldSpan: at(i + 7, i + 8), textSpan: at(i + 9, i + 12),
      childrenFieldSpan: at(i + 13, i + 14), childrenSpan: at(i + 15, end - 1),
      ...(parent && { parentKeySpan: parent.keySpan }) }
  }
  const a = node(110, 128), b = node(129, 189)
  const nodes = [a, b, node(145, 163, b), node(164, 182, b)]
  const tree = { span: at(200, 294), itemsSpan: at(212, 213), sourceSpan: at(104, 105),
    rowKey: "k", keySpan: at(222, 225), arraySpan: at(109, 190), childrenKey: "c",
    childrenKeySpan: at(238, 241), callbackSpan: at(267, 286), rowSpan: at(267, 268) }
  client.trees = [{ ...tree, declarations: [a.keyFieldSpan, b.keyFieldSpan], nodes }]
  const text = { span: at(270, 286), tagSpan: at(271, 275), importSpan, expressionSpan: at(277, 280),
    receiverSpan: at(277, 278), fieldSpan: at(279, 280) }
  const spec = { ...tree, text, textField: "v", tagSpan: at(201, 205), importSpan, label: "甲", labelSpan: at(261, 264),
    nodes: nodes.map((n, i) => ({ ...n, key: String(i), text: "乙" })) }
  client.pages[0].span.end = 308
  client.pages[0].setupSpan.end = 306
  const root = { span: at(193, 302), tagSpan: at(194, 198), importSpan, texts: [], tree: spec }
  const attr = (name, start, valueSpan) => ({ kind: "property", name, valueSpan, value: "dynamic",
    span: at(start, valueSpan.end), nameSpan: at(start, start + name.length) })
  client.components = [
    { name: "Page", origin, span: root.span, tagSpan: root.tagSpan, attributes: [], children: [{ kind: "element", span: tree.span }] },
    { name: "Tree", origin, span: tree.span, tagSpan: spec.tagSpan, children: [{ kind: "expression", span: at(266, 287) }],
      attributes: [attr("items", 206, tree.itemsSpan), attr("rowKey", 215, tree.keySpan),
        attr("childrenKey", 226, tree.childrenKeySpan), attr("accessibilityLabel", 242, spec.labelSpan)] },
    { name: "Text", origin, span: text.span, tagSpan: text.tagSpan, attributes: [], children: [{ kind: "expression", span: at(276, 281) }] },
  ]
  for (const [id, name, span, use] of [["s", "s", tree.sourceSpan, tree.itemsSpan], ["r", "r", tree.rowSpan, text.receiverSpan],
    ["a", "v", a.textFieldSpan], ["b", "v", b.textFieldSpan, text.fieldSpan]]) {
    facts.declarations.push({ id, name, span })
    if (use) facts.references.push({ target: id, span: use })
  }
  facts.coverage[1].referenceCount = 3
  return { facts, root, text, nodes, a, b }
}

test("浏览器树按直接父项及共同读取定位同文，转绑到另一处同名声明时失效", () => {
  const { facts, root, text, nodes, a, b } = treeFixture()
  const { revision } = facts
  const { graph, basis, files, map, hash } = collectionFixture("browser", facts, root)
  const read = listGenerated(graph, files, () => basis)
  assert.deepEqual(read({ span: b.keySpan }).map(s => s.kind), ["node", "parent", "parent"])
  const hits = read({ span: text.expressionSpan })
  assert.deepEqual(hits.map(s => s.span), nodes.map(n => n.textSpan))
  for (const hit of hits) {
    assert.deepEqual(read({ path: hit.path, offset: hit.start }), [hit])
    assert.deepEqual(hit.readSpan, text.expressionSpan)
  }
  const query = { span: a.textSpan }
  assert.deepEqual(read(query), [hits[0]])
  assert.throws(() => clientArtifact(graph, basis, true, files), /客户端产物/)
  const copy = JSON.parse(map())
  const [one, two] = copy.files.flatMap(f => f.sites).filter(s => s.kind === "text")
  const first = one.span
  one.span = two.span
  two.span = first
  const sourceMap = Buffer.from(JSON.stringify(copy))
  const changed = { ...basis, sourceMapSha256: hash(sourceMap) }
  assert.equal(listGenerated(graph, { ...files, sourceMap }, () => changed)(query), undefined)
  const other = new SourceGraph(facts)
  const change = (id, version) => graph.update(revision, { revision, declarations: [],
    references: facts.references.slice(1).with(-1, { target: id, span: text.fieldSpan }),
    coverage: [{ ...facts.coverage[1], version, replaces: version - 1 }] })
  assert(change("a", 2))
  assert.equal(read(query), undefined)
  assert.equal(listGenerated(graph, files, () => basis)(query), undefined)
  assert.deepEqual(listGenerated(other, files, () => basis)(query), [hits[0]])
  assert(change("b", 3))
  assert.deepEqual(listGenerated(graph, files, () => basis)(query), [hits[0]])
})

test("固定与状态列表逐跳核对原赋值，更正缺失、改绑或歧义时只撤下本列表", () => {
  for (const state of [false, true]) for (const indirect of [false, true]) {
    const { facts } = listFixture()
    const { client, revision } = facts
    const [list] = client.lists
    const { sourceSpan, itemsSpan } = list
    const pos = (start, end) => ({ file: sourceSpan.file, start, end })
    const setter = pos(110, 113), key = pos(42, 44)
    if (state) client.states = [{ owner: client.pages[0].declaration, span: pos(118, 128), initialSpan: pos(125, 127),
      bindings: [sourceSpan, setter] }]
    list.declarations = [key]
    facts.declarations.push({ id: "setter", name: "set", span: setter }, { id: "key", name: list.rowKey, span: key })
    const path = [itemsSpan]
    if (indirect) {
      list.aliases = [155, 135].map(start => ({ declaration: pos(start, start + 4), initializer: pos(start + 7, start + 11) }))
      for (const { declaration, initializer } of list.aliases) {
        const id = String(declaration.start)
        facts.declarations.push({ id, name: "rows", span: declaration })
        facts.references.find(r => r.target === "rows").target = id
        facts.references.push({ target: "rows", span: initializer })
        path.push(initializer)
      }
      facts.coverage[1].referenceCount += list.aliases.length
    }
    const graph = new SourceGraph(facts)
    const bindings = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
    const has = (span, kind) => bindings(span).some(b => b.kind === kind)
    const report = facts.coverage[1]
    const original = facts.references.filter(r => r.span.file === sourceSpan.file)
    let version = report.version
    function correct(references) {
      const coverage = [{ ...report, replaces: version, version: ++version, referenceCount: references.length }]
      assert.ok(graph.update(revision, { revision, declarations: [], references, coverage }))
    }
    for (const span of path) {
      const other = original.filter(r => r.span !== span)
      const wrong = { target: "setter", span }
      const repeated = original.find(r => r.span === span)
      for (const refs of [other, [...other, wrong], [...original, wrong], [...original, repeated]]) {
        assert.ok(has(span, "clientList"))
        correct(refs)
        for (const site of [sourceSpan, itemsSpan, key]) assert.ok(!has(site, "clientList"))
        assert.ok(has(key, "declaration") && has(sourceSpan, state ? "clientState" : "declaration") &&
          has(itemsSpan, "clientComponent"))
        correct(original)
        assert.ok(has(key, "clientList"))
      }
    }
  }
})

test("iOS 空索引段保留直属列表、标题与类型原位，不能借用同名列或普通列表能力", () => {
  const facts = clientFacts("app"), { client } = facts
  const { file } = client.pages[0].span, importSpan = client.sdk.references[1].span
  const at = (start, end) => ({ file, start, end })
  const tag = (start, width, end) => ({ span: at(start, end), tagSpan: at(start + 1, start + 1 + width), importSpan })
  const type = at(109, 115), sourceSpan = at(102, 107), itemsSpan = at(191, 196)
  const rowSpan = at(210, 211), keySpan = at(203, 207), receiverSpan = at(223, 224), fieldSpan = at(225, 229)
  const text = { ...tag(216, 4, 237), receiverSpan, fieldSpan, expressionSpan: at(223, 229) }
  const site = { span: at(178, 246), sourceSpan, itemsSpan, keySpan, rowKey: "id", rowSpan, callbackSpan: at(210, 237) }
  const list = { ...tag(178, 4, 246), ...site, arraySpan: at(118, 120), textField: "text", text }
  const section = { span: at(140, 261), valueSpan: at(160, 163), labelSpan: at(171, 174), listSpan: list.span }
  const part = { ...tag(140, 12, 261), valueSpan: section.valueSpan, labelSpan: section.labelSpan,
    value: "x", label: "X", emptyTypeSpan: type, list }
  const indexList = { ...tag(128, 9, 276), sections: [part] }
  const root = { ...tag(121, 4, 287), texts: [], indexList }
  const child = ({ span }) => ({ kind: "element", span })
  const property = (name, valueSpan) => ({ kind: "property", name, valueSpan, value: "dynamic",
    nameSpan: at(valueSpan.start - 6, valueSpan.start - 1), span: at(valueSpan.start - 6, valueSpan.end) })
  function sdk(name, { span, tagSpan }, children, attributes = []) {
    return { name, span, tagSpan, origin: { kind: "sdk", importSpan }, attributes, children }
  }
  client.components = [
    sdk("Page", root, [child(indexList)]), sdk("IndexList", indexList, [child(part)]),
    sdk("IndexSection", part, [child(list)], [property("value", section.valueSpan), property("label", section.labelSpan)]),
    sdk("List", list, [{ kind: "expression", span: at(209, 238) }], [property("items", itemsSpan), property("rowKey", keySpan)]),
    sdk("Text", text, [{ kind: "expression", span: at(222, 230) }]),
  ]
  client.indexLists = [{ span: indexList.span, sections: [section] }]
  client.lists = [{ ...site, declarations: [at(26, 28)] }]
  facts.declarations.push({ id: "items", name: "items", span: sourceSpan }, { id: "row", name: "r", span: rowSpan },
    { id: "text", name: "text", span: at(30, 34) }, { id: "other", name: "text", span: at(40, 44) })
  const refs = [{ target: "items", span: itemsSpan }, { target: "row", span: receiverSpan }, { target: "text", span: fieldSpan }]
  facts.references.push(...refs)
  const report = facts.coverage[1]
  report.referenceCount = refs.length
  const { graph, hash, encode, sources, input, plan, buildId, revision } = collectionPlan("iOS", facts, root)
  const required = { content: true, text: true, button: false, disabled: false, loading: false,
    navigate: false, parameter: false, list: true, indexList: true }
  const sites = [client.pages[0].declaration, root.tagSpan, indexList.tagSpan, part.tagSpan, list.tagSpan]
    .map((span, i) => ({ kind: ["page", "content", "indexList", "indexSection", "list"][i], span }))
  function open(target = "iOS") {
    const manifest = encode({ version: 1, target, entry: 1, buildId, sdkAbi: client.sdk.abi, theme: client.theme.digest,
      required, pages: [{ route: "/", references: [1, 2, 3, 4, 5], bytes: 44, sha256: "a".repeat(64) }] })
    const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages: [sites] })
    const basis = { revision, target, buildId, sources, manifestSha256, sourceMapSha256: hash(sourceMap),
      signal: new AbortController().signal }
    const files = { input, plan: encode(plan), manifest, sourceMap }
    const failure = { page: 0, reference: 4, reason: "Reference" }
    assert.throws(() => locateNativeFailure(graph, basis, files, failure))
    const locate = nativeListFailure(graph, files, () => basis)
    return reference => locate({ ...failure, reference })
  }
  const locate = open(), query = graph.query.bind(graph), batches = []
  graph.query = request => {
    batches.push(request.roots.map(root => root.span))
    return query(request)
  }
  assert.deepEqual(locate(4).section, section)
  assert.ok(batches.some(batch => [itemsSpan, receiverSpan, fieldSpan].every(s => batch.some(b => b.start === s.start))))
  assert.deepEqual(locate(5).emptyTypeSpan, type)
  assert.equal(open()(6), undefined)
  assert.equal(open("android")(4), undefined)
  delete required.indexList
  assert.equal(open()(4), undefined)
  required.indexList = true
  assert(graph.update(revision, { revision, declarations: [], references: [...refs.slice(0, 2), { target: "other", span: fieldSpan }],
    coverage: [{ ...report, version: 2, replaces: 1 }] }))
  assert.equal(locate(5), undefined)
  assert(graph.update(revision, { revision, declarations: [], references: refs,
    coverage: [{ ...report, version: 3, replaces: 2 }] }))
  assert.equal(locate(5), undefined)
  assert.deepEqual(open()(5).emptyTypeSpan, type)
})

function desktopFixture({ facts, root }, kind, bytes, nodes) {
  const { graph, hash, encode, sources, input, plan, buildId, revision } = collectionPlan("browser", facts, root)
  const sites = [{ kind: "page", span: plan.document.page.declaration }, { kind: "content", span: root.tagSpan },
    { kind, span: root[kind].tagSpan }, ...nodes]
  const page = { route: "/", references: sites.map((_, i) => i + 1), bytes, sha256: "a".repeat(64) }
  const required = { content: true, text: true, button: false, disabled: false, loading: false,
    navigate: false, parameter: false, [kind]: true }
  const reason = "Reference"
  function open(target = "macOS", mapped = sites) {
    const manifest = encode({ version: 1, target, entry: 1, buildId, sdkAbi: plan.origin.sdk.abi,
      theme: plan.origin.theme.digest, required, pages: [page] })
    const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages: [mapped] })
    const basis = { revision, target, buildId, sources, manifestSha256, sourceMapSha256: hash(sourceMap),
      signal: new AbortController().signal }
    const files = { input, plan: encode(plan), manifest, sourceMap }
    const locate = nativeListFailure(graph, files, () => basis)
    return reference => locate({ page: 0, reference, reason })
  }
  return { open, required, sites, reason }
}

test("桌面树按前序原键定位整项和直接父键，同文项与根项分开", () => {
  const fixture = treeFixture()
  const { root, nodes, text, b } = fixture
  const { open, required, sites, reason } = desktopFixture(fixture, "tree", 84,
    nodes.map(n => ({ kind: "treeNode", span: n.keySpan })))
  const lookup = open()
  assert.deepEqual(lookup(3).labelSpan, root.tree.labelSpan)
  assert.equal(lookup(5).parentKeySpan, undefined)
  const { span: nodeSpan, keySpan, ...fields } = nodes[2]
  assert.deepEqual(lookup(6), { scope: "site", reason, kind: "treeNode", span: keySpan, direct: true,
    nodeSpan, ...fields, readSpan: text.expressionSpan })
  assert.deepEqual(lookup(7).parentKeySpan, b.keySpan)
  assert.equal(open("linux", sites.with(5, sites[6]).with(6, sites[5]))(3), undefined)
  assert.equal(open("windows", sites.with(5, { kind: "treeNode", span: nodeSpan }))(6), undefined)
  assert.equal(open("android")(3), undefined)
  delete required.tree
  required.table = true
  assert.equal(open()(3), undefined)
})

test("桌面表格从引用定位同项原键、原列和单元格，不能借用列表能力或交换同文", () => {
  const fixture = tableFixture()
  const { root, rows } = fixture
  const { columns, keySpan: rowKeySpan } = root.table
  const { open, required, sites, reason } = desktopFixture(fixture, "table", 101, [
    ...columns.map(c => ({ kind: "tableColumn", span: c.colKeySpan })),
    ...rows.flatMap(row => [{ kind: "tableRow", span: row.span },
      ...row.cells.map(cell => ({ kind: "tableCell", span: cell.textSpan }))])])
  const lookup = open()
  assert.equal(lookup(3).direct, true)
  assert.deepEqual(lookup(4).titleSpan, columns[0].titleSpan)
  const { span, keySpan, keyFieldSpan, cells } = rows[1]
  assert.deepEqual(lookup(9), { scope: "site", reason, kind: "tableRow", span, direct: false, rowKeySpan, keyFieldSpan, keySpan })
  assert.deepEqual(lookup(10), { scope: "site", reason, kind: "tableCell", span: cells[0].textSpan, direct: false,
    rowSpan: span, keySpan, colKeySpan: columns[0].colKeySpan, titleSpan: columns[0].titleSpan, fieldSpan: cells[0].fieldSpan })
  assert.equal(open("iOS")(3), undefined)
  for (const [a, b] of [[3, 4], [6, 7], [6, 9]]) {
    const changed = sites.slice()
    changed[a] = sites[b]
    changed[b] = sites[a]
    assert.equal(open("linux", changed)(3), undefined)
  }
  required.text = false
  assert.equal(open("windows")(4), undefined)
  required.text = true
  delete required.table
  required.list = true
  assert.equal(open()(3), undefined)
})

test("原生只读列表按清单逐行定位，同文不共用原项，改绑与撤权使旧定位失效", () => {
  const encode = value => Buffer.from(JSON.stringify(value))
  for (const target of ["macOS", "iOS"]) {
    const { graph, facts, files, basis, hash, rows } = listFixture(target === "macOS" ? "browser" : "wechat")
    const plan = JSON.parse(files.plan), root = plan.document ?? plan.root, body = root.body ?? root.content
    const required = { content: true, text: true, button: false, disabled: false, loading: false,
      navigate: false, parameter: false, list: true }
    const sites = [{ kind: "page", span: root.page.declaration }, { kind: "content", span: body.tagSpan },
      { kind: "list", span: body.list.tagSpan }, ...rows.map(({ span }) => ({ kind: "listRow", span }))]
    const page = { route: "/", references: [1, 2, 3, 4, 5], bytes: 49, sha256: "a".repeat(64) }
    const failure = { page: 0, reason: "Encoding", reference: 4 }
    function open() {
      const manifest = encode({ version: 1, target, buildId: basis.buildId, sdkAbi: plan.origin.sdk.abi,
        theme: plan.origin.theme.digest, entry: 1, required, pages: [page] })
      const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages: [sites] })
      const approved = { ...basis, target, manifestSha256, sourceMapSha256: hash(sourceMap) }
      const data = { ...files, manifest, sourceMap }
      return { approved, data, lookup: nativeListFailure(graph, data, () => approved) }
    }
    const { approved, data, lookup } = open()
    assert.throws(() => locateNativeFailure(graph, approved, data, failure))
    assert.equal(nativeListFailure(graph, data, () => undefined), undefined)
    assert.deepEqual(lookup({ ...failure, reference: null }), { scope: "unknown", reason: "Encoding" })
    assert.equal(lookup({ ...failure, reference: 3 }).direct, true)
    for (const [i, { key, text, ...locations }] of rows.entries()) {
      assert.deepEqual(lookup({ ...failure, reference: 4 + i }), {
        scope: "site", reason: "Encoding", kind: "listRow", direct: false, ...locations,
        rowKeySpan: body.list.keySpan, readSpan: body.list.text.expressionSpan,
      })
    }
    sites.splice(3, 2, sites[4], sites[3])
    assert.equal(open().lookup(failure), undefined)
    sites.splice(3, 2, sites[4], sites[3])
    required.list = false
    assert.equal(open().lookup(failure), undefined)
    required.list = true
    const other = { ...approved }
    let calls = 0
    assert.equal(nativeListFailure(graph, data, () => ++calls < 3 ? approved : other)(failure), undefined)
    const refs = facts.references.slice(1, -1)
    let checks = 0, changed = false
    const late = nativeListFailure(graph, data, () => {
      if (++checks === 3) changed = graph.update(facts.revision, { revision: facts.revision, declarations: [], references: refs,
        coverage: [{ ...facts.coverage[1], replaces: 1, version: 2, referenceCount: refs.length }] })
      return approved
    })
    assert.equal(late(failure), undefined)
    assert(changed)
    assert.equal(lookup(failure), undefined)
  }
})

test("浏览器列表逐行展开同一读取，核全套模板和当前批准，不能借用行窗口", () => {
  const { graph, files, basis, sites, rows, view, map, hash, query, facts } = listFixture("browser")
  const open = (data = files, current = basis) => listGenerated(graph, data, () => current)
  const lookup = open()
  const [tag, first, a, second, b] = sites.get(view)
  assert.deepEqual(lookup(query), [first, second].map(site => ({ path: view, ...site })))
  assert.deepEqual(lookup({ path: view, offset: tag.start }), [{ path: view, ...tag }])
  assert.deepEqual(lookup({ span: rows[1].textSpan }), [{ path: view, ...b }])
  for (const span of [rows[0].keySpan, facts.client.lists[0].keySpan, facts.client.lists[0].itemsSpan]) {
    assert.deepEqual(lookup({ span }), [])
  }
  assert.throws(() => locateGenerated(graph, basis, files, query))
  assert.equal(open({ ...files, host: listFixture().files.host })(query), undefined)
  const incomplete = new Map(files.generated)
  incomplete.delete("next.config.mjs")
  assert.equal(open({ ...files, generated: incomplete })(query), undefined)
  ;[a.span, b.span] = [b.span, a.span]
  const sourceMap = map()
  assert.equal(open({ ...files, sourceMap }, { ...basis, sourceMapSha256: hash(sourceMap) })(query), undefined)
  const live = new AbortController()
  const read = open(files, { ...basis, signal: live.signal })
  live.abort()
  assert.equal(read(query), undefined)
  assert.equal(open()(query).length, 2)
  assert.equal(read(query), undefined)
})

test("微信列表逐项定位同文及重复的读取表达式，换位或撤回源引用时整件失效", () => {
  const { graph, facts, files, basis, sites, rows, js, view, map, hash, query } = listFixture()
  const open = () => listGenerated(graph, files, () => basis)
  const lookup = open()
  assert.deepEqual(lookup(query), sites.get(view).slice(1).map(site => ({ path: view, ...site })))
  for (const [i, row] of rows.entries()) {
    const site = sites.get(js)[i]
    assert.deepEqual(lookup({ span: row.textSpan }), [{ path: js, ...site }])
    assert.deepEqual(lookup({ path: js, offset: site.start + 1 }), [{ path: js, ...site }])
    assert.deepEqual(lookup({ span: row.keySpan }), [])
  }
  assert.throws(() => locateGenerated(graph, basis, files, query))
  const [a, b] = sites.get(js)
  ;[a.span, b.span] = [b.span, a.span]
  const sourceMap = map()
  const changed = { ...basis, sourceMapSha256: hash(sourceMap) }
  assert.equal(listGenerated(graph, { ...files, sourceMap }, () => changed)(query), undefined)
  const references = facts.references.slice(1)
  function replace(version, refs) {
    assert(graph.update(facts.revision, { revision: facts.revision, declarations: [], references: refs,
      coverage: [{ ...facts.coverage[1], replaces: version, version: version + 1, referenceCount: refs.length }] }))
  }
  replace(1, references.slice(0, -1))
  assert.equal(lookup(query), undefined)
  replace(2, references)
  assert.equal(lookup(query), undefined)
  assert.equal(open()(query).length, 2)
})

test("行窗口绑定逐次核原件、宿主与末次资格，重授不能复用旧实例", () => {
  const { graph, files, basis, query } = listFixture()
  assert.equal(listGenerated(graph, files, () => undefined), undefined)
  for (const change of [{ input: files.plan }, { host: { ...files.host, list: files.input } },
    { host: { ...files.host, clientBuild: "other" } }, { host: { ...files.host, signal: new AbortController().signal } }]) {
    assert.equal(listGenerated(graph, { ...files, ...change }, () => basis)(query), undefined)
  }
  let checks = 0
  const late = listGenerated(graph, files, () => ++checks === 3 ? undefined : basis)
  assert.equal(late(query), undefined)
  assert.equal(late(query), undefined)
  assert.equal(listGenerated(graph, files, () => basis)(query).length, 2)
})

function navigationFacts(platform) {
  const facts = clientFacts(platform)
  const { client } = facts
  const [source] = client.pages
  const at = (start, end) => ({ file: source.span.file, start, end })
  source.hooks = [{ name: "onLoad", span: at(230, 245) }]
  const target = at(310, 316)
  facts.declarations.push({ id: "dest", name: "Dest", span: target })
  client.pages.push({ declaration: target, span: at(317, 410), setupSpan: at(370, 409), hooks: [],
    route: { span: at(325, 366), pathSpan: at(331, 336), params: [{ name: "key", span: at(345, 357) }] } })
  client.navigations = [150, 180].map(start => {
    facts.references.push({ target: "dest", span: at(start + 3, start + 7) })
    return { span: at(start, start + 25), routeSpan: at(start + 3, start + 13), target,
      source: source.declaration, params: [{ name: "key", span: at(120, 123), valueSpan: at(120, 123) }] }
  })
  facts.coverage[1].referenceCount = 2
  return facts
}

test("共享参数分别反查每次导航，生命周期位置只关联声明页", () => {
  const facts = navigationFacts()
  const { revision, client } = facts
  const [source, dest] = client.pages
  const [first] = client.navigations
  const graph = new SourceGraph(facts)
  const query = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings
  for (const site of [first.params[0].span, dest.declaration, dest.route.pathSpan, dest.route.params[0].span, source.declaration]) {
    assert.deepEqual(query(site).filter(b => b.kind === "clientNavigation").map(b => b.navigation), client.navigations)
  }
  for (const site of [first.span, first.routeSpan]) assert.deepEqual(query(site).map(b => b.navigation), [first])
  assert.deepEqual(query(source.hooks[0].span).map(b => b.page), [source])
  delete source.route
  assert.ok(query(source.declaration).some(b => b.page?.route))
})

test("导航按目标原引用、来源和参数声明核实，不能借用其他页的位置", () => {
  for (const change of [
    (a, b) => a.hooks[0].span = b.setupSpan,
    (a, b) => delete b.route,
    (a, b, n) => n.target = a.declaration,
    (a, b, n) => n.source = b.declaration,
    (a, b, n) => n.routeSpan.start++,
    (a, b, n) => n.params[0].name = "other",
    (a, b, n) => n.params.pop(),
    (a, b, n) => n.params[0].valueSpan = b.span,
  ]) {
    const facts = navigationFacts()
    const { pages, navigations } = facts.client
    change(...pages, navigations[0])
    assert.throws(() => new SourceGraph(facts), /页面/)
  }
})

test("入口和导航的页引用有同名歧义时撤下关联，更正后恢复", () => {
  for (const i of [0, 1]) {
    const facts = navigationFacts("app")
    const { revision, client, coverage, references, declarations } = facts
    const { file } = coverage[i]
    const refs = references.filter(r => r.span.file === file)
    const page = declarations.find(d => d.id === refs[0].target)
    declarations.push({ id: "other", name: page.name, span: { file, start: 1, end: 5 } })
    const graph = new SourceGraph(facts)
    const update = (version, rows) => graph.update(revision, {
      revision, declarations: [], references: rows,
      coverage: [{ ...coverage[i], referenceCount: rows.length, version, replaces: version - 1 }],
    })
    const span = i ? client.navigations[0].span : client.routes[0].span
    const query = () => graph.query({ revision, roots: [{ span }, { span: page.span }] }).results
    assert.ok(update(2, [...refs, { ...refs[0], target: "other" }]))
    const [route, declaration] = query()
    assert.equal(route.kind, "gap")
    assert.equal(declaration.bindings[0].declaration.id, page.id)
    assert.ok(update(3, refs))
    assert.equal(query()[0].bindings[0].kind, i ? "clientNavigation" : "clientRoute")
  }
})

function resultNavigationFacts() {
  const facts = navigationFacts()
  const { pages: [, page], navigations } = facts.client
  const at = (start, end) => ({ file: page.span.file, start, end })
  page.span = at(317, 445)
  page.route.span = at(325, 381)
  page.setupSpan = at(382, 444)
  page.route.result = [{ name: "id", span: at(358, 379), nameSpan: at(358, 360) }]
  facts.declarations.push({ id: "result", name: "id", span: at(358, 360) })
  facts.references.push({ target: "result", span: at(210, 212) })
  facts.coverage[1].referenceCount++
  for (const call of navigations) call.awaitSpan = { ...call.span, start: call.span.start - 5 }
  facts.client.finishes = [{ span: at(405, 440), source: page.declaration,
    fields: [{ name: "id", span: at(415, 417), valueSpan: at(415, 417) }] }]
  return facts
}

test("导航结果按本页字段关联每处等待与返回，读取只沿现行的唯一声明追溯", () => {
  const facts = resultNavigationFacts()
  const { revision, client, references, coverage } = facts
  const [source, page] = client.pages
  const [finish] = client.finishes
  const graph = new SourceGraph(facts)
  const at = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
  const read = references.at(-1).span
  const key = at(read)[0].declaration.span
  const field = page.route.result[0].span
  for (const call of client.navigations) assert.deepEqual(at(call.awaitSpan).map(b => b.navigation), [call])
  for (const position of [key, field, page.declaration]) {
    assert.deepEqual(at(position).filter(b => b.kind === "clientNavigation").map(b => b.navigation), client.navigations)
    assert.deepEqual(at(position).filter(b => b.kind === "clientFinish").map(b => b.finish), [finish])
  }
  assert.deepEqual(at(finish.fields[0].valueSpan).map(b => b.finish), [finish])
  assert.ok(!at(source.declaration).some(b => b.kind === "clientFinish"))
  const report = coverage[1]
  function correct(version, target) {
    const rows = references.slice(1, -1)
    if (target) rows.push({ target, span: read })
    assert(graph.update(revision, { revision, declarations: [], references: rows,
      coverage: [{ ...report, referenceCount: rows.length, version, replaces: version - 1 }] }))
  }
  correct(2, "page")
  assert.deepEqual(at(read).map(b => b.declaration.span), [source.declaration])
  correct(3)
  assert.deepEqual(at(read), [])
  assert.deepEqual(at(finish.span).map(b => b.finish), [finish])
  correct(4, "result")
  assert.deepEqual(at(read).map(b => b.declaration.span), [key])
  facts.declarations.push({ id: "other", name: "id", span: key })
  const ambiguous = new SourceGraph(facts)
  const results = ambiguous.query({ revision, roots: [{ span: key }, { span: field }] }).results
  assert.deepEqual(results[0].bindings.map(b => b.kind), ["declaration", "declaration"])
  assert.ok(results[1].bindings.some(b => b.kind === "clientFinish"))
})

test("转义结果字段名沿原标记和确切区间核对，等宽异名不接入", () => {
  const facts = resultNavigationFacts()
  const result = facts.client.pages[1].route.result[0]
  const declaration = facts.declarations.find(d => d.id === "result")
  result.rawName = String.raw`\u0069d`
  result.nameSpan.end = 365
  declaration.span = result.nameSpan
  const roots = [{ span: result.nameSpan }, { span: result.span }]
  for (const name of [result.rawName, "otherId"]) {
    declaration.name = name
    const { results } = new SourceGraph(facts).query({ revision: facts.revision, roots })
    const roles = row => row.bindings.filter(b => b.kind !== "declaration").map(b => b.kind)
    assert.deepEqual(roles(results[1]), ["clientPage", "clientNavigation", "clientNavigation", "clientFinish"])
    assert.deepEqual(roles(results[0]), name === result.rawName ? roles(results[1]) : [])
  }
})

test("导航结果须有原等待、所属页和完整字段，不能借用普通导航或入口页", () => {
  for (const change of [
    (source, page, call) => delete call.awaitSpan,
    (source, page, call) => call.awaitSpan = call.span,
    (source, page, call) => delete call.source,
    (source, page, call) => call.references = [page.declaration],
    (source, page, call, finish) => finish.source = source.declaration,
    (source, page, call, finish) => finish.fields[0].name = "key",
    (source, page, call, finish) => finish.fields.pop(),
    (source, page, call, finish) => finish.fields.push(finish.fields[0]),
    (source, page) => page.route.result[0].span = page.route.params[0].span,
    (source, page) => delete page.route.result,
    (source, page) => page.route.result[0].nameSpan.start++,
    (source, page) => page.route.result[0].nameSpan.end++,
    source => source.route.result = [{ name: "id", span: { ...source.route.span, start: 86, end: 94 },
      nameSpan: { ...source.route.span, start: 86, end: 88 } }],
  ]) {
    const facts = resultNavigationFacts()
    const { pages, navigations, finishes } = facts.client
    change(...pages, navigations[0], finishes[0])
    assert.throws(() => new SourceGraph(facts), /页面/)
  }
})

test("导航和返回只撤下转交引用失效的调用，原引用恢复后可重查", () => {
  const facts = resultNavigationFacts()
  const { client, revision, coverage } = facts
  const { file } = coverage[1]
  const at = (start, end) => ({ file, start, end })
  const [first, second] = client.navigations
  const [finish] = client.finishes
  const local = at(111, 116)
  facts.declarations.push({ id: "local", name: "relay", span: local })
  first.references = [at(150, 152), at(130, 135)]
  finish.references = [at(412, 417)]
  finish.fields = [{ name: "id", span: at(389, 398), valueSpan: at(394, 398) }]
  const entries = [...first.references, ...finish.references]
  for (const span of entries) facts.references.push({ span, target: "local" })
  const refs = facts.references.slice(1)
  coverage[1].referenceCount = refs.length
  const g = new SourceGraph(facts)
  const calls = site => (g.query({ revision, roots: [{ span: site }] }).results[0].bindings ?? [])
    .flatMap(b => b.navigation ?? b.finish ?? [])
  const target = client.pages[1].route.result[0].span
  const all = [first, second, finish]
  let version = 1
  const update = rows => {
    const change = { ...coverage[1], replaces: version, version: ++version, referenceCount: rows.length }
    assert(g.update(revision, { revision, declarations: [], references: rows, coverage: [change] }))
  }
  for (const span of [...entries, refs[0].span]) {
    const lost = span === finish.references[0] ? finish : first
    const without = refs.filter(r => r.span !== span)
    const other = { span, target: "page" }
    for (const rows of [without, [...without, other], [other, ...refs], [...refs, other]]) {
      update(rows)
      assert.deepEqual(calls(target), all.filter(c => c !== lost))
      assert.deepEqual(calls(lost.span), [])
      update(refs)
      assert.deepEqual(calls(target), all)
    }
  }
})

function stateFacts() {
  const facts = clientFacts()
  const { client } = facts
  const owner = client.pages[0].declaration
  const at = (start, end) => ({ file: owner.file, start, end })
  const binding = at(115, 116)
  client.states = [
    { owner, span: at(120, 131), initialSpan: at(129, 130), bindings: [binding] },
    { owner, span: at(140, 155), initialSpan: at(149, 154), bindings: [] },
  ]
  facts.declarations.push({ id: "local", name: "x", span: binding }, { id: "inner", name: "x", span: at(190, 191) })
  facts.references.push({ target: "local", span: at(170, 171) }, { target: "inner", span: at(200, 201) })
  facts.coverage[1].referenceCount = 2
  return facts
}

test("只映射本次状态绑定及其原引用，未绑定调用仍可从所属声明反查", () => {
  const facts = stateFacts()
  const { client, revision } = facts
  const [first, second] = client.states
  const graph = new SourceGraph(facts)
  const query = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings.filter(b => b.kind === "clientState")
  assert.deepEqual(query(first.owner).map(b => b.state), client.states)
  assert.deepEqual(query(second.initialSpan).map(b => b.state), [second])
  const [ref] = query(facts.references[1].span)
  assert.deepEqual(ref.binding, first.bindings[0])
  assert.deepEqual(ref.state, first)
  assert.deepEqual(query(facts.references[2].span), [])
  assert.equal(graph.update(revision, { revision: "next", declarations: [], references: [] }), true)
  assert.equal(graph.query({ revision: "next", roots: [{ span: first.span }] }).results[0].kind, "gap")
})

test("状态调用不能借用其他声明、越界初值或重复绑定", () => {
  for (const change of [
    (a, b) => a.initialSpan = b.initialSpan,
    (a, b) => b.bindings = a.bindings,
    a => a.owner = a.bindings[0],
    a => a.bindings[0].start--,
  ]) {
    const facts = stateFacts()
    const [a, b] = structuredClone(facts.client.states)
    change(a, b)
    facts.client.states = [a, b]
    assert.throws(() => new SourceGraph(facts), /状态调用/)
  }
})

function callFacts() {
  const facts = clientFacts()
  const { revision, client } = facts
  const at = (start, end) => ({ file: client.entry.file, start, end })
  const call = { name: "load", operationId: "00000000-0000-4000-8000-000000000003",
    span: at(200, 222), requestSpan: at(200, 207), operationSpan: at(208, 212), inputSpan: at(214, 221) }
  facts.consumer = { revision, status: "checked", calls: [call], installation: {
    consumerProjectId: client.application.id, declarationSha256: "a".repeat(64), mapSha256: "b".repeat(64),
    files: [{ name: "index.js", sha256: "c".repeat(64) }],
  } }
  return facts
}

test("同次已核消费调用按四处原位置反查，失败或局部缺证不发布联合事实", () => {
  const facts = callFacts()
  const { revision, client } = facts
  const [call] = facts.consumer.calls
  const roots = [call.span, call.requestSpan, call.operationSpan, call.inputSpan].map(span => ({ span }))
  const graph = new SourceGraph(facts)
  for (const result of graph.query({ revision, roots }).results) {
    assert.deepEqual(result.bindings.map(b => [b.kind, b.call]), [["clientCall", call]])
  }
  for (const edit of [f => delete f.client, f => f.consumer.status = "incomplete",
    f => f.consumer.revision = "other", f => delete f.consumer.installation.files,
    f => f.coverage[0].status = "incomplete"]) {
    const copy = structuredClone(facts)
    edit(copy)
    assert.ok(new SourceGraph(copy).query({ revision, roots }).results.every(r => r.kind === "gap"))
  }
  for (const edit of [c => c.installation.consumerProjectId = client.packages[1].id,
    c => c.calls.push(call), c => c.calls[0].inputSpan = call.operationSpan,
    c => { for (const key of ["span", "requestSpan", "operationSpan", "inputSpan"]) c.calls[0][key].file = "other.ts" }]) {
    const copy = structuredClone(facts)
    edit(copy.consumer)
    assert.throws(() => new SourceGraph(copy))
  }
  assert.ok(graph.update(revision, { revision: "failed", declarations: [], references: [] }))
  assert.ok(graph.query({ revision: "failed", roots }).results.every(r => r.kind === "gap"))
})

test("赋值按原项反查同一处简写，更正转交引用后只撤下失去依据的关联", () => {
  const facts = callFacts()
  const { revision, consumer, coverage } = facts
  const [call] = consumer.calls
  const at = (start, end) => ({ file: call.span.file, start, end })
  const shared = at(168, 175)
  const first = { inputIndex: 0, fieldPath: "items.value", itemSpan: at(189, 190), nameSpan: shared, valueSpan: shared }
  const last = { ...first, inputIndex: 2, itemSpan: at(195, 196) }
  call.assignments = [first, last]
  facts.declarations.push({ id: "a", name: "a", span: at(160, 161) }, { id: "b", name: "b", span: at(162, 163) })
  facts.references.push({ target: "a", span: at(181, 182) })
  coverage[0].referenceCount++
  const graph = new SourceGraph(facts)
  const query = (span, offset) => graph.query({ revision, roots: [{ span, offset }] }).results[0]
  const found = query(shared)
  assert.deepEqual(found.bindings.map(b => [b.kind, b.span, b.assignment]),
    [first, last].map(a => ["clientAssignment", call.span, a]))
  assert.deepEqual(query(last.itemSpan).bindings.map(b => b.assignment), [last])
  assert.deepEqual(query(call.span).bindings[0].call, call)
  function correct(version, references) {
    assert.ok(graph.update(revision, { revision, declarations: [], references,
      coverage: [{ ...coverage[0], version, replaces: version - 1, referenceCount: references.length }] }))
  }
  correct(2, [facts.references[0], { ...facts.references[1], target: "b" }])
  assert.equal(query(shared).reason, "span-not-found")
  const direct = query(call.inputSpan).bindings[0].call
  assert.equal(direct.assignments, undefined)
  assert.deepEqual(direct.span, call.span)
  correct(3, facts.references)
  assert.equal(query(shared, found.offset).reason, "stale-offset")
  assert.deepEqual(query(call.inputSpan).bindings[0].call.assignments, [first, last])
  correct(4, [...facts.references, structuredClone(facts.references[1])])
  assert.equal(query(shared).reason, "span-not-found")
  assert.equal(query(call.span).bindings[0].call.assignments, undefined)
  correct(5, facts.references)
  assert.deepEqual(query(call.span).bindings[0].call.assignments, [first, last])
  for (const invalid of [[], null, [last, first], [first, first], [{ ...first, inputIndex: -1 }],
    [{ ...first, nameSpan: at(198, 199) }], [{ ...first, valueSpan: { ...shared, file: "other.ts" } }],
    [{ ...first, itemSpan: call.requestSpan }], [{ ...first, value: true }]]) {
    call.assignments = invalid
    assert.throws(() => new SourceGraph(facts))
  }
})

function requestFacts() {
  const facts = callFacts()
  const { client } = facts
  const at = (start, end) => ({ file: client.pages[0].declaration.file, start, end })
  const hook = at(115, 140), event = at(170, 186)
  client.pages[0].hooks = [{ name: "onShow", span: hook }]
  client.components.push({ name: "Button", origin: { kind: "sdk", importSpan: client.sdk.references[1].span },
    span: at(150, 193), tagSpan: at(151, 157), children: [],
    attributes: [{ kind: "property", name: "onClick", value: "dynamic",
      span: at(160, 187), nameSpan: at(160, 167), valueSpan: event }] })
  client.requests = [{ span: facts.consumer.calls[0].span, origins: [
    { kind: "lifecycle", span: hook, via: [at(125, 131), at(104, 110)] },
    { kind: "event", span: event, via: [at(178, 184)] },
  ] }]
  facts.declarations.push({ id: "first", name: "run", span: at(240, 243) },
    { id: "second", name: "run", span: at(251, 254) })
  facts.references.push({ target: "first", span: at(125, 128) }, { target: "second", span: at(104, 107) },
    { target: "second", span: at(178, 181) })
  facts.coverage[1].referenceCount = 3
  return facts
}

test("组件常量右值和命名空间成员分别复核原引用，撤下对应使用点和转交请求", () => {
  for (const namespace of [false, true]) {
    const facts = requestFacts()
    const { revision, client } = facts
    const report = facts.coverage[1]
    const at = (start, end) => ({ file: report.file, start, end })
    const view = { id: "view", name: "View", span: at(30, 34) }
    const alias = { id: "alias", name: "Left", span: at(40, 44) }
    const tagSpan = at(201, namespace ? 210 : 205)
    const use = at(201, 205), last = namespace ? at(206, 210) : at(49, 53)
    const references = namespace ? [use, last] : [last]
    client.components.push({ name: view.name, span: at(200, 229), tagSpan, attributes: [], children: [],
      origin: { kind: "source", declaration: view.span, references } })
    facts.declarations.push(view, alias)
    const edge = { span: last, target: view.id }
    const handler = at(178, 181)
    client.requests[0].origins[1] = { kind: "event", span: handler, via: [], handlerReferences: [handler, use, last] }
    client.components[0].attributes[0].valueSpan = handler
    facts.references.push({ span: use, target: alias.id }, edge)
    report.referenceCount += 2
    const refs = facts.references.filter(r => r.span.file === report.file)
    const graph = new SourceGraph(facts)
    const verify = (present, index = graph) => {
      const links = span => index.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
      for (const span of [last, view.span]) {
        assert.deepEqual(links(span).filter(b => b.kind === "clientComponentUse").map(b => b.tagSpan), present ? [tagSpan] : [])
      }
      const call = links(client.requests[0].span)
      assert.deepEqual(call.filter(b => b.kind === "clientRequest").map(b => b.origin.kind),
        present ? ["lifecycle", "event"] : ["lifecycle"])
    }
    verify(true)
    const wrong = r => r === edge ? { span: last, target: "first" } : r
    verify(false, new SourceGraph({ ...facts, references: facts.references.map(wrong) }))
    let version = report.version
    for (const span of [use, last]) {
      const changed = refs.map(r => r.span === span ? { span, target: "first" } : r)
      for (const inputs of [refs.filter(r => r.span !== span), changed, refs]) {
        assert.ok(graph.update(revision, { revision, declarations: [], references: inputs,
          coverage: [{ ...report, replaces: version, version: ++version, referenceCount: inputs.length }] }))
        verify(inputs === refs)
      }
    }
  }
})

test("共用具名 setup 时分别复核页面，最后一处撤下才失去钩子来源", () => {
  const facts = requestFacts()
  const { client, revision } = facts
  const [page] = client.pages
  const report = facts.coverage[1]
  const at = (start, end) => ({ file: report.file, start, end })
  const fn = { id: "setup", name: "setup", span: at(92, 97) }
  const other = { id: "other", name: "setup", span: { ...client.entry, start: 35, end: 40 } }
  const first = { target: fn.id, span: at(341, 346) }, second = { target: fn.id, span: at(406, 411) }
  const wrong = { ...first, target: other.id }
  page.declaration = at(300, 305)
  facts.declarations[0].span = page.declaration
  client.routes[0].declaration = page.declaration
  page.span = at(306, 360)
  page.route = { span: at(312, 335), pathSpan: at(316, 325), params: [] }
  page.setupReference = { span: first.span, declaration: fn.span }
  const next = { declaration: at(370, 375), span: at(376, 426), setupSpan: page.setupSpan, hooks: page.hooks,
    setupReference: { span: second.span, declaration: fn.span } }
  client.pages.push(next)
  facts.declarations.push(fn, other, { id: "next", name: "Other", span: next.declaration })
  const refs = facts.references.filter(r => r.span.file === report.file)
  facts.references.push(first, second)
  report.referenceCount += 2
  const graph = new SourceGraph(facts)
  const atSite = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
  const pages = span => atSite(span).filter(b => b.kind === "clientPage").map(b => b.page.declaration)
  const [hook, event] = client.requests[0].origins
  const call = facts.consumer.calls[0].operationSpan
  let version = report.version
  function verify(expected, ...uses) {
    const references = [...refs, ...uses]
    assert.ok(graph.update(revision, { revision, declarations: [], references,
      coverage: [{ ...report, replaces: version, version: ++version, referenceCount: references.length }] }))
    assert.deepEqual(pages(hook.span), expected)
    assert.deepEqual(pages(fn.span), expected)
    assert.deepEqual(atSite(call).map(b => b.kind === "clientRequest" ? b.origin : b.kind),
      expected.length ? ["clientCall", hook, event] : ["clientCall", event])
  }
  assert.deepEqual(pages(first.span), [page.declaration])
  verify([next.declaration], wrong, second)
  assert.deepEqual(atSite(first.span), [{ kind: "reference", declaration: other }])
  verify([next.declaration], first, wrong, second)
  verify([next.declaration], second)
  verify([])
  verify([page.declaration], first)
  verify([page.declaration, next.declaration], first, second)
})

test("常量展开失效时撤下对应事件或资源使用，保留独立调用和资源声明", () => {
  for (const facts of [requestFacts(), resourceFacts("web", true)]) {
    const { client, revision } = facts
    const [control] = client.components
    const file = control.span.file
    const at = (start, end) => ({ file, start, end })
    const properties = control.attributes
    const valueSpan = at(273, 279)
    control.span = at(260, 290)
    control.tagSpan = at(261, 267)
    control.attributes = [{ kind: "spread", span: at(269, 280), valueSpan, dynamic: false, properties }]
    facts.declarations.push({ id: "props", name: "values", span: facts.consumer ? at(142, 148) : at(165, 171) })
    const report = facts.coverage.find(c => c.file === file)
    const references = facts.references.filter(r => r.span.file === file)
    facts.references.push({ target: "props", span: valueSpan })
    report.referenceCount++
    const graph = new SourceGraph(facts)
    const kinds = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings?.map(b => b.kind) ?? []
    const pos = properties[0].valueSpan
    assert.deepEqual(kinds(pos), ["clientComponent", facts.consumer ? "clientRequest" : "clientResourceUse"])
    assert.ok(graph.update(revision, { revision, declarations: [], references,
      coverage: [{ ...report, version: 2, replaces: 1, referenceCount: references.length }] }))
    assert.deepEqual(kinds(pos), [])
    if (facts.consumer) assert.deepEqual(kinds(facts.consumer.calls[0].span), ["clientCall", "clientRequest"])
    else assert.deepEqual(kinds(client.resources.entries[0].declaration), ["declaration", "clientResource"])
  }
})

test("同版更正完成后重核入口与跨文件请求，拒绝旧游标、迟到及夹带的消费事实", () => {
  const facts = requestFacts()
  const { revision, client } = facts
  const references = facts.references.filter(r => r.span.file === client.entry.file)
  const graph = new SourceGraph(facts)
  const query = (span, offset) => graph.query({ revision, roots: [{ span, offset }] }).results[0]
  const call = facts.consumer.calls[0].span
  const hook = client.requests[0].origins[0].span
  const entry = query(client.entry), origin = query(hook), request = query(call)
  const other = client.routes[0].declaration
  const patch = (version, status, refs) => ({ revision, declarations: [], references: refs,
    coverage: [{ ...facts.coverage[0], version, replaces: version - 1, status, referenceCount: refs.length }] })
  const pending = patch(2, "pending", [])
  assert.ok(graph.update(revision, pending))
  assert.equal(query(call).reason, "coverage-pending")
  assert.equal(query(other).bindings[0].kind, "declaration")
  assert.equal(query(hook).kind, "gap")
  const checked = patch(3, "checked", references)
  // 外部改写原对象和替换报告都不能篡改本次编译保留的入口和消费依据。
  client.requests[0].origins = []
  facts.consumer.status = "incomplete"
  assert.equal(graph.update(revision, { ...checked, consumer: facts.consumer }), false)
  assert.ok(graph.update(revision, checked))
  assert.equal(graph.update(revision, pending), false)
  for (const [span, before] of [[client.entry, entry], [hook, origin], [call, request]]) {
    assert.deepEqual(query(span).bindings, before.bindings)
    assert.equal(query(span, before.offset).reason, "stale-offset")
  }
  assert.ok(graph.update(revision, patch(4, "checked", [])))
  assert.equal(query(client.entry).kind, "gap")
  assert.equal(query(call).kind, "gap")
  assert.equal(query(other).bindings[0].kind, "declaration")
  assert.ok(graph.update(revision, patch(5, "incomplete", references)))
  assert.equal(query(call).kind, "gap")
  assert.deepEqual(query(client.entry).bindings, entry.bindings)
  assert.ok(graph.update(revision, patch(6, "checked", references)))
  assert.deepEqual(query(hook).bindings, origin.bindings)
})

test("同版重建状态关联跟随更正后的引用位置", () => {
  const facts = stateFacts()
  const { revision, references } = facts
  const graph = new SourceGraph(facts)
  const old = references[1].span
  const moved = { ...old, start: old.start + 1, end: old.end + 1 }
  const corrected = [{ ...references[1], span: moved }, references[2]]
  assert.ok(graph.update(revision, { revision, declarations: [], references: corrected,
    coverage: [{ ...facts.coverage[1], version: 2, replaces: 1 }] }))
  const [removed, actual] = graph.query({ revision, roots: [{ span: old }, { span: moved }] }).results
  assert.equal(removed.reason, "span-not-found")
  assert.deepEqual(actual.bindings.map(b => b.kind), ["reference", "clientState"])
})

test("跨文件请求按同次调用区分生命周期和事件路径，保留实际转调顺序", () => {
  const facts = requestFacts()
  const [call] = facts.consumer.calls
  const [site] = facts.client.requests
  const graph = new SourceGraph(facts)
  const query = span => graph.query({ revision: facts.revision, roots: [{ span }] }).results[0]
    .bindings.filter(b => b.kind === "clientRequest")
  for (const span of [call.span, call.requestSpan, call.operationSpan, call.inputSpan]) {
    assert.deepEqual(query(span).map(x => x.origin), site.origins)
  }
  for (const origin of site.origins) {
    for (const span of [origin.span, ...origin.via]) {
      const [link] = query(span)
      assert.deepEqual(link.span, call.span)
      assert.deepEqual(link.origin, origin)
      assert.ok(!("operationId" in link || "call" in link))
    }
  }
  facts.client.requests[0].origins = []
  const [result] = new SourceGraph(facts).query({ revision: facts.revision, roots: [{ span: call.span }] }).results
  assert.deepEqual(result.bindings.map(b => b.kind), ["clientCall"])
})

test("独立数值和时间控件按 SDK 子路径反查，只关联本次 onChange 请求", () => {
  for (const name of ["DatePicker", "TimePicker", "InputNumber"]) {
    const facts = requestFacts()
    const { client, revision } = facts
    const [picker] = client.components
    const subpath = { ...picker.span, start: 30, end: 47 }
    client.sdk.references.push({ ...client.sdk.references[1], span: subpath })
    picker.name = name
    picker.origin.importSpan = subpath
    const [change] = picker.attributes
    change.name = "onChange"
    change.nameSpan.end = change.nameSpan.start + change.name.length
    const graph = new SourceGraph(facts)
    const roots = [subpath, change.valueSpan].map(span => ({ span }))
    const [source, event] = graph.query({ revision, roots }).results
    assert.deepEqual(source.bindings.map(b => b.kind), ["clientSdk", "clientComponentUse"])
    assert.equal(source.bindings[1].name, name)
    assert.deepEqual(event.bindings.find(b => b.kind === "clientRequest").span, facts.consumer.calls[0].span)
    change.name = "value"
    assert.throws(() => new SourceGraph(facts), /请求来源/)
  }
})

test("同一请求按 Dialog 的确认和取消分别反查，只保留本次已证的回调", () => {
  const facts = requestFacts()
  const { client, revision } = facts
  const [dialog] = client.components
  const at = (start, end) => ({ file: dialog.span.file, start, end })
  const [hook, confirm] = client.requests[0].origins
  const cancel = { kind: "event", span: at(199, 205), via: hook.via }
  client.requests[0].origins = [confirm, cancel]
  dialog.name = "Dialog"
  dialog.span.end = 210
  Object.assign(dialog.attributes[0], { name: "onConfirm", nameSpan: at(159, 168), span: at(159, 187) })
  dialog.attributes.push({ kind: "property", name: "onCancel", value: "dynamic",
    span: at(188, 206), nameSpan: at(188, 196), valueSpan: cancel.span })
  const coverage = facts.coverage[1]
  const references = facts.references.filter(r => r.span.file === coverage.file)
  facts.references.push({ target: "first", span: cancel.span })
  coverage.referenceCount++
  const graph = new SourceGraph(facts)
  const origins = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings
    .filter(b => b.kind === "clientRequest").map(b => b.origin)
  const call = facts.consumer.calls[0]
  assert.deepEqual(origins(call.span), [confirm, cancel])
  for (const origin of [confirm, cancel]) assert.deepEqual(origins(origin.span), [origin])
  assert.ok(graph.update(revision, { revision, declarations: [], references, coverage: [
    { ...coverage, replaces: 1, version: 2, referenceCount: references.length }] }))
  assert.deepEqual(origins(cancel.span), [])
  assert.deepEqual(origins(call.span), [confirm])
  dialog.attributes[1].uncertain = true
  assert.throws(() => new SourceGraph(facts), /请求来源/)
})

test("事件表达式内的实际引用和常量转交逐处反查，改绑只撤下该事件", () => {
  const facts = requestFacts()
  const { revision, client } = facts
  const [hook, event] = client.requests[0].origins
  const { file } = event.span
  const wrapped = { file, start: 178, end: 181 }, alias = { file, start: 212, end: 215 }
  const coverage = facts.coverage[1]
  event.via = []
  facts.references.push({ target: "first", span: alias })
  coverage.referenceCount++
  const refs = facts.references.filter(r => r.span.file === file)
  event.handlerReferences = [wrapped, alias]
  const graph = new SourceGraph(facts)
  const origins = span => (graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? [])
    .filter(b => b.kind === "clientRequest").map(b => b.origin)
  const call = facts.consumer.calls[0].span
  let version = coverage.version
  function update(references) {
    assert.ok(graph.update(revision, { revision, declarations: [], references, coverage: [
      { ...coverage, replaces: version, version: ++version, referenceCount: references.length }] }))
  }
  for (const site of [event.span, wrapped, alias]) assert.deepEqual(origins(site), [event])
  for (const ref of refs.slice(-2)) {
    const rest = refs.filter(r => r !== ref)
    const moved = { ...ref, span: { ...ref.span, end: ref.span.end + 1 } }
    const wrong = { ...ref, target: ref.target === "first" ? "second" : "first" }
    for (const changed of [rest, [...rest, moved], [...rest, wrong], [...refs, ref]]) {
      update(changed)
      assert.deepEqual(origins(call), [hook])
      for (const site of [event.span, wrapped, alias]) assert.deepEqual(origins(site), [])
      update(refs)
      assert.deepEqual(origins(call), [hook, event])
    }
  }
  for (const invalid of [[], [alias], [event.span], [wrapped, { ...alias, file: "unknown.ts" }]]) {
    event.handlerReferences = invalid
    assert.throws(() => new SourceGraph(facts), /请求来源/)
  }
})

test("箭头回调分别核对被调函数与实参的常量转交，改绑不影响独立按钮和展示读取", () => {
  const facts = requestFacts()
  const { client, revision } = facts
  const [hook, event] = client.requests[0].origins
  const { file } = event.span
  const at = (start, end) => ({ file, start, end })
  const direct = { kind: "event", span: at(319, 322), via: [] }
  client.requests[0].origins.push(direct)
  client.components.push({ ...client.components.at(-1), span: at(300, 330), tagSpan: at(301, 307),
    attributes: [{ kind: "property", name: "onClick", value: "dynamic",
      span: at(309, 323), nameSpan: at(309, 316), valueSpan: direct.span }] })
  // 只有这条箭头回调经两次转交。被调函数和回调实参各自经过不同的常量。
  const step = event.via[0]
  const chain = [at(178, 181), at(221, 224), at(208, 211)]
  const args = [at(182, 185), at(267, 270), at(280, 283)]
  step.end = 186
  step.calleeReferences = chain
  step.argumentSpan = args[0]
  step.argumentReferences = args
  facts.declarations.push({ id: "relay", name: "run", span: at(214, 217) },
    { id: "arg", name: "arg", span: at(261, 264) }, { id: "via", name: "via", span: at(274, 277) })
  facts.references.push({ target: "relay", span: chain[1] }, { target: "first", span: chain[2] },
    { target: "arg", span: args[0] }, { target: "via", span: args[1] }, { target: "first", span: args[2] },
    { target: "first", span: direct.span })
  const coverage = facts.coverage[1]
  coverage.referenceCount += 6
  const refs = facts.references.filter(r => r.span.file === file)
  const graph = new SourceGraph(facts)
  const call = facts.consumer.calls[0].span
  const query = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
  const origins = span => query(span).filter(b => b.kind === "clientRequest").map(b => b.origin)
  let version = coverage.version
  function replace(references) {
    assert.ok(graph.update(revision, { revision, declarations: [], references, coverage: [
      { ...coverage, replaces: version, version: ++version, referenceCount: references.length }] }))
  }
  const sites = [event.span, step, ...chain, ...args]
  for (const site of sites) assert.deepEqual(origins(site), [event])
  for (const span of [...chain, ...args]) {
    const old = refs.find(r => r.span.start === span.start)
    const wrong = { ...old, target: old.target === "first" ? "second" : "first" }
    const shorter = { ...old, span: { ...span, end: span.end - 1 } }
    for (const patch of [[], [wrong], [shorter], [old, wrong], [wrong, old]]) {
      replace(refs.flatMap(r => r === old ? patch : [r]))
      assert.deepEqual(origins(call), [hook, direct])
      assert.ok(query(call).some(b => b.kind === "clientCall"))
      for (const site of sites) assert.deepEqual(origins(site), [])
      replace(refs)
      assert.deepEqual(origins(call), [hook, event, direct])
    }
  }
  for (const invalid of [[], [chain[0]], chain.slice(1), [chain[0], { ...chain[1], file: "unknown.ts" }]]) {
    step.calleeReferences = invalid
    assert.throws(() => new SourceGraph(facts), /请求来源/)
  }
  step.calleeReferences = chain
  for (const invalid of [{ argumentReferences: chain }, { argumentSpan: undefined },
    { argumentReferences: [at(182, 184), args[1]] }]) {
    event.via[0] = { ...step, ...invalid }
    assert.throws(() => new SourceGraph(facts), /请求来源/)
  }
  event.via[0] = { ...step, start: 177, calleeSpan: chain[0] }
  assert.doesNotThrow(() => new SourceGraph(facts))
  event.via[0].calleeSpan = at(178, 180)
  assert.throws(() => new SourceGraph(facts), /请求来源/)
})

test("同版逐跳复核函数引用，撤掉、同名改绑或歧义只使当条请求来源失效", () => {
  const facts = requestFacts()
  const { revision, client } = facts
  const [call] = facts.consumer.calls
  const [hook, event] = client.requests[0].origins
  // 具名生命周期属性只在末端引用回调。首跳在函数体内，与属性分开。
  hook.span.end = 124
  facts.references.push({ target: "first", span: { ...hook.span, start: 121 } })
  const coverage = facts.coverage[1]
  coverage.referenceCount++
  const graph = new SourceGraph(facts)
  const refs = facts.references.filter(r => r.span.file === coverage.file)
  const query = span => graph.query({ revision, roots: [{ span }] }).results[0]
  const origins = span => (query(span).bindings ?? []).filter(b => b.kind === "clientRequest").map(b => b.origin)
  let version = coverage.version
  function update(references) {
    const patch = { revision, declarations: [], references, coverage: [
      { ...coverage, version: ++version, replaces: version - 1, referenceCount: references.length }] }
    assert.ok(graph.update(revision, patch))
    return patch
  }
  for (const [i, ref] of refs.entries()) {
    const [lost, retained] = i === 2 ? [event, hook] : [hook, event]
    const rest = refs.filter(r => r !== ref)
    const wrong = { ...ref, target: ref.target === "first" ? "second" : "first" }
    const moved = { ...ref, span: { ...ref.span, start: ref.span.start + 1 } }
    for (const change of [rest, [...rest, wrong], [...refs, wrong], [...rest, moved]]) {
      const old = query(call.span)
      const patch = update(change)
      assert.deepEqual(origins(call.inputSpan), [retained])
      assert(query(call.span).bindings.some(b => b.kind === "clientCall"))
      assert.equal(graph.query({ revision, roots: [{ span: call.span, offset: old.offset }] }).results[0].reason, "stale-offset")
      for (const span of [lost.span, ...lost.via]) assert.deepEqual(origins(span), [])
      for (const span of [retained.span, ...retained.via]) assert.deepEqual(origins(span), [retained])
      update(refs)
      assert.equal(graph.update(revision, patch), false)
      assert.deepEqual(origins(call.span), [hook, event])
    }
  }
})

test("缺原函数引用时更正不能补签，需同版完整分析提供依据", () => {
  const facts = requestFacts(), { revision, client } = facts
  const [hook] = client.requests[0].origins
  const coverage = facts.coverage[1]
  const references = facts.references.filter(r => r.span.file === coverage.file)
  facts.references.pop()
  coverage.referenceCount--
  const graph = new SourceGraph(facts)
  const query = () => graph.query({ revision, roots: [{ span: facts.consumer.calls[0].span }] }).results[0]
    .bindings.filter(b => b.kind === "clientRequest").map(b => b.origin)
  assert.deepEqual(query(), [hook])
  assert.ok(graph.update(revision, { revision, declarations: [], references,
    coverage: [{ ...coverage, version: 2, replaces: 1, referenceCount: references.length }] }))
  assert.deepEqual(query(), [hook])
})

test("转交回调按原被调符号和实参定位，括号和成员访问不改变调用范围", () => {
  const facts = requestFacts(), { revision, client } = facts
  const [hook, event] = client.requests[0].origins
  const call = facts.consumer.calls[0].span
  const at = (start, end) => ({ file: hook.span.file, start, end })
  const calleeSpan = at(126, 129), argumentSpan = at(131, 134)
  hook.via[0] = { ...at(123, 135), calleeSpan, argumentSpan }
  // 接收者、成员与交给它的回调是三个独立引用。
  const member = { target: "first", span: calleeSpan }
  const argument = { target: "second", span: argumentSpan }
  facts.references.find(ref => ref.span.start === 125).span = at(124, 125)
  facts.references.push(member, argument)
  const coverage = facts.coverage[1]
  coverage.referenceCount += 2
  const graph = new SourceGraph(facts)
  const atSite = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
  const origins = span => atSite(span).filter(b => b.kind === "clientRequest").map(b => b.origin)
  for (const span of [hook.span, ...hook.via, calleeSpan, argumentSpan]) assert.deepEqual(origins(span), [hook])
  const refs = facts.references.filter(r => r.span.file === coverage.file)
  let version = coverage.version
  function update(references) {
    assert.ok(graph.update(revision, { revision, declarations: [], references, coverage: [
      { ...coverage, version: ++version, replaces: version - 1, referenceCount: references.length }] }))
  }
  for (const ref of [member, argument]) {
    const rest = refs.filter(r => r !== ref)
    const other = { ...ref, target: ref.target === "first" ? "second" : "first" }
    const shorter = { ...ref, span: { ...ref.span, end: ref.span.end - 1 } }
    for (const changed of [rest, [...rest, other], [...refs, other], [...rest, shorter]]) {
      update(changed)
      assert.deepEqual(origins(call), [event])
      assert.ok(atSite(call).some(b => b.kind === "clientCall"))
      assert.deepEqual(origins(hook.span), [])
      update(refs)
      assert.deepEqual(origins(call), [hook, event])
    }
  }
  for (const change of [{ calleeSpan: at(122, 125) }, { argumentSpan: calleeSpan },
    { argumentSpan: { ...argumentSpan, file: client.entry.file } }]) {
    const wrong = structuredClone(facts)
    Object.assign(wrong.client.requests[0].origins[0].via[0], change)
    assert.throws(() => new SourceGraph(wrong), /请求来源/)
  }
})

test("拒绝错配请求、被覆盖或不确定的事件、冒用求值路径和未选转调", () => {
  for (const edit of [
    c => c.requests[0].span = c.entry,
    c => c.requests[0].origins[0].kind = "event",
    c => c.requests[0].origins[1].kind = "row",
    c => c.requests[0].origins[1].via[0].file = "other.ts",
    c => c.components[0].attributes[0].uncertain = true,
    c => c.components[0].attributes[0].name = "other",
    c => {
      const button = c.components[0]
      const at = (start, end) => ({ file: button.span.file, start, end })
      button.span.end = 225
      button.attributes[0].overriddenBy = at(193, 200)
      button.attributes.push({ kind: "property", name: "onClick", value: "dynamic",
        span: at(193, 215), nameSpan: at(193, 200), valueSpan: at(202, 214) })
    },
  ]) {
    const facts = requestFacts()
    edit(facts.client)
    assert.throws(() => new SourceGraph(facts), /请求来源/)
  }
})

function showFixture() {
  const facts = callFacts(), { client, revision, consumer } = facts
  const { application, entry, sdk, theme, target } = client
  const at = (start, end) => ({ file: entry.file, start, end })
  const hookSpan = at(220, 340), bindingSpan = at(190, 191), setterSpan = at(193, 194)
  const page = { declaration: at(161, 166), span: at(168, 403), setupSpan: at(186, 401), pathSpan: at(180, 183) }
  facts.declarations[0].span = client.routes[0].declaration = page.declaration
  client.pages = [{ ...page, hooks: [{ name: "onShow", span: hookSpan }],
    route: { span: at(171, 185), pathSpan: page.pathSpan, params: [] } }]
  const call = consumer.calls[0]
  Object.assign(call, { span: at(248, 308), requestSpan: at(248, 255), operationSpan: at(256, 260), inputSpan: at(262, 307) })
  client.requests = [{ span: call.span, origins: [{ kind: "lifecycle", span: hookSpan, via: [] }] }]
  const sdkImport = sdk.references[0].span
  function component(name, start, end, child) {
    const span = at(start, end), tagSpan = at(start + 1, start + name.length + 1)
    client.components.push({ name, span, tagSpan, origin: { kind: "sdk", importSpan: sdkImport },
      attributes: [], children: [child] })
    return { span, tagSpan, importSpan: sdkImport }
  }
  const body = component("Page", 360, 392, { kind: "element", span: at(366, 382) })
  const { inputSpan, ...request } = call
  const query = { ...request, buildId: "provider", providerApplicationId: "provider", candidateId: "checked",
    resultSpan: at(237, 238), awaitSpan: at(242, 308), input: { name: "id", span: inputSpan,
      nameSpan: at(263, 265), valueSpan: at(267, 305), value: application.id },
    requestImport: { importSpan: at(78, 92), bindingSpan: at(34, 41) },
    operationImport: { importSpan: at(78, 92), bindingSpan: at(43, 47) } }
  facts.declarations.push({ id: "input", name: query.input.name, span: query.input.nameSpan })
  const update = { span: at(310, 338), setterSpan: at(310, 311), expressionSpan: at(312, 337),
    receiverSpan: at(312, 313), objectSpan: at(314, 317), fieldSpan: at(319, 323), fallbackSpan: at(335, 337),
    object: "row", field: "text", kind: "text", fallback: "" }
  const show = { span: at(198, 210), importSpan: sdkImport, initialSpan: at(207, 209), hookSpan, bindingSpan, setterSpan,
    query, update, text: { ...component("Text", 366, 382, { kind: "expression", span: at(372, 375) }), expressionSpan: at(373, 374) } }
  client.states = [{ owner: page.declaration, span: show.span, initialSpan: show.initialSpan, bindings: [bindingSpan, setterSpan] }]
  for (const [id, span, use] of [["read", bindingSpan, show.text.expressionSpan], ["set", setterSpan, update.setterSpan],
    ["result", query.resultSpan, update.receiverSpan]]) {
    facts.declarations.push({ id, name: id, span })
    facts.references.push({ target: id, span: use })
  }
  facts.coverage[0].referenceCount = facts.references.length
  const graph = new SourceGraph(facts)
  const hash = data => createHash("sha256").update(data).digest("hex")
  const encode = data => Buffer.from(JSON.stringify(data))
  const sources = facts.coverage.map(({ file }) => ({ file, length: 410, sha256: hash(file) }))
  const source = { entry, sdk, theme, application, sources, initialRoute: client.routes[0] }
  const projection = { candidateId: "", operations: [{ operationId: call.operationId }] }
  projection.candidateId = hash(encode(projection))
  query.candidateId = projection.candidateId
  const root = { ...body, texts: [], show }
  const input = encode({ kind: "client", target, ...source, page: { ...page, path: "/", root } })
  const plan = { kind: "webDocument", buildId: "", origin: { ...source, compilerVersion: "test", revision: hash(input) },
    document: { address: "/", page, body: root } }
  plan.buildId = hash(encode(plan))
  const files = { input, plan: encode(plan) }
  const { files: installed, ...installation } = consumer.installation
  const candidate = { providerApplicationId: "provider", consumer: { ...consumer, kind: "installation",
    installation, artifacts: { kind: "matched", files: installed } }, contract: { kind: "query",
    input: { kind: "uuid", name: "id" }, output: { kind: "nullableObject", name: "row",
      fields: [{ name: "text", kind: "text", nullable: false }] } },
    input: [{ path: "id", span: field.span }], output: [{ path: "row.text", span: read }] }
  const api = { query: () => ({ results: [{ kind: "operation", origin: call, candidate }] }) }
  const controller = new AbortController()
  const basis = { target, revision, providerRevision: "api", buildId: plan.buildId, sources,
    installation: consumer.installation, signal: controller.signal }
  return { graph, api, files, basis, facts, controller, call, projection, show, hash, encode }
}

test("同次查询回填逐处核对结果、更新函数和列表来源，独立调用保留", () => {
  const { facts, call, show } = showFixture()
  const { client, revision } = facts
  const at = (start, end) => ({ file: client.entry.file, start, end })
  const list = { span: at(360, 401), itemsSpan: at(372, 373), keySpan: at(381, 385),
    sourceSpan: show.bindingSpan, rowKey: "id", declarations: [at(40, 42)],
    callbackSpan: at(388, 393), rowSpan: at(388, 389) }
  client.lists = [list]
  client.components = [{ name: "List", span: list.span, tagSpan: at(361, 365), origin: client.components[0].origin,
    attributes: [
      { kind: "property", name: "items", span: at(365, 374), nameSpan: at(365, 370), valueSpan: list.itemsSpan, value: "dynamic" },
      { kind: "property", name: "rowKey", span: at(375, 385), nameSpan: at(375, 381), valueSpan: list.keySpan, value: "dynamic" },
    ], children: [{ kind: "expression", span: at(387, 394) }] }]
  facts.declarations.push({ id: "row", name: "x", span: list.rowSpan })
  facts.references.find(r => r.target === "read").span = list.itemsSpan
  const update = { querySpan: call.span, resultSpan: show.query.resultSpan, receiverSpan: show.update.receiverSpan,
    memberSpan: at(314, 318), callSpan: at(310, 319), setterSpan: show.update.setterSpan,
    argumentSpan: at(312, 318), stateSpan: show.span }
  const other = { ...update, receiverSpan: at(324, 325), memberSpan: at(326, 330),
    callSpan: at(322, 331), setterSpan: at(322, 323), argumentSpan: at(324, 330) }
  client.listUpdates = [update, other]
  facts.references.push({ target: "set", span: other.setterSpan }, { target: "result", span: other.receiverSpan })
  const refs = facts.references
  const report = facts.coverage[0]
  report.referenceCount = refs.length
  const graph = new SourceGraph(facts)
  const atSite = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings ?? []
  const updates = span => atSite(span).filter(b => b.kind === "clientListUpdate").map(b => b.update)
  for (const site of [call.span, show.hookSpan, show.span, show.bindingSpan, show.setterSpan, update.resultSpan]) {
    assert.deepEqual(updates(site), [update, other])
  }
  for (const site of [update.callSpan, update.setterSpan, update.argumentSpan, update.receiverSpan, update.memberSpan]) {
    assert.deepEqual(updates(site), [update])
  }
  for (const change of [
    f => f.client.pages[0].hooks[0].name = "onLoad",
    f => f.consumer.status = "incomplete",
    f => f.client.listUpdates[0].querySpan = call.requestSpan,
  ]) {
    const altered = structuredClone(facts)
    change(altered)
    const [site] = new SourceGraph(altered).query({ revision, roots: [{ span: update.memberSpan }] }).results
    assert.equal(site.reason, "span-not-found")
  }
  let version = report.version
  function correct(references) {
    const coverage = [{ ...report, version: ++version, replaces: version - 1, referenceCount: references.length }]
    assert.ok(graph.update(revision, { revision, declarations: [], references, coverage }))
  }
  for (const span of [update.receiverSpan, update.setterSpan, list.itemsSpan]) {
    const kept = refs.filter(r => r.span !== span), wrong = { target: span === update.setterSpan ? "result" : "set", span }
    for (const changed of [kept, [...kept, wrong], [...refs, wrong]]) {
      correct(changed)
      assert.deepEqual(updates(call.span), span === list.itemsSpan ? [] : [other])
      assert.deepEqual(updates(update.memberSpan), [])
      assert.ok(atSite(call.span).some(b => b.kind === "clientRequest"))
      correct(refs)
      assert.deepEqual(updates(call.span), [update, other])
    }
  }
})

test("首显只返回位置和用途，查询、安装及回填任一处失效须重新核对", () => {
  const fixture = showFixture()
  const { graph, api, files, facts, controller, call } = fixture
  const { input } = files, { revision } = facts
  let basis = fixture.basis
  const open = () => showSources(graph, api, files, () => basis)
  assert.equal(showSources(graph, api, files, () => undefined), undefined)
  const first = open(), mapped = first()
  assert.deepEqual(mapped.provider, [{ kind: "filter", span: field.span }, { kind: "read", span: read }])
  assert.equal(mapped.client.length, 29)
  for (const site of mapped.client) assert.deepEqual(Object.keys(site), ["kind", "span"])
  controller.abort()
  basis = { ...basis, signal: new AbortController().signal }
  assert.equal(first(), undefined)
  assert.deepEqual(open()(), mapped)
  let checks = 0
  const replaced = showSources(graph, api, files, () => ++checks === 3 ? { ...basis } : basis)
  assert.equal(replaced(), undefined)
  assert.equal(replaced(), undefined)
  const stale = open()
  files.input = Buffer.concat([input, Buffer.from(" ")])
  assert.equal(stale(), undefined)
  files.input = input
  assert.equal(stale(), undefined)
  const changed = structuredClone(facts)
  changed.consumer.installation.mapSha256 = "f".repeat(64)
  assert.equal(showSources(new SourceGraph(changed), api, files, () => basis)(), undefined)
  const references = facts.references.slice(0, -1)
  assert.ok(graph.update(revision, { revision, declarations: [], references, coverage: [
    { ...facts.coverage[0], version: 2, replaces: 1, referenceCount: references.length }] }))
  assert.equal(open()(), undefined)
  assert.ok(graph.query({ revision, roots: [{ span: call.span }] }).results[0].bindings.some(b => b.kind === "clientCall"))
})

test("首显产物须核同一主题来源，色表相同仍区分算法、品牌和显式位置", () => {
  const { facts, api, files, basis, call } = showFixture()
  for (const change of [
    { source: "a".repeat(64) }, { algorithm: "other" }, { brand: "#123457" },
    { span: { ...facts.client.entry, start: 139, end: 148 } }, { digest: "b".repeat(64) },
  ]) {
    const changed = structuredClone(facts)
    Object.assign(changed.client.theme, change)
    const graph = new SourceGraph(changed)
    const [result] = graph.query({ revision: facts.revision, roots: [{ span: call.span }] }).results
    assert.ok(result.bindings.some(b => b.kind === "clientCall"))
    assert.equal(showSources(graph, api, files, () => basis)(), undefined)
  }
})

function listShowFixture() {
  const { facts, show, call, basis, api, files, encode, hash, projection } = showFixture()
  const { client } = facts, { file } = client.entry
  const at = (start, end) => ({ file, start, end })
  const { query, hookSpan, importSpan, setterSpan, initialSpan, bindingSpan } = show
  query.input = { span: call.inputSpan }
  const update = { span: at(310, 319), setterSpan: show.update.setterSpan, argumentSpan: at(312, 318),
    receiverSpan: show.update.receiverSpan, memberSpan: at(314, 318) }
  client.listUpdates = [{ querySpan: call.span, stateSpan: show.span, resultSpan: query.resultSpan,
    callSpan: update.span, setterSpan: update.setterSpan, argumentSpan: update.argumentSpan,
    receiverSpan: update.receiverSpan, memberSpan: update.memberSpan }]
  const text = { span: at(389, 408), tagSpan: at(390, 394), importSpan, expressionSpan: at(396, 399),
    receiverSpan: at(396, 397), fieldSpan: at(398, 399) }
  const list = { span: at(359, 418), tagSpan: at(360, 364), importSpan, itemsSpan: at(372, 373),
    keySpan: at(381, 385), rowKey: "id", sourceSpan: bindingSpan, arraySpan: initialSpan,
    rowSpan: at(386, 387), callbackSpan: at(386, 408), text, textField: "v" }
  const key = at(84, 86), value = at(94, 95)
  client.lists = [{ ...list, declarations: [key] }]
  const body = { span: at(350, 426), tagSpan: at(351, 355), importSpan, texts: [],
    showList: { span: show.span, importSpan, setterSpan, hookSpan, query, update, list } }
  const sdk = (name, site, kind, span, attributes = []) => ({ name, span: site.span, tagSpan: site.tagSpan,
    origin: { kind: "sdk", importSpan }, attributes, children: [{ kind, span }] })
  client.components = [sdk("Page", body, "element", list.span), sdk("List", list, "expression", at(385, 409), [
    { kind: "property", name: "items", span: at(365, 374), nameSpan: at(365, 370), valueSpan: list.itemsSpan, value: "dynamic" },
    { kind: "property", name: "rowKey", span: at(375, 385), nameSpan: at(375, 381), valueSpan: list.keySpan, value: "dynamic" },
  ]), sdk("Text", text, "expression", at(395, 400))]
  facts.declarations.push({ id: "row", name: "x", span: list.rowSpan }, { id: "key", name: "id", span: key },
    { id: "value", name: "v", span: value })
  facts.references.find(r => r.target === "read").span = list.itemsSpan
  facts.references.push({ target: "row", span: text.receiverSpan }, { target: "value", span: text.fieldSpan })
  facts.coverage[0].referenceCount = facts.references.length

  const plan = JSON.parse(files.plan), { page } = plan.document
  page.span.end = client.pages[0].span.end = 438
  page.setupSpan.end = client.pages[0].setupSpan.end = 434
  page.renderSpan = at(345, 430)
  plan.document.body = body
  const input = JSON.parse(files.input)
  input.page = { ...page, path: "/", root: body }
  basis.sources[0].length = 450
  plan.origin.sources = input.sources = basis.sources
  plan.origin.revision = hash(encode(input))
  plan.buildId = hash(encode({ ...plan, buildId: "" }))
  const current = { ...basis, buildId: plan.buildId, operationId: call.operationId }
  const data = { input: encode(input), plan: encode(plan) }
  const { candidate } = api.query().results[0]
  const model = { id: "model", moduleId: "module" }
  const uses = ["id", "v"].map((output, i) => ({ role: "read", permission: "read", output,
    path: "projection." + i, span: at(i, i + 1), reference: at(i + 2, i + 3),
    field: { id: output, modelId: model.id, moduleId: model.moduleId, kind: i ? "text" : "primaryKey", nullable: false } }))
  const order = { role: "order", permission: "order", field: uses[0].field, reference: at(4, 5), direction: "asc" }
  uses[1].field.maxLength = 64
  candidate.output = uses.map(u => ({ path: "list." + u.output, span: u.span, source: u.path }))
  candidate.contract = { kind: "query", input: { kind: "page", fields: [], defaultPageSize: 20, maxPageSize: 100 },
    output: { kind: "page", name: "list", maxItems: 100, fields: [
      { name: "id", kind: "uuid", nullable: false }, { name: "v", kind: "text", nullable: false, maxLength: 64 }] } }
  const origin = { id: call.operationId, name: call.name, kind: "query", span: at(5, 6), model }
  const provider = { query: () => ({ results: [{ kind: "operation", origin, candidate, uses: [...uses, order] }] }) }
  return { facts, provider, current, data, origin, order, uses, candidate, value, projection, encode, hash, show: body.showList }
}

test("首显列表沿原操作和回填读取直接主键及正文位置，同形操作不可互借", () => {
  const { facts, provider, current, data, origin, order, uses, candidate, value } = listShowFixture()
  const { client } = facts
  const open = () => showListSources(new SourceGraph(facts), provider, data, () => current)
  const result = open()()
  assert.deepEqual(result.provider.map(s => s.span), [origin.span, ...uses.map(u => u.reference), order.reference])
  assert.deepEqual(result.client.find(s => s.kind === "textType").span, value)
  for (const site of Object.values(result).flat()) assert.deepEqual(Object.keys(site), ["kind", "span"])
  for (const [obj, name, wrong] of [[current, "operationId", "other"], [origin, "id", "other"],
    [order, "direction", "desc"], [uses[0].field, "kind", "reference"], [uses[1].field, "modelId", "other"],
    [candidate.output[1], "source", uses[0].path], [client, "listUpdates", undefined]]) {
    const saved = obj[name]
    obj[name] = wrong
    assert.equal(open()(), undefined)
    obj[name] = saved
  }
  const before = open()
  current.signal = new AbortController().signal
  assert.equal(before(), undefined)
  assert.deepEqual(open()(), result)
})

test("查询列表不能借用空页面的原生映射或单行首显来源", () => {
  const { graph, api, files, basis, hash, encode } = showFixture()
  const input = JSON.parse(files.input), plan = JSON.parse(files.plan)
  const { page, body } = plan.document
  body.showList = {}
  input.page.root = body
  const changed = encode(input)
  plan.origin.revision = hash(changed)
  const buildId = hash(encode({ ...plan, buildId: "" }))
  const current = { ...basis, buildId }
  const data = { input: changed, plan: encode({ ...plan, buildId }) }
  assert.equal(showSources(graph, api, data, () => current)(), undefined)

  delete body.show
  plan.origin.revision = hash(encode(input))
  const id = hash(encode({ ...plan, buildId: "" }))
  const rows = [{ kind: "page", span: page.declaration }, { kind: "content", span: body.tagSpan }]
  const manifest = encode({ version: 1, entry: 1, target: "linux", buildId: id, sdkAbi: plan.origin.sdk.abi,
    theme: plan.origin.theme.digest, pages: [{ route: "/", references: [1, 2] }] })
  const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages: [rows] })
  const snapshot = { ...basis, target: "linux", buildId: id, manifestSha256, sourceMapSha256: hash(sourceMap) }
  assert.throws(() => locateNativeFailure(graph, snapshot, { plan: encode({ ...plan, buildId: id }), manifest, sourceMap },
    { page: 0, reference: 2, reason: "Instruction" }), /客户端产物/)
})

function generatedShow(files, basis, host, hash, encode, sequence) {
  const path = "app/Read.jsx"
  const generated = new Map([path, "app/page.jsx", "app/layout.jsx", "app/base.css", "package.json",
    "pnpm-lock.yaml", "pnpm-workspace.yaml", "next.config.mjs"].map(name => [name, Buffer.from(name)]))
  const sites = sequence.map(([kind, span], start) => ({ kind, span, start, end: start + 1 }))
  const sourceMap = encode({ buildId: basis.buildId, target: host.target, files: [...generated].map(([name, bytes]) =>
    ({ path: name, sha256: hash(bytes), sites: name === path ? sites : [] })) })
  const current = { ...basis, sourceMapSha256: hash(sourceMap) }
  return { sites, path, current, data: { ...files, host, sourceMap, generated } }
}

test("首显列表只映射正文与实际生成位置，逐字核列约束，不生成行键读取", () => {
  const { facts, provider, current: basis, data: files, projection, encode, hash, show } = listShowFixture()
  const graph = new SourceGraph(facts), { query, list } = show
  const columns = { key: list.rowKey, text: list.textField, defaultPageSize: 20, maxItems: 100, maxLength: 64 }
  const host = { target: "browser", signal: basis.signal, clientBuild: basis.buildId, operationId: basis.operationId,
    frontend: files.input, candidate: encode(projection), show: encode(show), columns: encode(columns) }
  const { sites, path, current, data } = generatedShow(files, basis, host, hash, encode, [
    ["state", show.span], ["initial", list.arraySpan], ["items", list.itemsSpan], ["read", list.text.expressionSpan],
    ["update", show.update.setterSpan], ["show", show.hookSpan], ["operation", query.operationSpan],
    ["query", query.span], ["list", list.tagSpan],
  ])
  const open = (owner = host, ticket = current) => showGenerated(graph, provider, { ...data, host: owner }, () => ticket)
  const read = open()
  for (const site of sites) {
    assert.deepEqual(read({ span: site.span }), [{ path, ...site }])
    assert.deepEqual(read({ path, offset: site.start }), [{ path, ...site }])
  }
  assert.deepEqual(read({ span: list.keySpan }), [])
  const root = { span: query.span }
  const { columns: bytes, ...missing } = host
  assert.equal(open(missing)(root), undefined)
  for (const wrong of [Buffer.concat([bytes, Buffer.from(" ")]), encode({ ...columns, key: columns.text }),
    encode({ ...columns, maxLength: 65 }), encode({ ...columns, defaultPageSize: 1 }),
    encode({ text: columns.text, ...columns })]) {
    assert.equal(open({ ...host, columns: wrong })(root), undefined)
  }
  assert.equal(open({ ...host, operationId: "other" })(root), undefined)
  assert.equal(open(host, { ...current, operationId: "other" })(root), undefined)
  const { operationId, ...unbound } = current
  assert.equal(open(host, unbound)(root), undefined)
  assert.equal(open({ ...host, show: encode({ ...show, list: { ...list, rowKey: "other" } }) })(root), undefined)
  const map = JSON.parse(data.sourceMap)
  map.files[0].sites[3].span = list.text.fieldSpan
  const sourceMap = encode(map)
  const switched = { ...current, sourceMapSha256: hash(sourceMap) }
  assert.equal(showGenerated(graph, provider, { ...data, sourceMap }, () => switched)(root), undefined)
})

test("包根首显反查缺候选与安装时不取宿主原件", () => {
  const project = { id: "00000000-0000-4000-8000-000000000001", name: "root", version: "1", manifest: "package.json" }
  const application = { id: "00000000-0000-4000-8000-000000000002", span: { file: "src/main.ts", start: 0, end: 1 } }
  const api = new ApiGraph({ revision: "r", buildId: "b", maxRequestBytes: 1, operations: [], models: [],
    assembly: { project, application, sdkVersion: "1", sdkAbi: "1", imports: [], modules: [], groups: [] } })
  let calls = 0
  assert.equal(api.bindShowGenerated(undefined, undefined, () => { calls++ }), undefined)
  assert.equal(calls, 0)
  const { current: snapshot, call } = generatedShowFixture()
  const ref = {}, scope = new Map([[ref, { query: { span: call.span }, signal: snapshot.signal }]])
  const session = { reader: {}, purpose: "showGenerated", snapshot, scope }
  const query = api.bindShowQuery(undefined, undefined, () => session)
  assert.deepEqual(query({ roots: [ref, {}] }).results, [{ kind: "gap" }, { kind: "denied" }])
})

function generatedShowFixture() {
  const { graph, api, files, basis, call, projection, show, hash, encode } = showFixture()
  const host = { target: "browser", signal: basis.signal, clientBuild: basis.buildId, operationId: call.operationId,
    frontend: files.input, candidate: encode(projection), show: encode(show) }
  const { sites, path, current, data } = generatedShow(files, { ...basis, operationId: call.operationId }, host, hash, encode, [
    ["state", show.span], ["initial", show.initialSpan], ["update", show.update.setterSpan],
    ["show", show.hookSpan], ["operation", call.operationSpan], ["query", call.span], ["read", show.text.expressionSpan],
  ])
  return { graph, api, files, call, projection, show, hash, encode, host, sites, path, current, data }
}

test("首显批查固定读者与原引用，只核一次原件，交付前逐项撤权", () => {
  const { graph, api, call, path, sites, current: snapshot, data } = generatedShowFixture()
  const source = {}, reverse = {}, empty = {}, missing = {}, hidden = {}
  const stop = new AbortController(), { signal } = snapshot
  const scope = new Map([
    [source, { query: { span: call.span }, signal: stop.signal }],
    [reverse, { query: { path, offset: sites[5].start }, signal }],
    [empty, { query: { path: "app/base.css", offset: 0 }, signal }],
    [missing, { query: { path: "absent", offset: 0 }, signal }],
  ])
  const session = { reader: {}, purpose: "showGenerated", snapshot, scope }
  let live = session, reads = 0, revoke = false
  const files = { ...data, get sourceMap() {
    reads++
    if (revoke) stop.abort()
    return data.sourceMap
  } }
  const open = () => bindShowQuery(() => live, current => showBatch(graph, api, files, current))
  const query = open()
  live = { ...session, purpose: "ai" }
  assert.equal(open(), undefined)
  live = session
  for (const request of [{ roots: [] }, { roots: Array(33).fill(source) }, { roots: [source], targets: [] }]) {
    assert.throws(() => query(request), /roots/)
  }
  scope.set(hidden, scope.get(reverse))
  const denied = { kind: "denied" }
  assert.deepEqual(query({ roots: [hidden, { span: call.span }] }).results, [denied, denied])
  assert.equal(reads, 0)
  const roots = [source, empty, reverse, hidden, missing, source]
  const hit = { kind: "matched", sites: [{ path, ...sites[5] }] }
  const result = [hit, { kind: "empty" }, hit, denied, { kind: "gap" }, hit]
  assert.deepEqual(query({ roots }).results, result)
  assert.equal(reads, 1)
  revoke = true
  result[0] = result[5] = denied
  assert.deepEqual(query({ roots }).results, result)
  assert.equal(reads, 2)
  const previous = scope.get(reverse)
  scope.set(reverse, { ...previous })
  assert.deepEqual(query({ roots: [reverse] }).results, [denied])
  scope.set(reverse, previous)
  assert.deepEqual(query({ roots: [reverse] }).results, [denied])
  assert.equal(reads, 2)
  for (const change of [{ reader: {} }, { purpose: "ai" }, { snapshot: { ...snapshot } }, { scope: new Map(scope) }]) {
    const read = open()
    live = { ...session, ...change }
    assert.equal(read({ roots }), undefined)
    live = session
    assert.equal(read({ roots }), undefined)
  }
  assert.deepEqual(open()({ roots: [reverse] }).results, [hit])
  data.generated.get("app/base.css")[0]++
  assert.deepEqual(open()({ roots: [reverse, source] }).results, [{ kind: "gap" }, denied])
})

test("首显单项和批查在末次复核中重入失权，外层与后续读取都停止", () => {
  const { graph, api, call, current: snapshot, data } = generatedShowFixture()
  const ref = {}, query = { span: call.span }
  const scope = new Map([[ref, { query, signal: snapshot.signal }]])
  const session = { reader: {}, purpose: "showGenerated", snapshot, scope }
  for (const batch of [false, true]) {
    const request = batch ? { roots: [ref] } : query
    let checks = 0, last = 0, nested = false, inner
    function current() {
      if (nested) return
      if (++checks === last) {
        nested = true
        inner = read(request)
        nested = false
      }
      return batch ? session : snapshot
    }
    const read = batch ? bindShowQuery(current, live => showBatch(graph, api, data, live))
      : showGenerated(graph, api, data, current)
    const initial = checks
    assert.ok(read(request))
    assert.equal(checks - initial, batch ? 5 : 3)
    last = checks + (checks - initial)
    assert.equal(read(request), undefined)
    assert.equal(checks, last)
    assert.equal(inner, undefined)
    assert.equal(read(request), undefined)
    assert.equal(checks, last)
  }
})

test("首显批查交付时只读静态授权字段，最后一次宿主复核仍须核同构建", () => {
  const { graph, api, call, path, sites, current: snapshot, data } = generatedShowFixture()
  const first = {}, second = {}, ticket = new AbortController()
  const grant = { query: { path, offset: sites[5].start }, signal: snapshot.signal }
  const scope = new Map([[first, { query: { span: call.span }, signal: ticket.signal }], [second, grant]])
  const session = { reader: {}, purpose: "showGenerated", snapshot, scope }
  let checks = 0, change = () => {}
  const open = () => bindShowQuery(() => {
    change(++checks)
    return session
  }, current => showBatch(graph, api, data, current))
  const request = { roots: [first, second] }
  const both = open()(request)
  assert.deepEqual(both.results.map(r => r.kind), ["matched", "matched"])
  const last = checks
  checks = 0
  const build = snapshot.buildId
  change = n => { if (n === last) snapshot.buildId = "other" }
  const stale = open()
  assert.equal(stale(request), undefined)
  snapshot.buildId = build
  assert.equal(stale(request), undefined)

  checks = 0
  change = n => {
    if (n === last) Object.defineProperty(grant.query, "offset", {
      get() { ticket.abort(); return sites[5].start },
    })
  }
  const read = open()
  assert.deepEqual(read(request).results, [both.results[0], { kind: "denied" }])
  assert.equal(ticket.signal.aborted, false)

  // 宿主在末次复核改用延迟取值的会话或清单，不能在比较过程中切换读者。
  for (const [object, key] of [[session, "snapshot"], [snapshot.sources[0], "length"]]) {
    checks = 0
    const original = Object.getOwnPropertyDescriptor(object, key)
    const reader = session.reader
    change = n => {
      if (n === last) Object.defineProperty(object, key, {
        get() { session.reader = {}; return original.value },
      })
    }
    const read = open()
    assert.equal(read(request), undefined)
    assert.equal(session.reader, reader)
    Object.defineProperty(object, key, original)
    assert.equal(read(request), undefined)
  }
})

test("首显单项在宿主返回后不调用快照或嵌套清单上的访问器", () => {
  for (const property of ["signal", "length", "declarationSha256"]) {
    const { graph, api, call, current, data } = generatedShowFixture()
    let live = current, changed = false, accessed = false
    const files = { ...data, get generated() {
      changed = true
      return data.generated
    } }
    const read = showGenerated(graph, api, files, () => {
      if (changed) {
        const target = property === "signal" ? current :
          property === "length" ? current.sources[0] : current.installation
        const value = target[property]
        Object.defineProperty(target, property, { get() { accessed = true; live = undefined; return value } })
      }
      return live
    })
    assert.equal(read({ span: call.span }), undefined)
    assert.equal(changed, true)
    assert.equal(accessed, false)
    assert.equal(read({ span: call.span }), undefined)
  }
})

test("首显生成位置只认同一宿主、安装和模板，普通入口不得复用", () => {
  const { graph, api, files, call, projection, show, hash, encode, host, sites, path, current, data } = generatedShowFixture()
  const { sourceMap, generated } = data
  const read = showGenerated(graph, api, data, () => current)
  for (const site of sites) {
    assert.deepEqual(read({ span: site.span }), [{ path, ...site }])
    assert.deepEqual(read({ path, offset: site.start }), [{ path, ...site }])
  }
  const root = { span: call.span }
  const { operationId, ...unbound } = current
  for (const ticket of [unbound, { ...current, operationId: "other" }]) {
    assert.equal(showGenerated(graph, api, data, () => ticket)(root), undefined)
  }
  assert.throws(() => locateGenerated(graph, { ...current, target: host.target }, data, root))
  for (const change of [{ columns: encode({}) }, { signal: new AbortController().signal },
    { candidate: encode({ ...projection, operations: [] }) },
    { show: encode({ ...show, update: { ...show.update, field: "other" } }) }, { target: "wechat" }]) {
    assert.equal(showGenerated(graph, api, { ...data, host: { ...host, ...change } }, () => current)(root), undefined)
  }
  const wrong = { ...current, sourceMapSha256: hash(files.plan) }
  assert.equal(showGenerated(graph, api, data, () => wrong)(root), undefined)
  const extra = JSON.parse(sourceMap)
  extra.files.push({ path: "extra.js", sha256: hash(""), sites: [] })
  const added = { ...data, sourceMap: encode(extra), generated: new Map(generated).set("extra.js", Buffer.alloc(0)) }
  const changed = { ...current, sourceMapSha256: hash(added.sourceMap) }
  assert.equal(showGenerated(graph, api, added, () => changed)(root), undefined)
  let active = current
  const late = showGenerated(graph, api, data, () => active)
  assert.equal(late({ get span() { active = undefined; return call.span } }), undefined)
  active = current
  assert.equal(late(root), undefined)
  const stop = new AbortController()
  let reads = 0
  const revoked = { ...host, signal: stop.signal, get target() { stop.abort(); return host.target } }
  const guarded = { ...data, host: revoked, get sourceMap() { reads++; return sourceMap } }
  const ticket = { ...current, signal: stop.signal }
  assert.equal(showGenerated(graph, api, guarded, () => ticket)(root), undefined)
  assert.equal(reads, 0)
  generated.get("app/base.css")[0]++
  assert.equal(read(root), undefined)
  generated.get("app/base.css")[0]--
  assert.equal(read(root), undefined)
  assert.deepEqual(showGenerated(graph, api, data, () => current)(root), [{ path, ...sites[5] }])
})

test("生成位置按同版文件字节反查，同文保留各自来源，模板无映射", () => {
  const facts = clientFacts(), { client, revision } = facts
  const at = (start, end) => ({ file: client.pages[0].span.file, start, end })
  const texts = [110, 150].map(i => {
    const tagSpan = at(i + 1, i + 5), valueSpan = at(i + 6, i + 8)
    client.components.push({ name: "Text", origin: { kind: "sdk", importSpan: client.sdk.references[1].span },
      span: at(i, i + 15), tagSpan, attributes: [], children: [{ kind: "text", span: valueSpan }] })
    return { tagSpan, valueSpan }
  })
  const graph = new SourceGraph(facts)
  const hash = data => createHash("sha256").update(data).digest("hex")
  const encode = data => Buffer.from(JSON.stringify(data))
  const sources = facts.coverage.map(({ file }) => ({ file, length: 300, sha256: hash(file) }))
  const { application, entry, sdk, theme } = client
  const ir = { kind: "webDocument", buildId: "", origin: { application, entry, sdk, theme, sources },
    document: { body: { texts } } }
  const buildId = hash(encode(ir)), plan = encode({ ...ir, buildId })
  const path = "app/page.jsx", target = "browser"
  const generated = new Map([path, "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "next.config.mjs"]
    .map(name => [name, Buffer.from(name === path ? "😀 😀" : "{}")]))
  const sites = texts.map(({ valueSpan: span }, i) => ({ kind: "text", span, start: i * 5, end: i * 5 + 4 }))
  const files = [...generated].map(([name, data]) => ({ path: name, sha256: hash(data), sites: name === path ? sites : [] }))
  function query(root, change = {}, entries = files) {
    const sourceMap = encode({ target, buildId, files: entries })
    return locateGenerated(graph, { target, revision, buildId, sources, sourceMapSha256: hash(sourceMap), ...change },
      { plan, sourceMap, generated }, root)
  }
  const root = { path, offset: 5 }
  assert.deepEqual(query(root), [{ path, ...sites[1] }])
  assert.deepEqual(query({ span: sites[0].span }), [{ path, ...sites[0] }])
  assert.deepEqual(query({ path, offset: 4 }), [])
  assert.deepEqual(query({ path: "package.json", offset: 0 }), [])
  for (const extra of [{ document: { body: { texts, showList: {} } } }, { destination: { body: { showList: null } } }]) {
    const mixed = { ...ir, ...extra }
    const id = hash(encode(mixed)), sourceMap = encode({ target, buildId: id, files })
    assert.throws(() => locateGenerated(graph, { target, revision, buildId: id, sources, sourceMapSha256: hash(sourceMap) },
      { plan: encode({ ...mixed, buildId: id }), sourceMap, generated }, root), /客户端产物/)
  }
  for (const patch of [{ target: "wechat" }, { sourceMapSha256: hash(plan) }, { buildId: hash(plan) }, { sources: [] }]) {
    assert.throws(() => query(root, patch))
  }
  for (const change of [
    f => f.pop(), f => f.push(f[0]), f => f[0].path = "../page.jsx", f => f[0].sites.pop(),
    f => f[0].sites[0].start++, f => f[0].sites[0].end = 9, f => f[0].sites[1].span = sites[0].span,
    f => f[0].sites[0].kind = "event", f => f[1].sites = f[0].sites,
  ]) {
    const bad = structuredClone(files)
    change(bad)
    assert.throws(() => query(root, {}, bad))
  }
  generated.delete("next.config.mjs")
  assert.throws(() => query(root, {}, files.slice(0, -1)))
  generated.set("next.config.mjs", Buffer.from(" "))
  assert.throws(() => query(root))
  generated.set("next.config.mjs", Buffer.from("{}"))
  graph.update(revision, { revision: "next", declarations: [], references: [] })
  assert.throws(() => query(root))
})

test("嵌套布局逐个核对标签和叶节点，微信正文数据不能替代视图", () => {
  const facts = clientFacts("app")
  const { client, revision } = facts
  const { application, entry, sdk, theme } = client
  const at = (start, end) => ({ file: client.pages[0].span.file, start, end })
  const importSpan = sdk.references[1].span
  function node(kind, start, end, children = []) {
    const span = at(start, end), tagSpan = at(start + 1, start + 1 + kind.length)
    const valueSpan = at(start + 6, start + 7)
    client.components.push({ name: kind[0].toUpperCase() + kind.slice(1), origin: { kind: "sdk", importSpan },
      span, tagSpan, attributes: [], children: kind === "text" ? [{ kind, span: valueSpan }] :
        children.map(child => ({ kind: "element", span: child.span })) })
    return { kind, tagSpan, span, importSpan, ...(kind === "text" ? { valueSpan } : { children }) }
  }
  const left = node("text", 145, 160), right = node("text", 200, 215)
  const first = node("row", 135, 170, [left]), second = node("row", 190, 225, [right])
  const expanded = node("expanded", 120, 185, [first])
  const layout = node("column", 105, 240, [expanded, second])
  client.components.sort((a, b) => a.span.start - b.span.start)
  const graph = new SourceGraph(facts)
  const encode = data => Buffer.from(JSON.stringify(data))
  const hash = data => createHash("sha256").update(data).digest("hex")
  const sources = facts.coverage.map(({ file }) => ({ file, length: 300, sha256: hash(file) }))
  const ir = { kind: "appNavigation", buildId: "", origin: { application, entry, sdk, theme, sources },
    root: { content: { texts: [], layout } } }
  const buildId = hash(encode(ir)), plan = encode({ ...ir, buildId }), target = "wechat"
  const generated = new Map()
  function file(path, nodes) {
    const bytes = Buffer.from(nodes.map(item => item.kind).join(" "))
    generated.set(path, bytes)
    let start = 0
    const sites = nodes.map(({ kind, tagSpan, valueSpan }) => {
      const site = { kind, span: valueSpan ?? tagSpan, start, end: start + kind.length }
      start = site.end + 1
      return site
    })
    return { path, sha256: hash(bytes), sites }
  }
  const view = file("page.wxml", [layout, expanded, first, left, second, right])
  const data = file("page.js", [left, right])
  function query(span, files = [view, data]) {
    const sourceMap = encode({ target, buildId, files })
    return locateGenerated(graph, { target, revision, buildId, sources, sourceMapSha256: hash(sourceMap) },
      { plan, sourceMap, generated }, { span })
  }
  assert.deepEqual(query(second.tagSpan), [{ path: view.path, ...view.sites[4] }])
  assert.deepEqual(query(left.valueSpan).map(h => h.path), [view.path, data.path])
  for (const [index, a, b] of [[0, 2, 4], [0, 3, 5], [1, 0, 1]]) {
    const files = structuredClone([view, data])
    const { sites } = files[index]
    const original = sites[a].span
    sites[a].span = sites[b].span
    sites[b].span = original
    assert.throws(() => query(layout.tagSpan, files))
  }
  assert.throws(() => query(layout.tagSpan, [view, { ...data, sites: [] }]))
})

test("Wrap 只认 Page 直属根，正文相同的 Text 各有生成位置和原生引用", () => {
  const facts = clientFacts("app"), { client, revision } = facts
  const { application, entry, theme, sdk, pages: [page] } = client, importSpan = sdk.references[1].span
  const at = (start, end) => ({ file: page.span.file, start, end })
  function node(name, start, end, children) {
    const span = at(start, end), tagSpan = at(start + 1, start + 1 + name.length)
    client.components.push({ name, span, tagSpan, origin: { kind: "sdk", importSpan }, attributes: [], children })
    return { span, tagSpan, importSpan }
  }
  const leaves = [150, 180].map(start => {
    const valueSpan = at(start + 6, start + 7)
    return { kind: "text", ...node("Text", start, start + 14, [{ kind: "text", span: valueSpan }]), value: "甲", valueSpan }
  })
  const layout = { kind: "wrap", ...node("Wrap", 130, 210, leaves.map(({ span }) => ({ kind: "element", span }))),
    children: leaves }
  const content = { ...node("Page", 115, 235, [{ kind: "element", span: layout.span }]), texts: [], layout }
  client.components.sort((a, b) => a.span.start - b.span.start)
  const graph = new SourceGraph(facts)
  const sources = facts.coverage.map(({ file }) => ({ file, length: 300, sha256: "a".repeat(64) }))
  const ir = { kind: "appNavigation", buildId: "", origin: { application, entry, theme, sdk, sources },
    root: { route: "/", page, content } }
  const label = { kind: "wrap", span: layout.tagSpan }
  const texts = leaves.map(t => ({ kind: "text", span: t.valueSpan }))
  const rows = [{ kind: "page", span: page.declaration }, { kind: "content", span: content.tagSpan }, label, ...texts]
  const required = { content: true, text: true, button: false, disabled: false, loading: false,
    navigate: false, parameter: false, wrap: true }
  const locate = nativeEditor(graph, editorProject(ir, "android", revision, []), rows, required)
  assert.deepEqual(locate(3).span, label.span)
  assert.deepEqual(locate(5).span, texts[1].span)
  assert.throws(() => locate(3, rows, { ...required, wrap: false }))
  assert.throws(() => locate(3, rows.with(4, rows[3])))
  const marks = texts.map((t, i) => ({ ...t, start: i * 3, end: i * 3 + 3 }))
  const view = [{ ...label, start: 0, end: 4 }, ...marks.map(t => ({ ...t, start: t.start + 4, end: t.end + 4 }))]
  function query(plan = ir, sites = marks, data = "pages/home/index.js") {
    const { basis, files } = editorProject(plan, "wechat", revision, [
      ["pages/home/index.wxml", "wrap甲甲", view], [data, "甲甲", sites],
    ])
    return locateGenerated(graph, basis, files, { span: texts[1].span })
  }
  assert.deepEqual(query().map(p => p.start), [7, 3])
  assert.throws(() => query(ir, []))
  assert.throws(() => query(ir, marks, "app.wxss"))
  assert.throws(() => query(ir, marks.map((s, i) => ({ ...s, span: texts[1 - i].span }))))
  for (const change of [
    c => c.layout.children.reverse(), c => c.layout.children.pop(), c => c.layout.children = [],
    c => c.layout.children[0].kind = "column", c => c.layout = { ...layout, kind: "row", children: [layout] },
  ]) {
    const copy = structuredClone(ir)
    change(copy.root.content)
    assert.throws(() => query(copy))
  }
})

function inputFixture(target) {
  const web = target === "browser"
  const facts = clientFacts(web ? "web" : "app")
  const { client, revision } = facts, { application, entry, sdk, theme } = client
  const page = client.pages[0], importSpan = sdk.references[1].span
  const at = (start, end = start + 1) => ({ file: page.span.file, start, end })
  const bindingSpan = at(110), setterSpan = at(113), parameterSpan = at(195)
  const update = { span: at(201, 209), setterSpan: at(201, 204), argumentSpan: at(205) }
  const field = at(173), display = at(259), handler = at(195, 209)
  for (const [id, span] of [["state", bindingSpan], ["setter", setterSpan], ["parameter", parameterSpan]]) {
    facts.declarations.push({ id, name: id === "setter" ? "set" : "x", span })
  }
  const uses = [{ target: "state", span: field }, { target: "state", span: display },
    { target: "setter", span: update.setterSpan }, { target: "parameter", span: update.argumentSpan }]
  facts.references.push(...uses)
  const coverage = facts.coverage[1]
  coverage.referenceCount = uses.length
  const span = at(120, 132), initialSpan = at(128, 130)
  client.states = [{ owner: page.declaration, span, initialSpan, bindings: [bindingSpan, setterSpan] }]
  function element(name, start, end, attributes = [], children = []) {
    const span = at(start, end), tagSpan = at(start + 1, start + 1 + name.length)
    client.components.push({ name, span, tagSpan, origin: { kind: "sdk", importSpan }, attributes, children })
    return { span, tagSpan, importSpan }
  }
  const valueSpan = at(166, 176), changeSpan = at(179, 210)
  const label = "A&B", labelSpan = at(231, 236), attribute = at(211, 237)
  const parent = element("Page", 143, 286)
  const input = element("Input", 153, 241, [
    { kind: "property", name: "value", span: valueSpan, nameSpan: at(166, 171), value: "dynamic", valueSpan: field },
    { kind: "property", name: "onChange", span: changeSpan, nameSpan: at(179, 187), value: "dynamic", valueSpan: handler },
    { kind: "property", name: "accessibilityLabel", span: attribute, nameSpan: at(211, 229), value: "dynamic", valueSpan: labelSpan },
  ])
  const text = element("Text", 245, 273, [], [{ kind: "expression", span: at(258, 261) }])
  client.components[0].children = [input, text].map(({ span }) => ({ kind: "element", span }))
  const state = { span, initial: "", initialSpan, bindingSpan, setterSpan, importSpan, text: { ...text, expressionSpan: display },
    input: { ...input, label, labelSpan, valueSpan, readSpan: field, changeSpan, handlerSpan: handler, parameterSpan, update } }
  const sources = facts.coverage.map(({ file }) => ({ file, length: 300, sha256: "c".repeat(64) }))
  const body = { ...parent, texts: [], state }
  const ir = { kind: web ? "webDocument" : "appNavigation", buildId: "", origin: { application, entry, sdk, theme, sources },
    ...(web ? { document: { address: "/", page, body } } : { root: { route: "/", page, content: body } }) }
  const project = entries => editorProject(ir, target, revision, entries)
  return { graph: new SourceGraph(facts), revision, coverage, uses, attribute, state, project }
}

function editorProject(ir, target, revision, entries) {
  const hash = bytes => createHash("sha256").update(bytes).digest("hex")
  const encode = value => Buffer.from(JSON.stringify(value))
  const generated = new Map(), files = []
  for (const [path, code = "", sites = []] of entries) {
    const bytes = Buffer.from(code)
    generated.set(path, bytes)
    files.push({ path, sha256: hash(bytes), sites })
  }
  const buildId = hash(encode(ir)), plan = encode({ ...ir, buildId })
  const sourceMap = encode({ target, buildId, files })
  return { basis: { target, revision, buildId, sources: ir.origin.sources, sourceMapSha256: hash(sourceMap) },
    files: { plan, sourceMap, generated } }
}

function formFixture(explicit, toggle = false) {
  const facts = clientFacts(), { client, revision } = facts
  const { application, entry, sdk, theme, pages: [page] } = client, importSpan = sdk.references[1].span
  const at = (start, end = start + 1) => ({ file: page.span.file, start, end })
  page.setupSpan.end = 398
  page.span.end = 400
  function node(name, start, end, attributes = [], children = []) {
    const span = at(start, end), tagSpan = at(start + 1, start + 1 + name.length)
    client.components.push({ name, span, tagSpan, origin: { kind: "sdk", importSpan }, attributes, children })
    return { span, tagSpan, importSpan }
  }
  const prop = (name, start, valueSpan) => ({ kind: "property", name, nameSpan: at(start, start + name.length),
    span: at(start, valueSpan.end + 1), value: "dynamic", valueSpan })
  const body = node("Page", 140, 390)
  const form = { span: at(150, 356), initialSpan: at(173, 183), submitSpan: at(195, toggle ? 214 : 209),
    callbackSpan: at(216, 347), draftSpan: at(216) }
  const tag = node("Form", 150, 356, [prop("initialValues", 156, form.initialSpan), prop("onSubmit", 184, form.submitSpan)],
    [{ kind: "expression", span: at(215, 348) }])
  const itemSpan = at(229, explicit ? 305 : 347)
  const binding = { itemSpan, fieldSpan: at(246, 256), editor: toggle ? "Switch" : "Input", editorSpan: at(285, 294) }
  const field = { name: "x", kind: toggle ? "boolean" : "text", nameSpan: at(175), valueSpan: at(178, 182), binding }
  client.forms = [{ ...form, fields: [field] }]
  const labelSpan = at(265, 269)
  const column = explicit && node("Column", 221, 347, [], [itemSpan, at(305, 338)].map(span => ({ kind: "element", span })))
  const item = node("FormItem", itemSpan.start, itemSpan.end, [prop("field", 239, binding.fieldSpan), prop("label", 258, labelSpan)],
    [{ kind: "element", span: binding.editorSpan }])
  const input = node(binding.editor, 285, 294), read = at(366)
  const typeSpan = at(318, 326), valueSpan = at(327, 329)
  const button = explicit && node("Button", 305, 338, [prop("type", 313, typeSpan)], [{ kind: "text", span: valueSpan }])
  const display = node("Text", 358, 376, [], [{ kind: "expression", span: at(365, 368) }])
  client.components[0].children = [tag, display].map(({ span }) => ({ kind: "element", span }))
  const parameterSpan = at(195), bindingSpan = at(110), setterSpan = at(113)
  const update = toggle ? { span: at(198, 214), setterSpan: at(198), argumentSpan: at(200, 213),
    receiverSpan: at(200), memberSpan: at(202) } : { span: at(201, 209), setterSpan: at(201),
    argumentSpan: at(205, 208), receiverSpan: at(205), memberSpan: at(207) }
  const state = { span: at(120, 133), initialSpan: at(128, 132), initial: "🌱", importSpan, bindingSpan, setterSpan,
    text: { ...display, expressionSpan: read }, form: { ...tag, ...form, name: field.name, nameSpan: field.nameSpan,
      valueSpan: field.valueSpan, initial: toggle ? true : "🌱", parameterSpan, update, item: { ...item, fieldSpan: binding.fieldSpan,
        receiverSpan: at(246), memberSpan: at(255), label: "🌱", labelSpan, [toggle ? "switch" : "input"]: input } } }
  if (toggle) state.form.branches = {
    whenTrue: { value: "🌱", valueSpan: at(204, 208) }, whenFalse: { value: "🌱", valueSpan: at(209, 213) },
  }
  if (explicit) {
    client.forms[0].submitter = { columnSpan: column.span, buttonSpan: button.span, typeSpan }
    state.form.submitter = { column, button: { ...button, typeSpan, value: "🌱", valueSpan } }
  }
  client.states = [{ owner: page.declaration, span: state.span, initialSpan: state.initialSpan, bindings: [bindingSpan, setterSpan] }]
  const refs = []
  for (const [id, span, ...uses] of [["value", bindingSpan, read], ["set", setterSpan, update.setterSpan],
    ["param", parameterSpan, update.receiverSpan], ["draft", form.draftSpan, at(246)],
    ["field", field.nameSpan, update.memberSpan, at(255)]]) {
    facts.declarations.push({ id, name: "x", span })
    for (const span of uses) refs.push({ target: id, span })
  }
  facts.references.push(...refs)
  const coverage = facts.coverage[1]
  coverage.referenceCount = refs.length
  const graph = new SourceGraph(facts)
  const sources = facts.coverage.map(({ file }) => ({ file, length: 400, sha256: "a".repeat(64) }))
  const ir = { kind: "webDocument", buildId: "", origin: { application, entry, sdk, theme, sources },
    document: { address: "/", page, body: { ...body, texts: [], state } } }
  let version = 1
  function replace(references) {
    assert.ok(graph.update(revision, { revision, references, declarations: [],
      coverage: [{ ...coverage, referenceCount: references.length, replaces: version, version: ++version }] }))
  }
  return { graph, ir, revision, refs, replace }
}

const formCases = [["直属字段", false, false], ["显式提交", true, false], ["开关字段", true, true]]

test("Web 主题只关联本次表单的主编辑器，草稿或字段指向有歧义时撤回", () => {
  for (const [, explicit, toggle] of formCases) {
    const { graph, revision, ir, refs, replace } = formFixture(explicit, toggle)
    const { item } = ir.document.body.state.form
    const { tagSpan, importSpan } = item.switch ?? item.input
    const query = span => graph.query({ revision, roots: [{ span }] }).results[0].bindings
    function check(expected) {
      const component = query(tagSpan).find(b => b.kind === "clientComponent")
      const use = query(importSpan).find(b => b.kind === "clientComponentUse" && b.tagSpan.start === tagSpan.start)
      const theme = expected ? ir.origin.theme : undefined
      assert.deepEqual(component.theme, theme)
      assert.deepEqual(use.theme, theme)
      const tags = query(ir.origin.entry).filter(b => b.kind === "clientComponentUse").map(b => b.tagSpan.start)
      assert.equal(tags.includes(tagSpan.start), expected)
      assert.ok(!tags.includes(item.tagSpan.start))
      assert.deepEqual(tags, tags.toSorted((a, b) => a - b))
    }
    check(true)
    for (const span of [item.receiverSpan, item.memberSpan]) {
      replace([...refs, { span, target: "param" }])
      check(false)
      replace(refs)
      check(true)
    }
  }
})

for (const [title, explicit, toggle] of formCases) test(title +
  "的浏览器表单区分同文位置，提交成员和草稿成员分别核对原绑定", () => {
  const { graph, ir, revision, refs, replace } = formFixture(explicit, toggle)
  const { state } = ir.document.body, { form, text } = state
  const { parameterSpan, update, item, submitter, branches } = form
  const input = item.input ?? item.switch
  const path = "app/Editor.jsx", sites = []
  let code = ""
  for (const [kind, span, token = kind] of [
    ["fieldName", form.nameSpan, '"x"'], ["fieldInitial", form.valueSpan, toggle ? "true" : '"🌱"'], ["state", state.span],
    ["initial", state.initialSpan, '"🌱"'], ["parameter", parameterSpan], ["update", update.setterSpan],
    ["receiver", update.receiverSpan], ["argument", update.memberSpan, '"x"'],
    ...(toggle ? [["whenTrue", branches.whenTrue.valueSpan, '"🌱"'], ["whenFalse", branches.whenFalse.valueSpan, '"🌱"']] : []),
    ["form", form.tagSpan],
    ...(explicit ? [["column", submitter.column.tagSpan]] : []),
    ["item", item.tagSpan], ["label", item.labelSpan, '"🌱"'], ["input", input.tagSpan],
    ...(explicit ? [["button", submitter.button.tagSpan], ["submitType", submitter.button.typeSpan, '"submit"'],
      ["text", submitter.button.valueSpan, '"🌱"']] : []),
    ["read", text.expressionSpan],
  ]) {
    const start = Buffer.byteLength(code)
    code += token + " "
    sites.push({ kind, span, start, end: start + Buffer.byteLength(token) })
  }
  const common = ["app/page.jsx", "app/layout.jsx", "app/base.css", "app/ui/editor.mjs", "app/web/form.mjs",
    "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "next.config.mjs"]
  const legacy = ["app/ui/form.mjs", "app/ui/number.mjs"]
  const rest = [...common, "app/ui/draft.mjs"]
  function locate(root, marks = sites, bytes = code, files = rest) {
    const { basis, files: generated } = editorProject(ir, "browser", revision, [[path, bytes, marks], ...files.map(p => [p])])
    return locateGenerated(graph, basis, generated, root)
  }
  for (const site of sites) {
    assert.deepEqual(locate({ span: site.span }), [{ path, ...site }])
    assert.deepEqual(locate({ path, offset: site.start }), [{ path, ...site }])
  }
  const root = { span: input.tagSpan }
  assert.deepEqual(locate(root, sites, code, [...common, ...legacy]), locate(root))
  // 即使重新生成映射与摘要，也要拒绝缺件和混装。
  assert.throws(() => locate(root, sites, code, common))
  for (const file of legacy) {
    assert.throws(() => locate(root, sites, code, [...common, file]))
    assert.throws(() => locate(root, sites, code, [...rest, file]))
    assert.throws(() => locate(root, sites, code, [...rest.slice(1), file]))
  }
  if (toggle) {
    const flip = sites.map(s => s.kind === "whenTrue" ? { ...s, span: branches.whenFalse.valueSpan } :
      s.kind === "whenFalse" ? { ...s, span: branches.whenTrue.valueSpan } : s)
    assert.throws(() => locate(root, flip))
    assert.throws(() => locate(root, sites, code.replace("true", "null")))
    form.branches = { whenTrue: branches.whenFalse, whenFalse: branches.whenTrue }
    assert.throws(() => locate(root, flip))
    form.branches = branches
  }
  const swapped = sites.map((e, i) => i === 0 || i === 7 ? { ...sites[7 - i], start: e.start, end: e.end } : e)
  assert.throws(() => locate(root, swapped))
  assert.throws(() => locate(root, sites.with(7, { ...sites[7], span: state.form.item.memberSpan })))
  const label = sites.findIndex(s => s.kind === "label")
  assert.throws(() => locate(root, sites.with(label, { ...sites[label], span: form.valueSpan })))
  if (explicit) {
    assert.throws(() => locate(root, sites, code.replace('"submit"', '"button"')))
    assert.throws(() => locate(root, sites.map(s => s.kind === "text" ? { ...s, span: item.labelSpan } : s)))
    const direct = sites.filter(s => !["column", "button", "submitType", "text"].includes(s.kind))
    delete state.form.submitter
    assert.throws(() => locate(root, direct))
    state.form.submitter = submitter
  }
  assert.throws(() => locate(root, sites, code.replace('receiver "x"', 'receiver "y"')))
  assert.throws(() => locate(root, sites, code, rest.slice(1)))
  const web = editorProject(ir, "browser", revision, [])
  assert.throws(() => clientArtifact(graph, { ...web.basis, target: "macOS" }, true, web.files))
  for (const key of ["button", "input", "extra"]) {
    state[key] = {}
    assert.throws(() => locate(root))
    delete state[key]
  }
  for (const [index, target] of [[0, "param"], [1, "value"], [2, "draft"], [4, "value"]]) {
    replace(refs.with(index, { ...refs[index], target }))
    assert.throws(() => locate(root))
    replace(refs)
    assert.equal(locate(root).length, 1)
  }
})

function directEditorFixture(target, name, disabled) {
  const facts = clientFacts(target), { client, revision } = facts
  const { application, entry, sdk, theme } = client, page = client.pages[0]
  const pos = (start, end) => ({ file: page.span.file, start, end })
  const control = pos(30, 49), importSpan = sdk.references[1].span
  sdk.references.push({ ...sdk.references[1], span: control })
  const picker = name === "DatePicker" || name === "TimePicker"
  // 给解析和守卫留出空间，控件和状态的相对位置不变。
  const prefix = picker ? 80 : 0
  const at = (start, end) => pos(start + prefix, end + prefix)
  const group = name === "CheckboxGroup"
  const bindingSpan = at(110, 111), setterSpan = at(113, 116), span = at(119, 142)
  const initialSpan = group ? at(132, 141) : picker ? at(133, 140) : at(136, 140)
  const readSpan = group ? at(175, 176) : at(173, 174), handlerSpan = at(189, 192)
  const label = picker ? "00:00" : "A&B", labelSpan = at(216, 218 + label.length)
  facts.declarations.push({ id: "value", name: "x", span: bindingSpan }, { id: "setter", name: "set", span: setterSpan })
  const refs = [{ target: "value", span: readSpan }, { target: "setter", span: handlerSpan }]
  const coverage = facts.coverage[1]
  client.states = [{ owner: page.declaration, span, initialSpan, bindings: [bindingSpan, setterSpan] }]
  const toggle = name === "Switch"
  const input = { span: at(153, group ? 276 : 241), tagSpan: at(154, 154 + name.length), importSpan: control, readSpan, handlerSpan,
    labelSpan, label, changeSpan: at(179, 193),
    ...(toggle ? { checkedSpan: at(161, 175) } : { valueSpan: pos(readSpan.start - 7, readSpan.end + 1) }) }
  const parent = { span: at(143, 286), tagSpan: at(144, 148), importSpan }
  const prop = (name, span, valueSpan) => ({ kind: "property", name, span,
    nameSpan: pos(span.start, span.start + name.length), value: "dynamic", valueSpan })
  const attributes = [toggle ? prop("checked", input.checkedSpan, readSpan) : prop("value", input.valueSpan, readSpan),
    prop("onChange", input.changeSpan, handlerSpan), prop("accessibilityLabel", at(197, 218 + label.length), labelSpan)]
  if (disabled !== undefined) {
    const span = at(222, disabled ? 230 : 238), valueSpan = disabled ? span : at(232, 237)
    input.disabled = { span, valueSpan, value: disabled }
    attributes.push({ ...prop("disabled", span, valueSpan), value: disabled })
  }
  client.components = [
    { ...parent, origin: { kind: "sdk", importSpan }, name: "Page", attributes: [],
      children: [{ kind: "element", span: input.span }] },
    { span: input.span, tagSpan: input.tagSpan, name, origin: { kind: "sdk", importSpan: control }, children: [], attributes },
  ]
  const state = { span, initialSpan, importSpan, bindingSpan, setterSpan, input }
  const sources = facts.coverage.map(({ file }) => ({ file, length: 300, sha256: "c".repeat(64) }))
  const body = { ...parent, texts: [] }
  if (picker) {
    page.setupSpan.end += prefix
    page.span.end += prefix
    sources[1].length = 420
    const date = name === "DatePicker", literal = date ? "2000-02-29" : label
    const resultSpan = pos(106, 107), guardReceiverSpan = pos(145, 146), initialReceiverSpan = at(133, 134)
    const parse = { name: date ? "DateOnly" : "TimeOnly", span: pos(110, 129 + literal.length),
      receiverSpan: pos(110, 118), methodSpan: pos(119, 124),
      via: [{ span: pos(382, 390), moduleSpan: pos(398, 411), reexport: false }] }
    client.core = { digest: "b".repeat(64), parses: [parse] }
    facts.declarations.push({ id: "parsed", name: "p", span: resultSpan })
    for (const span of [guardReceiverSpan, initialReceiverSpan]) refs.push({ target: "parsed", span })
    body.pickerInput = { ...state, initial: date ? literal : "00:00:00.000000", coreDigest: client.core.digest,
      parse: { ...parse, literal, literalSpan: pos(125, 127 + literal.length),
        resultSpan, guardSpan: pos(140, 169), guardReceiverSpan, initialReceiverSpan } }
  } else if (group) {
    const arraySpan = at(231, 272)
    attributes.push(prop("options", at(222, 273), arraySpan))
    const options = ["a", "b"].map((key, i) => {
      const start = 232 + 20 * i
      return { span: at(start, start + 19), key, keySpan: at(start + 5, start + 8),
        label: "X", labelSpan: at(start + 15, start + 18) }
    })
    body.choiceInput = { ...state, initial: [{ key: "b", span: at(133, 136) }, { key: "a", span: at(137, 140) }],
      input: { ...input, kind: "checkbox", optionsSpan: arraySpan, arraySpan, options } }
  } else if (toggle) body.switchInput = { ...state, initial: true }
  else body.numberInput = { ...state, coreDigest: "a".repeat(64),
    coreSpan: at(0, 13), typeSpan: at(122, 133), decimalSpan: at(122, 128) }
  facts.references.push(...refs)
  coverage.referenceCount = refs.length
  return { graph: new SourceGraph(facts), coverage, revision, refs, origin: { application, entry, sdk, theme, sources },
    page: { ...page, pathSpan: page.route.pathSpan }, body }
}

test("浏览器选择器分开同文名称、解析原串和规范初值，守卫和读取须指向同一次解析", () => {
  const { graph, coverage, revision, refs, origin, page, body } = directEditorFixture("web", "TimePicker")
  const { input, parse, span, initialSpan } = body.pickerInput
  const ir = { kind: "webDocument", buildId: "", origin, document: { address: "/clock", page, body } }
  const path = "app/Editor.jsx", sites = []
  let code = ""
  function mark(kind, span, word) {
    sites.push({ kind, span, start: code.length, end: code.length + word.length })
    code += word + " "
  }
  mark("accessibilityLabel", input.labelSpan, '"00:00"')
  mark("literal", parse.literalSpan, '"00:00"')
  mark("initial", initialSpan, '"00:00:00.000000"')
  mark("state", span, "init")
  mark("read", input.readSpan, "x")
  mark("event", input.handlerSpan, "set")
  mark("input", input.tagSpan, "button")
  const build = (marks = sites, bytes = code) => editorProject(ir, "browser", revision, [[path, bytes, marks],
    ["app/clock/page.jsx"], ["app/base.css"], ["app/layout.jsx"], ["app/core/dist/parse.js"], ["app/core/dist/time.js"],
    ["app/ui/dialog.mjs"], ["app/ui/time.mjs"], ["app/web/dialog.mjs"], ["app/web/picker.mjs"],
    ["package.json"], ["next.config.mjs"], ["pnpm-lock.yaml"], ["pnpm-workspace.yaml"]])
  const original = build()
  const locate = ({ basis, files } = original, query = { span }) => locateGenerated(graph, basis, files, query)
  for (const site of sites) {
    assert.deepEqual(locate(original, { span: site.span }), [{ ...site, path }])
    assert.deepEqual(locate(original, { path, offset: site.start }), [{ ...site, path }])
  }
  const moved = sites.with(0, { ...sites[0], span: parse.literalSpan }).with(1, { ...sites[1], span: input.labelSpan })
  assert.throws(() => locate(build(moved)))
  assert.throws(() => locate(build(sites, code.replace(".000000", ".000001"))))
  assert.throws(() => clientArtifact(graph, { ...original.basis, target: "macOS" }, true, original.files))
  body.pickerInput.coreDigest = "f".repeat(64)
  assert.throws(() => locate(build()))
  let version = coverage.version
  function replace(references) {
    assert.ok(graph.update(revision, { revision, declarations: [], references, coverage: [
      { ...coverage, replaces: version, version: ++version, referenceCount: references.length }] }))
  }
  for (const ref of refs) {
    replace(refs.filter(r => r !== ref))
    assert.throws(() => locate())
    replace(refs.map(r => r === ref ? { ...r, target: r.target === "value" ? "setter" : "value" } : r))
    assert.throws(() => locate())
    replace(refs)
    assert.equal(locate().length, 1)
  }
})

test("独立开关区分禁用简写、显式假和省略，读取与更新只认同次状态的原引用", () => {
  for (const disabled of [undefined, false, true]) {
    const { graph, coverage, revision, refs, origin, page, body } = directEditorFixture("web", "Switch", disabled)
    const { span, initialSpan, input } = body.switchInput
    const ir = { kind: "webDocument", buildId: "", origin, document: { address: "/", page, body } }
    const path = "app/Editor.jsx"
    const code = 'const [checked, set] = init(true); <input aria-label={"A\\u0026B"} checked={checked}' +
      (disabled === undefined ? "" : ` disabled={${disabled}}`) + ' onChange={e => set(e)} />'
    const mark = (kind, span, word, start = code.lastIndexOf(word)) => ({ kind, span, start, end: start + word.length })
    const sites = [mark("state", span, "init"), mark("initial", initialSpan, "true", code.indexOf("true")),
      mark("input", input.tagSpan, "input"), mark("accessibilityLabel", input.labelSpan, '"A\\u0026B"'),
      mark("read", input.readSpan, "checked")]
    if (input.disabled) sites.push(mark("disabled", input.disabled.valueSpan, String(disabled)))
    sites.push(mark("event", input.handlerSpan, "set"))
    const build = (marks, bytes = code) => editorProject(ir, "browser", revision, [[path, bytes, marks], ["app/page.jsx"],
      ["app/base.css"], ["app/layout.jsx"], ["package.json"], ["next.config.mjs"], ["pnpm-lock.yaml"], ["pnpm-workspace.yaml"]])
    const project = build(sites)
    const locate = ({ basis, files }, query = { span }) => locateGenerated(graph, basis, files, query)
    for (const site of sites) {
      assert.deepEqual(locate(project, { span: site.span }), [{ ...site, path }])
      assert.deepEqual(locate(project, { path, offset: site.start }), [{ ...site, path }])
    }
    assert.throws(() => locate(build(sites.with(4, { ...sites[4], span: input.checkedSpan }))))
    if (input.disabled) {
      assert.throws(() => locate(build(sites.filter(site => site.kind !== "disabled"))))
      assert.throws(() => locate(build(sites.with(5, { ...sites[5], span: initialSpan }))))
    }
    const moved = build(sites.with(4, mark("read", input.readSpan, "checked", code.indexOf("checked="))))
    assert.throws(() => locate({ ...moved, basis: project.basis }))
    assert.throws(() => clientArtifact(graph, { ...project.basis, target: "android" }, true, project.files))
    input.label = "A\rB"
    assert.throws(() => locate(build(sites, code.replace("0026", "000d"))))
    input.label = "A&B"
    ir.document.address = "/other"
    assert.throws(() => locate(build(sites)))
    assert.ok(graph.update(revision, { revision, declarations: [], references: refs.with(1, { ...refs[1], target: "value" }),
      coverage: [{ ...coverage, replaces: 1, version: 2 }] }))
    assert.throws(() => locate(project))
  }
})

test("浏览器选择组分别核对同文候选和反序初值，不能换位或改键", () => {
  const { graph, origin, page, body, revision } = directEditorFixture("web", "CheckboxGroup")
  const ir = { kind: "webDocument", buildId: "", origin, document: { address: "/", page, body } }
  const { span, initial, input } = body.choiceInput
  const path = "app/Editor.jsx", sites = []
  let code = ""
  function mark(kind, span, value) {
    const start = code.length
    code += value
    sites.push({ kind, span, start, end: code.length })
    code += " "
  }
  mark("input", input.tagSpan, '"checkbox"')
  mark("accessibilityLabel", input.labelSpan, '"A\\u0026B"')
  for (const option of input.options) {
    mark("optionKey", option.keySpan, JSON.stringify(option.key))
    mark("optionLabel", option.labelSpan, '"X"')
  }
  mark("state", span, "init")
  for (const item of initial) mark("initial", item.span, JSON.stringify(item.key))
  mark("read", input.readSpan, "current")
  mark("options", input.optionsSpan, "choices")
  mark("event", input.handlerSpan, "update")
  function locate(marks, bytes = code) {
    const { basis, files } = editorProject(ir, "browser", revision, [[path, bytes, marks], ["app/Choices.jsx"],
      ["app/ui/selection.mjs"], ["app/page.jsx"], ["app/base.css"], ["app/layout.jsx"], ["package.json"],
      ["next.config.mjs"], ["pnpm-lock.yaml"], ["pnpm-workspace.yaml"]])
    return locateGenerated(graph, basis, files, { span: input.options[1].labelSpan })
  }
  assert.deepEqual(locate(sites), [{ ...sites[5], path }])
  for (const kind of ["optionLabel", "initial"]) {
    const swapped = structuredClone(sites)
    const [a, b] = swapped.filter(site => site.kind === kind)
    const first = a.span
    a.span = b.span
    b.span = first
    assert.throws(() => locate(swapped))
  }
  assert.throws(() => locate(sites, code.replace('"a"', '"c"')))
  assert.throws(() => locate(sites, code.replace('"b" "a"', '"a" "b"')))
})

test("独立数值页按原路由核完整文件，读取和直接传入的更新函数必须属于同一状态", () => {
  const { graph, coverage, revision, refs, origin, page, body } = directEditorFixture("web", "InputNumber")
  const { span, initialSpan, input } = body.numberInput, { handlerSpan, readSpan, labelSpan } = input
  const document = { address: "/", page, body }, path = "app/Editor.jsx"
  const ir = { kind: "webDocument", buildId: "", origin, document }
  // 使用另一种局部命名与属性顺序，事件只标直接引用。
  const code = 'const [x, save] = init(null); bind({change:save, value:x, label:"A\\u0026B"}); <input />'
  function mark(kind, span, word) {
    const start = code.lastIndexOf(word)
    return { kind, span, start, end: start + word.length }
  }
  const sites = [mark("state", span, "init"), mark("initial", initialSpan, "null"), mark("event", handlerSpan, "save"),
    mark("read", readSpan, "x"), mark("accessibilityLabel", labelSpan, '"A\\u0026B"'), mark("input", input.tagSpan, "input")]
  const rest = ["app/layout.jsx", "app/base.css", "app/core/dist/decimal.js", "app/core/dist/parse.js",
    "app/web/number.mjs", "app/ui/number.mjs", "app/ui/editor.mjs", "package.json", "next.config.mjs",
    "pnpm-lock.yaml", "pnpm-workspace.yaml"]
  const build = (route, marks = sites, files = rest) => editorProject(ir, "browser", revision,
    [[path, code, marks], [route], ...files.map(name => [name])])
  function lookup({ basis, files }, query = { span: handlerSpan }) {
    return locateGenerated(graph, basis, files, query)
  }
  const home = build("app/page.jsx")
  for (const site of sites) {
    assert.deepEqual(lookup(home, { span: site.span }), [{ ...site, path }])
    assert.deepEqual(lookup(home, { path, offset: site.start }), [{ ...site, path }])
  }
  assert.throws(() => lookup(build("app/page.jsx", sites.slice(1))))
  assert.throws(() => lookup(build("app/page.jsx", sites.with(2, { ...sites[2], span: readSpan }))))
  assert.throws(() => lookup(build("app/page.jsx", sites, rest.with(2, "app/other.js"))))
  assert.throws(() => clientArtifact(graph, { ...home.basis, target: "macOS" }, true, home.files))
  assert.throws(() => lookup({ ...home, basis: { ...home.basis, target: "wechat" } }))
  body.state = {}
  assert.throws(() => lookup(build("app/page.jsx")))
  delete body.state
  input.parameterSpan = handlerSpan
  assert.throws(() => lookup(build("app/page.jsx")))
  delete input.parameterSpan
  for (const route of ["app", "aux", "com1", "a/b", "a%2fb", "a".repeat(64)]) {
    document.address = "/" + route
    assert.throws(() => lookup(build("app/" + route + "/page.jsx")))
  }
  document.address = "/sample"
  assert.throws(() => lookup(build("app/page.jsx")))
  const nested = build("app/sample/page.jsx")
  assert.equal(lookup(nested).length, 1)
  const replace = (version, references) => assert(graph.update(revision, { revision, declarations: [], references,
    coverage: [{ ...coverage, replaces: version - 1, version, referenceCount: references.length }] }))
  replace(2, refs.with(1, { ...refs[1], target: "value" }))
  assert.throws(() => lookup(nested))
  replace(3, refs)
  assert.equal(lookup(nested).length, 1)
})

test("浏览器输入名称须回到原属性，输入与回显共用状态，事件两处保留同一回调和原实参", () => {
  const { graph, revision, coverage, uses, attribute, state, project: build } = inputFixture("browser")
  const { span, initialSpan, input, text: { expressionSpan: display } } = state
  const { label, labelSpan, readSpan: field, handlerSpan: handler, parameterSpan, update } = input
  const path = "app/Editor.jsx"
  const earlyRead = "field.current.value"
  // 生成代码可改局部名称、空白和属性次序，原绑定和每次出现仍须核实。
  const source = `const [value, write] = useState(""); const early = ${earlyRead}; ` +
    'function edit(event) { const draft = event.currentTarget.value; write(draft) } ' +
    '<input onChange={edit}\naria-label = {"A\\u0026B"} value={value} /><span>{value}</span>'
  let offset = 0
  function mark(kind, span, fragment) {
    const start = source.indexOf(kind === "read" ? fragment + "}" : fragment, offset)
    assert.ok(start >= 0)
    offset = start + fragment.length
    return { kind, span, start, end: offset }
  }
  const sites = [mark("state", span, "useState"), mark("initial", initialSpan, '""'), mark("event", handler, "edit"),
    mark("parameter", parameterSpan, "draft"), mark("update", update.setterSpan, "write"),
    mark("argument", update.argumentSpan, "draft"), mark("input", input.tagSpan, "input"),
    mark("event", handler, "edit"), mark("accessibilityLabel", labelSpan, '"A\\u0026B"'),
    mark("read", field, "value"), mark("read", display, "value")]
  function project(marks = sites, code = source) {
    return build([[path, code, marks], ["app/base.css"], ["app/layout.jsx"], ["app/page.jsx"], ["package.json"],
      ["next.config.mjs"], ["pnpm-lock.yaml"], ["pnpm-workspace.yaml"]])
  }
  const original = project()
  function locate(root, { basis, files } = original) {
    return locateGenerated(graph, basis, files, root)
  }
  assert.deepEqual(locate({ span: handler }).map(h => h.start), [source.indexOf("edit"), source.lastIndexOf("edit")])
  for (const site of sites) assert.deepEqual(locate({ path, offset: site.start }), [{ ...site, path }])
  assert.deepEqual(locate({ span: labelSpan }), [{ ...sites[8], path }])
  const [sourceLabel] = graph.query({ revision, roots: [{ span: labelSpan }] }).results
  assert.deepEqual(sourceLabel.bindings[0].component.attributes.find(a => a.name === "accessibilityLabel").span, attribute)
  // 即便映射来自本次生成，也不能缺少名称、漏掉回调或重复挪用另一处读取。
  for (const marks of [sites.toSpliced(8, 1), sites.toSpliced(7, 1), sites.with(9, { ...sites[9], span: display })]) {
    assert.throws(() => locate({ span }, project(marks)), /生成位置/)
  }
  for (const wrong of [undefined, "   ", "A<B"]) {
    state.input.label = wrong
    assert.throws(() => locate({ span: labelSpan }, project()))
  }
  state.input.label = label
  state.input.labelSpan = attribute
  assert.throws(() => locate({ span }, project(sites.with(8, { ...sites[8], span: attribute }))), /生成位置/)
  state.input.labelSpan = labelSpan
  const early = source.indexOf(earlyRead)
  assert.deepEqual(locate({ path, offset: early }), [])
  const prop = source.indexOf("value={value}")
  assert.deepEqual(locate({ path, offset: prop }), [])
  // 重算文件和映射不能替换宿主独立核准的原件。同文的属性名也不能替代右值。
  for (const altered of [
    project(sites.with(9, { ...sites[9], start: prop, end: prop + 5 })),
    project(sites.with(2, { ...sites[2], start: early, end: early + earlyRead.length })),
    project(sites, source.replace("aria-label", "data-blank")),
  ]) {
    assert.throws(() => locate({ span }, { basis: original.basis, files: altered.files }), /受信构建/)
  }
  let version = coverage.version
  function replace(references) {
    assert.ok(graph.update(revision, { revision, declarations: [], references,
      coverage: [{ ...coverage, replaces: version, version: ++version }] }))
  }
  for (const [i, use] of uses.entries()) {
    replace(uses.with(i, { ...use, target: use.target === "state" ? "parameter" : "state" }))
    assert.throws(() => locate({ span: handler }))
    replace(uses)
    assert.equal(locate({ span: use.span }).length, 1)
  }
  state.button = {}
  assert.throws(() => locate({ span }, project()), /生成位置/)
})

test("微信独立输入把回调同时定位到脚本和视图，输入与回显的读取各归原位", () => {
  const { graph, revision, coverage, uses, state, project } = inputFixture("wechat")
  const { input, text } = state
  const script = "pages/home/index.js", view = "pages/home/index.wxml"
  function marked(path, parts) {
    let code = ""
    const sites = parts.map(([kind, span, word]) => {
      const start = Buffer.byteLength(code)
      code += word + " "
      return { kind, span, start, end: start + Buffer.byteLength(word) }
    })
    return [path, code, sites]
  }
  const handler = ["event", input.handlerSpan, "edit"]
  const logic = [["state", state.span, "draft"], ["initial", state.initialSpan, '""'],
    ["accessibilityLabel", input.labelSpan, '"A\\u0026B"'], handler, ["parameter", input.parameterSpan, "x"],
    ["update", input.update.setterSpan, "write"], ["argument", input.update.argumentSpan, "x"]]
  const controls = [["input", input.tagSpan, "input"], ["read", input.readSpan, "draft"], handler,
    ["read", text.expressionSpan, "echo"]]
  function pair(js, wxml) {
    return project([marked(script, js), marked(view, wxml), ["app.js"], ["app.json"], ["app.wxss"], ["pages/home/index.json"]])
  }
  const current = pair(logic, controls)
  function locate(query, { basis, files } = current) {
    return locateGenerated(graph, basis, files, query)
  }
  assert.deepEqual(locate({ span: input.handlerSpan }).map(hit => hit.path), [script, view])
  for (const { path, sites } of JSON.parse(current.files.sourceMap).files) {
    for (const site of sites) assert.deepEqual(locate({ path, offset: site.start }), [{ ...site, path }])
  }
  const root = { span: text.expressionSpan }
  assert.throws(() => locate(root, pair([...logic, handler], controls.toSpliced(2, 1))), /生成位置/)
  assert.throws(() => locate(root, pair(logic, controls.with(1, controls[3]))), /生成位置/)
  assert.throws(() => locate(root, { ...current, basis: { ...current.basis, target: "browser" } }), /受信构建/)
  const moved = pair(logic.with(4, logic[6]).with(6, logic[4]), controls)
  assert.deepEqual(moved.files.generated, current.files.generated)
  assert.throws(() => locate(root, { basis: current.basis, files: moved.files }), /受信构建/)
  assert.ok(graph.update(revision, { revision, declarations: [], references: uses.with(3, { ...uses[3], target: "state" }),
    coverage: [{ ...coverage, replaces: coverage.version, version: coverage.version + 1 }] }))
  assert.throws(() => locate(root), /生成位置/)
})

function nativeEditor(graph, { basis, files: { plan } }, rows, required) {
  const { origin } = JSON.parse(plan)
  const encode = data => Buffer.from(JSON.stringify(data))
  const hash = data => createHash("sha256").update(data).digest("hex")
  return (reference, sites = rows, capabilities = required, target = "android",
    failure = { page: 0, reference, reason: "Capability" }) => {
    const manifest = encode({ version: 1, entry: 1, target, buildId: basis.buildId, sdkAbi: origin.sdk.abi,
      theme: origin.theme.digest, required: capabilities,
      pages: [{ route: "/", bytes: 100, sha256: "a".repeat(64), references: rows.map((_, i) => i + 1) }] })
    const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages: [sites] })
    return locateNativeFailure(graph, { ...basis, target, manifestSha256, sourceMapSha256: hash(sourceMap) },
      { plan, manifest, sourceMap }, failure)
  }
}

test("普通原生定位遇到未知内容时不能只交付页面和容器", () => {
  const { graph, revision, origin, page, body } = directEditorFixture("app", "Switch")
  const { switchInput, ...content } = body
  const ir = { kind: "appNavigation", buildId: "", origin,
    root: { route: "/", page, content: { ...content, futureEditor: switchInput } } }
  const project = editorProject(ir, "android", revision, [])
  const rows = [{ kind: "page", span: page.declaration }, { kind: "content", span: body.tagSpan }]
  const locate = nativeEditor(graph, project, rows, { content: true })
  for (const reference of [1, 2]) assert.throws(() => locate(reference), /客户端产物/)
  ir.root.content = content
  const ordinary = nativeEditor(graph, editorProject(ir, "android", revision, []), rows, { content: true })
  for (const key of ["textForm", "switchForm", "pickerInput", "routeResult"]) {
    assert.throws(() => ordinary(1, rows, { content: true, [key]: true }), /原生引用/)
  }
})

test("macOS 选择器从初值回查解析原串，不混用同文名称、其他能力或其他目标", () => {
  const { graph, revision, origin, page, body } = directEditorFixture("web", "TimePicker")
  const { span, initialSpan, parse, input } = body.pickerInput
  const ir = { kind: "webDocument", buildId: "", origin, document: { address: "/", page, body } }
  const rows = [
    ["page", page.declaration], ["content", body.tagSpan], ["state", span], ["initial", initialSpan],
    ["pickerInput", input.tagSpan], ["read", input.readSpan], ["accessibilityLabel", input.labelSpan],
    ["event", input.handlerSpan],
  ].map(([kind, span]) => ({ kind, span }))
  const required = { content: true, text: false, button: false, disabled: false,
    loading: false, navigate: false, parameter: false, state: true, pickerInput: true }
  const locate = nativeEditor(graph, editorProject(ir, "macOS", revision, []), rows, required)
  assert.deepEqual(locate(4, rows, required, "macOS"), { scope: "site", reason: "Capability", direct: true,
    kind: "initial", span: initialSpan, literalSpan: parse.literalSpan })
  assert.deepEqual(locate(7, rows, required, "macOS").span, input.labelSpan)
  for (const i of [3, 6]) {
    assert.throws(() => locate(4, rows.with(i, { ...rows[i], span: parse.literalSpan }), required, "macOS"))
  }
  assert.throws(() => locate(5, rows, { ...required, pickerInput: false, numberInput: true }, "macOS"))
  assert.throws(() => locate(5, rows, required, "windows"))
})

test("原生选择组按候选原序定位同文项，反序初值按键关联", () => {
  const { graph, revision, origin, page, body } = directEditorFixture("app", "CheckboxGroup")
  const { span, initialSpan, initial, input } = body.choiceInput
  const ir = { kind: "appNavigation", buildId: "", origin, root: { route: "/", page, content: body } }
  const project = editorProject(ir, "android", revision, [])
  const rows = [
    ["page", page.declaration], ["content", body.tagSpan], ["state", span], ["initial", initialSpan],
    ["choiceInput", input.tagSpan], ["read", input.readSpan], ["accessibilityLabel", input.labelSpan],
    ["event", input.handlerSpan], ...input.options.map(item => ["choiceOption", item.span]),
  ].map(([kind, span]) => ({ kind, span }))
  const required = { content: true, text: false, button: false, disabled: false, loading: false,
    navigate: false, parameter: false, state: true, choiceInput: true }
  const locate = nativeEditor(graph, project, rows, required)
  assert.deepEqual(locate(4).span, initialSpan)
  for (const [i, item] of input.options.entries()) {
    assert.deepEqual(locate(9 + i), { scope: "site", reason: "Capability", kind: "choiceOption", direct: false,
      span: item.span, keySpan: item.keySpan, labelSpan: item.labelSpan, initialSpan: initial[1 - i].span })
  }
  assert.throws(() => locate(5, rows, { ...required, choiceInput: undefined }))
  assert.throws(() => locate(1, [...rows.slice(0, 8), rows[9], rows[8]]))
  assert.throws(() => nativeEditor(graph, project, rows.slice(0, 2), required)(1))
  assert.throws(() => clientArtifact(graph, { ...project.basis, target: "wechat" }, false, project.files))
})

test("原生开关按页块次序回指状态、标签与更新引用，仅显式禁用占第九项", () => {
  for (const disabled of [undefined, false, true]) {
    const { graph, revision, origin, page, body, coverage, refs } = directEditorFixture("app", "Switch", disabled)
    const { span, initialSpan, input } = body.switchInput
    input.label = "a\r"
    const ir = { kind: "appNavigation", buildId: "", origin, root: { route: "/", page, content: body } }
    const rows = [
      ["page", page.declaration], ["content", body.tagSpan], ["state", span], ["initial", initialSpan],
      ["switchInput", input.tagSpan], ["read", input.readSpan], ["accessibilityLabel", input.labelSpan],
      ["event", input.handlerSpan],
    ].map(([kind, span]) => ({ kind, span }))
    if (input.disabled) rows.push({ kind: "disabled", span: input.disabled.valueSpan })
    const required = { content: true, text: false, button: false, disabled: disabled !== undefined, loading: false,
      navigate: false, parameter: false, state: true, switchInput: true }
    const project = editorProject(ir, "android", revision, [])
    const locate = nativeEditor(graph, project, rows, required)
    for (const [i, site] of rows.entries()) {
      assert.deepEqual(locate(i + 1), { scope: i === 0 ? "page" : "site", reason: "Capability", ...site, direct: true })
    }
    assert.throws(() => locate(1, rows, { ...required, disabled: !required.disabled }))
    assert.throws(() => locate(1, rows, { ...required, switchInput: undefined, numberInput: true }))
    assert.throws(() => locate(1, rows.with(4, { ...rows[4], kind: "input" })))
    assert.throws(() => locate(1, rows.with(7, { ...rows[7], span: input.readSpan })))
    assert.throws(() => nativeEditor(graph, project, rows.slice(0, 2), { content: true })(1))
    assert.throws(() => clientArtifact(graph, { ...project.basis, target: "wechat" }, false, project.files))
    assert.ok(graph.update(revision, { revision, references: [refs[0]], declarations: [],
      coverage: [{ ...coverage, replaces: 1, version: 2, referenceCount: 1 }] }))
    assert.throws(() => locate(1))
  }
})

test("Android 数值页按八处引用核原绑定，不能借用普通文本输入能力或跨端定位", () => {
  const { graph, revision, origin, page, body, coverage, refs } = directEditorFixture("app", "InputNumber")
  const { span, initialSpan, input } = body.numberInput
  const ir = { kind: "appNavigation", buildId: "", origin, root: { route: "/", page, content: body } }
  const rows = [
    ["page", page.declaration], ["content", body.tagSpan], ["state", span], ["initial", initialSpan],
    ["numberInput", input.tagSpan], ["read", input.readSpan], ["accessibilityLabel", input.labelSpan],
    ["event", input.handlerSpan],
  ].map(([kind, span]) => ({ kind, span }))
  const required = { content: true, text: false, button: false, disabled: false, loading: false,
    navigate: false, parameter: false, state: true, numberInput: true }
  const locate = nativeEditor(graph, editorProject(ir, "android", revision, []), rows, required)
  for (const [i, site] of rows.entries()) {
    assert.deepEqual(locate(i + 1), { scope: i === 0 ? "page" : "site", reason: "Capability", ...site, direct: true })
  }
  assert.throws(() => locate(5, rows, { ...required, numberInput: undefined, input: true, text: true }))
  assert.throws(() => locate(5, rows, required, "iOS"))
  assert.throws(() => locate(5, rows.with(4, { ...rows[4], kind: "input" })))
  assert.throws(() => locate(5, rows.with(5, { ...rows[5], span: input.handlerSpan })))
  assert.ok(graph.update(revision, { revision, references: refs.with(1, { ...refs[1], target: "value" }),
    declarations: [], coverage: [{ ...coverage, replaces: 1, version: 2 }] }))
  assert.throws(() => locate(8))
})

for (const [title, explicit, toggle] of formCases) test(title +
  "的 macOS 表单按引用区分同文初值、字段、提交事件和回显", () => {
  const { graph, ir, revision, refs, replace } = formFixture(explicit, toggle)
  const { page, body } = ir.document, { state } = body, { form } = state
  const { item, update, submitter, branches } = form
  const rows = [
    ["page", page.declaration], ["content", body.tagSpan], ["state", state.span], ["initial", state.initialSpan],
    ["form", form.tagSpan], ["fieldName", form.nameSpan], ["fieldInitial", form.valueSpan], ["event", form.submitSpan],
    ["parameter", form.parameterSpan], ["update", update.setterSpan], ["receiver", update.receiverSpan],
    ["argument", update.memberSpan],
    ...(toggle ? [["whenTrue", branches.whenTrue.valueSpan], ["whenFalse", branches.whenFalse.valueSpan]] : []),
    ...(explicit ? [["column", submitter.column.tagSpan]] : []),
    ["item", item.tagSpan], ["field", item.fieldSpan], ["label", item.labelSpan],
    toggle ? ["switchInput", item.switch.tagSpan] : ["input", item.input.tagSpan],
    ...(explicit ? [["button", submitter.button.tagSpan], ["submitType", submitter.button.typeSpan],
      ["text", submitter.button.valueSpan]] : []), ["read", state.text.expressionSpan],
  ].map(([kind, span]) => ({ kind, span }))
  const common = { content: true, text: true, button: explicit, disabled: false, loading: false,
    navigate: false, parameter: false, state: true, ...(explicit && { column: true }) }
  const text = { ...common, input: true, textForm: true }
  const required = toggle ? { ...common, switchInput: true, switchForm: true } : text
  const project = editorProject(ir, "macOS", revision, [])
  const locate = nativeEditor(graph, project, rows, required)
  for (const [i, site] of rows.entries()) {
    assert.deepEqual(locate(i + 1, rows, required, "macOS"),
      { scope: i ? "site" : "page", reason: "Capability", ...site, direct: true })
  }
  const formAt = (sites = rows, caps = required) => locate(5, sites, caps, "macOS")
  for (const key of Object.keys(required).filter(k => required[k])) {
    assert.throws(() => formAt(rows, { ...required, [key]: undefined }))
  }
  if (toggle) {
    const old = rows.with(18, { ...rows[18], kind: "input" })
    assert.throws(() => formAt(old))
    old.splice(12, 2)
    assert.throws(() => nativeEditor(graph, project, old, text)(5, old, text, "macOS"))
    assert.throws(() => formAt(rows, text))
    assert.throws(() => formAt(rows.with(12, { ...rows[12], span: rows[13].span })
      .with(13, { ...rows[13], span: rows[12].span })))
  }
  assert.throws(() => locate(5, rows, required, "windows"))
  assert.throws(() => formAt(rows.with(3, { ...rows[3], span: form.valueSpan })))
  assert.throws(() => formAt(rows.with(11, { ...rows[11], span: item.memberSpan })))
  if (explicit) assert.throws(() => formAt(rows.with(-2, { ...rows.at(-2), span: item.labelSpan })))
  replace(refs.with(2, { ...refs[2], target: "draft" }))
  assert.throws(() => formAt())
  replace(refs)
  assert.deepEqual(formAt().span, form.tagSpan)
})

test("原生输入缺能力可定位到控件，两处读和同名参数不能换位或改绑", () => {
  const { graph, revision, coverage, uses, state, project } = inputFixture("wechat")
  const fixture = project([])
  const { root } = JSON.parse(fixture.files.plan), { input } = state
  const rows = [
    ["page", root.page.declaration], ["content", root.content.tagSpan], ["state", state.span],
    ["initial", state.initialSpan], ["input", input.tagSpan], ["read", input.readSpan],
    ["accessibilityLabel", input.labelSpan], ["event", input.handlerSpan], ["parameter", input.parameterSpan],
    ["update", input.update.setterSpan], ["argument", input.update.argumentSpan], ["read", state.text.expressionSpan],
  ].map(([kind, span]) => ({ kind, span }))
  const required = { content: true, text: true, button: false, disabled: false, loading: false, navigate: false,
    parameter: false, state: true, input: true }
  const locate = nativeEditor(graph, fixture, rows, required)
  assert.deepEqual(locate(5), { scope: "site", reason: "Capability", ...rows[4], direct: true })
  assert.deepEqual(locate(12).span, state.text.expressionSpan)
  assert.deepEqual(locate(null), { scope: "unknown", reason: "Capability" })
  assert.throws(() => locate(5, rows, { ...required, input: undefined }), /原生引用/)
  assert.throws(() => locate(5, rows.with(5, rows[11]).with(11, rows[5])), /原生引用/)
  assert.throws(() => locate(5, rows.with(10, { ...rows[10], span: input.parameterSpan })), /原生引用/)
  assert.ok(graph.update(revision, { revision, declarations: [], references: uses.with(3, { ...uses[3], target: "state" }),
    coverage: [{ ...coverage, replaces: coverage.version, version: coverage.version + 1 }] }))
  assert.throws(() => locate(5), /生成位置/)
})

test("状态读写按同一声明核对，原生错误位置与生成代码区分读取、点击及设置值", () => {
  const encode = data => Buffer.from(JSON.stringify(data))
  const hash = data => createHash("sha256").update(data).digest("hex")
  for (const web of [true, false]) {
    const facts = clientFacts(web ? "web" : "app")
    const { client, revision } = facts
    const { application, entry, sdk, theme } = client, page = client.pages[0]
    const at = (start, end) => ({ file: page.span.file, start, end })
    const importSpan = sdk.references[1].span
    const positions = { state: at(120, 132), initial: at(128, 131), read: at(175, 176),
      event: at(210, 226), update: at(218, 220), value: at(221, 225), text: at(228, 229) }
    const bindingSpan = at(110, 111), setterSpan = at(113, 115)
    client.states = [{ owner: page.declaration, span: positions.state, initialSpan: positions.initial,
      bindings: [bindingSpan, setterSpan] }]
    for (const [id, span] of [["read", bindingSpan], ["update", setterSpan]]) {
      facts.declarations.push({ id, name: id, span })
      facts.references.push({ target: id, span: positions[id] })
    }
    facts.coverage[1].referenceCount = 2
    const node = (name, start, end) => {
      const site = { span: at(start, end), tagSpan: at(start + 1, start + 1 + name.length) }
      const component = { name, ...site, origin: { kind: "sdk", importSpan }, attributes: [], children: [] }
      client.components.push(component)
      return component
    }
    const root = node("Page", 143, 260), label = node("Text", 165, 185), button = node("Button", 190, 240)
    root.children = [label, button].map(({ span }) => ({ kind: "element", span }))
    label.children.push({ kind: "expression", span: at(174, 177) })
    button.children.push({ kind: "text", span: positions.text })
    button.attributes.push({ kind: "property", name: "onClick", span: at(199, 227), nameSpan: at(199, 206),
      value: "dynamic", valueSpan: positions.event })
    const element = ({ span, tagSpan }) => ({ span, tagSpan, importSpan })
    const state = { span: positions.state, initialSpan: positions.initial, importSpan, bindingSpan, setterSpan,
      text: { ...element(label), expressionSpan: positions.read },
      button: { ...element(button), clickSpan: button.attributes[0].span, handlerSpan: positions.event,
        valueSpan: positions.text, update: { span: at(218, 226), setterSpan: positions.update, valueSpan: positions.value } } }
    const body = { ...element(root), texts: [], state }
    const sources = facts.coverage.map(({ file }) => ({ file, length: 300, sha256: hash(file) }))
    const ir = { kind: web ? "webDocument" : "appNavigation", buildId: "", origin: { application, entry, sdk, theme, sources },
      ...(web ? { document: { address: "/", page, body } } : { root: { route: "/", page, content: body } }) }
    const buildId = hash(encode(ir)), plan = encode({ ...ir, buildId })
    const target = web ? "browser" : "wechat"
    const generated = new Map()
    function file(path, names = []) {
      const bytes = Buffer.from(names.join(" "))
      generated.set(path, bytes)
      let start = 0
      const sites = names.map(kind => {
        const end = start + kind.length, site = { kind, span: positions[kind], start, end }
        start = end + 1
        return site
      })
      return { path, sha256: hash(bytes), sites }
    }
    const files = web ? [file("app/Action.jsx", ["state", "initial", "event", "update", "value", "read", "event", "text"]),
      ...["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "next.config.mjs"].map(path => file(path))]
      : [file("pages/home/index.js", ["state", "initial", "text", "event", "value", "update"]),
        file("pages/home/index.wxml", ["read", "event", "text"])]
    const graph = new SourceGraph(facts)
    function locate(span, entries = files, index = graph) {
      const sourceMap = encode({ target, buildId, files: entries })
      return locateGenerated(index, { target, buildId, revision, sources, sourceMapSha256: hash(sourceMap) },
        { plan, sourceMap, generated }, { span })
    }
    for (const [name, span] of Object.entries(positions)) {
      assert.deepEqual(locate(span).map(x => x.kind), files.flatMap(f => f.sites.filter(s => s.kind === name).map(s => s.kind)))
    }
    for (const change of [f => f[0].sites.splice(f[0].sites.findIndex(s => s.kind === "event"), 1),
      f => f[0].sites.find(s => s.kind === "value").kind = "argument",
      f => f[0].sites.find(s => s.kind === "value").span = positions.initial,
      f => f[0].sites.find(s => s.kind === "update").span = positions.read]) {
      const copy = structuredClone(files)
      change(copy)
      assert.throws(() => locate(positions.state, copy))
    }
    const rows = Object.entries({ page: page.declaration, content: body.tagSpan, state: positions.state,
      initial: positions.initial, read: positions.read, button: button.tagSpan, text: positions.text,
      event: positions.event, update: positions.update, value: positions.value }).map(([kind, span]) => ({ kind, span }))
    const host = web ? "linux" : "android"
    const required = { content: true, text: true, button: true, disabled: false, loading: false,
      navigate: false, parameter: false, state: true }
    function native(reference, mapping = rows, capabilities = required) {
      const manifest = encode({ version: 1, entry: 1, target: host, buildId, sdkAbi: sdk.abi, theme: theme.digest,
        required: capabilities, pages: [{ route: "/", references: rows.map((_, i) => i + 1) }] })
      const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages: [mapping] })
      const basis = { buildId, revision, sources, target: host, manifestSha256, sourceMapSha256: hash(sourceMap) }
      const reason = reference === 5 ? "Capability" : "Instruction"
      return locateNativeFailure(graph, basis, { plan, manifest, sourceMap }, { page: 0, reference, reason })
    }
    for (const [i, site] of rows.entries()) {
      const hit = native(i + 1)
      assert.equal(hit.scope, i === 0 ? "page" : "site")
      assert.equal(hit.kind, site.kind)
      assert.deepEqual(hit.span, site.span)
      assert.equal(hit.direct, site.kind !== "value")
    }
    assert.equal(native(undefined).scope, "unknown")
    assert.throws(() => native(3, rows, { ...required, state: false }))
    assert.throws(() => native(3, rows.with(8, rows[4])))
    assert.throws(() => native(5, rows.with(4, { ...rows[4], kind: "parameter" })))
    const coverage = facts.coverage[1]
    let version = coverage.version
    function replace(references) {
      const next = version + 1
      assert.ok(graph.update(revision, { revision, declarations: [], references,
        coverage: [{ ...coverage, referenceCount: references.length, replaces: version, version: next }] }))
      version = next
    }
    for (const [use, other] of [[5, 9], [9, 5]]) {
      const active = facts.references.slice(1)
      const retained = active.find(r => r.span === rows[other - 1].span)
      const wrong = { span: rows[use - 1].span, target: retained.target }
      for (const refs of [[retained], [retained, wrong], [...active, wrong]]) {
        replace(refs)
        assert.equal(native(use).direct, false)
        for (const ref of [3, 4, 8, other]) assert.equal(native(ref).direct, true)
        assert.throws(() => locate(positions.state))
      }
      replace(active)
      assert.equal(native(use).direct, true)
      assert.equal(locate(positions.update).length, 1)
    }
    facts.references[2].target = "read"
    assert.throws(() => locate(positions.text, files, new SourceGraph(facts)))
  }
})

test("macOS 两页结果导航分别核同名入参和结果，任一页改绑时不能交付另一页的旧位置", () => {
  const facts = clientFacts(), { client, revision } = facts
  const { application, entry, sdk, theme, pages: [page], routes: [initialRoute] } = client
  const at = file => (start, end = start + 1) => ({ file, start, end })
  const home = at(page.span.file), dest = at("../lib/web/end.tsx")
  const { consumerId, span: first } = sdk.references[1], second = dest(15, 27)
  const targetImportSpan = home(31, 38)
  client.imports.push({ consumerId, providerId: consumerId, specifier: "./end",
    target: second.file, span: targetImportSpan, reexport: false })
  sdk.references.push({ consumerId, span: second, reexport: false })
  sdk.jsxFiles.push(second.file)
  const param = { name: "x", span: dest(90, 101) }
  const result = { name: "x", span: dest(115, 126), nameSpan: dest(115) }
  const end = { declaration: dest(60), span: dest(64, 324), setupSpan: dest(150, 320), hooks: [],
    route: { span: dest(71, 145), pathSpan: dest(78, 84), params: [param], result: [result] } }
  page.span.end = 390
  page.setupSpan.end = 388
  client.pages.push(end)
  function element(name, span, children, attributes = []) {
    const importSpan = span.file === first.file ? first : second
    const tagSpan = at(span.file)(span.start + 1, span.start + 1 + name.length)
    client.components.push({ name, span, tagSpan, children, attributes, origin: { kind: "sdk", importSpan } })
    return { span, tagSpan, importSpan }
  }
  function button(span, handlerSpan, child) {
    const start = span.start + 8, clickSpan = at(span.file)(start, handlerSpan.end + 1)
    const click = { kind: "property", name: "onClick", value: "dynamic", span: clickSpan,
      nameSpan: { ...clickSpan, end: start + 7 }, valueSpan: handlerSpan }
    return { ...element("Button", span, [child], [click]), clickSpan, handlerSpan }
  }
  const field = (span, valueSpan) => ({ name: "x", span, valueSpan })
  const input = field(home(181, 187), home(184, 187)), output = field(dest(194, 200), dest(197, 200))
  const nav = { span: home(169, 191), routeSpan: home(171, 178), awaitSpan: home(163, 191),
    source: page.declaration, target: end.declaration, params: [input] }
  const call = { span: dest(185, 203), source: end.declaration, fields: [output] }
  client.navigations = [nav]
  client.finishes = [call]
  const open = { ...button(home(270, 308), home(287, 291), { kind: "text", span: home(293) }),
    value: "选", valueSpan: home(293), navigation: { span: nav.span, routeSpan: nav.routeSpan, importSpan: first,
      targetImportSpan, parameter: { ...input, value: "甲" } } }
  const update = { span: home(224, 236), setterSpan: home(224), argumentSpan: home(226, 235),
    receiverSpan: home(226), memberSpan: home(228, 233) }
  const action = { actionSpan: home(133, 245), actionNameSpan: home(146, 150), bindingSpan: home(159),
    awaitSpan: nav.awaitSpan, guardSpan: home(197, 222), guardReceiverSpan: home(197), outcomeSpan: home(199, 206),
    confirmedSpan: home(211, 222), fieldSpan: home(234), update, button: open }
  const text = { ...element("Text", home(308, 324), [{ kind: "expression", span: home(314, 317) }]),
    expressionSpan: home(315) }
  const state = { span: home(120, 132), importSpan: first, bindingSpan: home(105), setterSpan: home(108),
    initial: "", initialSpan: home(129, 131), routeAction: action, text }
  client.states = [{ span: state.span, initialSpan: state.initialSpan, owner: page.declaration,
    bindings: [state.bindingSpan, state.setterSpan] }]
  const parameter = { ...param, bindingSpan: dest(157), destructureSpan: dest(152, 159) }
  const finish = { ...button(dest(244, 285), dest(261, 265), { kind: "expression", span: dest(267, 270) }),
    actionNameSpan: dest(176, 180), actionSpan: dest(166, 205), label: { fieldSpan: dest(268), expressionSpan: dest(268) },
    call: { span: call.span, importSpan: second, argument: { ...output, value: "甲" } } }
  const child = ({ span }) => ({ kind: "element", span })
  const body = { ...element("Page", home(264, 331), [child(open), child(text)]), texts: [], state }
  const target = { ...element("Page", dest(238, 302), [child(finish)]), texts: [], finish }
  client.components.sort((a, b) => a.span.start - b.span.start)
  for (const [id, span, ...uses] of [
    ["state", state.bindingSpan, text.expressionSpan], ["setter", state.setterSpan, update.setterSpan],
    ["open", action.actionNameSpan, open.handlerSpan], ["end", end.declaration, home(171)],
    ["answer", action.bindingSpan, action.guardReceiverSpan, update.receiverSpan],
    ["result", result.nameSpan, action.fieldSpan], ["parameter", parameter.bindingSpan, finish.label.fieldSpan],
    ["finish", finish.actionNameSpan, finish.handlerSpan],
  ]) {
    facts.declarations.push({ id, name: id === "result" || id === "parameter" ? "x" : id, span })
    for (const use of uses) facts.references.push({ target: id, span: use })
  }
  const coverage = facts.coverage[1]
  coverage.referenceCount = 7
  facts.coverage.push({ ...coverage, file: second.file, referenceCount: 2 })
  const graph = new SourceGraph(facts)
  const sources = facts.coverage.map(({ file }) => ({ file, length: 400, sha256: "a".repeat(64) }))
  const ir = { kind: "webDocument", buildId: "", origin: { application, entry, sdk, theme, sources, initialRoute },
    document: { address: "/", page: { ...page, pathSpan: page.route.pathSpan }, body },
    destination: { address: "/end", page: { ...end, pathSpan: end.route.pathSpan, parameter, result }, body: target } }
  const { basis, files: { plan } } = editorProject(ir, "macOS", revision, [])
  const rows = [
    ["page", page.declaration], ["content", body.tagSpan], ["state", state.span], ["initial", state.initialSpan],
    ["button", open.tagSpan], ["text", open.valueSpan], ["event", open.handlerSpan], ["await", nav.awaitSpan],
    ["navigation", nav.span], ["argument", input.span], ["value", input.valueSpan], ["confirmed", action.guardSpan],
    ["resultRead", action.fieldSpan], ["update", update.setterSpan], ["read", text.expressionSpan],
    ["page", end.declaration], ["content", target.tagSpan], ["parameter", param.span], ["resultField", result.nameSpan],
    ["button", finish.tagSpan], ["read", finish.label.expressionSpan], ["event", finish.handlerSpan],
    ["finishRoute", call.span], ["argument", output.span], ["value", output.valueSpan],
  ].map(([kind, span]) => ({ kind, span }))
  const required = { content: true, text: true, button: true, disabled: false, loading: false,
    navigate: true, parameter: true, state: true, routeResult: true }
  function locate(page, reference, sites = rows, caps = required, target = "macOS", source = graph) {
    const encode = data => Buffer.from(JSON.stringify(data))
    const hash = data => createHash("sha256").update(data).digest("hex")
    const pages = [sites.slice(0, 15), sites.slice(15)]
    let next = 1
    const manifest = encode({ version: 1, entry: 1, target, buildId: basis.buildId, sdkAbi: sdk.abi,
      theme: theme.digest, required: caps, pages: pages.map((p, i) => ({ route: i ? "/end" : "/",
        bytes: 100, sha256: "a".repeat(64), references: p.map(() => next++) })) })
    const manifestSha256 = hash(manifest), sourceMap = encode({ manifestSha256, pages })
    return locateNativeFailure(source, { ...basis, target, manifestSha256, sourceMapSha256: hash(sourceMap) },
      { plan, manifest, sourceMap }, { page, reference, reason: "Capability" })
  }
  for (const [i, row] of rows.entries()) {
    const result = locate(i < 15 ? 0 : 1, i + 1)
    assert.deepEqual(result.span, row.span)
    assert.equal(result.kind, row.kind)
    assert.equal(result.direct, row.kind !== "confirmed")
  }
  assert.throws(() => locate(1, 9))
  assert.throws(() => locate(0, 9, rows.with(10, rows[24]).with(24, rows[10])))
  assert.throws(() => locate(0, 8, rows.with(18, { ...rows[18], span: result.span })))
  assert.throws(() => locate(0, 8, rows, { ...required, routeResult: undefined }))
  assert.throws(() => locate(1, 25, rows, required, "windows"))
  const refs = facts.references.filter(r => r.span.file === first.file)
  const correct = (version, references) => graph.update(revision, { revision, declarations: [], references,
    coverage: [{ ...coverage, version, replaces: version - 1, referenceCount: references.length }] })
  assert.ok(correct(2, refs.map(r => r.target === "result" ? { ...r, target: "parameter" } : r)))
  assert.throws(() => locate(1, 25))
  assert.ok(correct(3, refs.filter(r => r.span !== action.guardReceiverSpan)))
  assert.throws(() => locate(0, 9))
  assert.ok(correct(4, refs))
  assert.deepEqual(locate(1, 25).span, output.valueSpan)
  const mismatch = structuredClone(facts)
  mismatch.declarations.find(d => d.id === "result").name = "y"
  const stale = new SourceGraph(mismatch)
  assert.throws(() => locate(1, 19, rows, required, "macOS", stale))

  // 显式 { x: x } 的原键与按钮中的 x 分指入参和局部声明，结果也叫 x。
  const explicit = structuredClone(facts)
  const key = { span: dest(153), target: "key" }, rawName = "\\u0078"
  const detail = explicit.client.pages[1]
  detail.parameterBindings = [{ keySpan: key.span, bindingSpan: parameter.bindingSpan }]
  detail.route.params[0].rawName = rawName
  explicit.declarations.push({ id: key.target, name: rawName, span: dest(90, 96) })
  explicit.references.push(key)
  const part = explicit.coverage[2]
  part.referenceCount++
  const linked = new SourceGraph(explicit)
  const title = () => locate(1, 21, rows, required, "macOS", linked)
  assert.deepEqual(title().span, finish.label.fieldSpan)
  const wrong = { ...key, target: "result" }
  const rest = explicit.references.filter(r => r.span.file === second.file && r !== key)
  for (const [i, replacements] of [[], [wrong], [key, wrong], [key]].entries()) {
    const references = rest.concat(replacements)
    assert.ok(linked.update(revision, { revision, declarations: [], references,
      coverage: [{ ...part, version: i + 2, replaces: i + 1, referenceCount: references.length }] }))
    if (i < 3) assert.throws(title)
    else assert.deepEqual(title().span, finish.label.fieldSpan)
  }
})

for (const mode of ["直接", "解构", "转义声明"]) test(`具名导航复核处理函数、目标路径和${mode}参数`, () => {
  const destructured = mode === "解构"
  const escaped = mode === "转义声明"
  const facts = navigationFacts("app")
  const { revision, client } = facts
  const [, dest] = client.pages, [nav] = client.navigations
  const at = (start, end) => ({ file: nav.span.file, start, end })
  const actionNameSpan = at(140, 144), handlerSpan = at(263, 267), clickSpan = at(254, 268)
  const tagSpan = at(246, 252), valueSpan = at(269, 271), expressionSpan = at(390, 395)
  const bindingSpan = at(373, 378)
  const parameter = { ...dest.route.params[0], bindingSpan, ...(destructured && { destructureSpan: at(372, 379) }) }
  if (escaped) dest.route.params[0].rawName = "k\\u0065y"
  const token = dest.route.params[0].rawName ?? "key"
  const reference = destructured ? { expressionSpan, fieldSpan: expressionSpan }
    : { expressionSpan, receiverSpan: at(390, 391), fieldSpan: at(392, 395) }
  const reads = destructured ? [{ target: "binding", span: expressionSpan }]
    : [{ target: "binding", span: reference.receiverSpan }, { target: "property", span: reference.fieldSpan }]
  facts.declarations.push({ id: "action", name: "open", span: actionNameSpan },
    { id: "other", name: "open", span: at(211, 215) },
    { id: "binding", name: "local", span: bindingSpan }, { id: "property", name: token, span: at(345, 345 + token.length) },
    { id: "shadow", name: "key", span: at(380, 383) })
  const handler = { span: handlerSpan, target: "action" }
  const refs = facts.references.slice(1)
  facts.references.push(...reads, handler)
  const coverage = facts.coverage[1]
  coverage.referenceCount = refs.length + reads.length + 1
  client.components.push({ name: "Button", origin: { kind: "sdk", importSpan: client.sdk.references[1].span },
    span: at(245, 284), tagSpan, children: [{ kind: "text", span: valueSpan }],
    attributes: [{ kind: "property", name: "onClick", value: "dynamic", nameSpan: at(254, 261),
      span: clickSpan, valueSpan: handlerSpan }] })
  const graph = new SourceGraph(facts)
  const arg = { ...nav.params[0], value: escaped ? '中🌱<&>\u2028\u2029\r"\\' : "" }
  const literal = escaped ? String.raw`"中🌱\u003c\u0026\u003e\u2028\u2029\r\"\\"` : '""'
  const button = { tagSpan, handlerSpan, clickSpan, valueSpan, named: { actionSpan: at(132, 177), actionNameSpan },
    navigation: { span: nav.span, parameter: arg } }
  // 同一文件里还有完整的另一方法、参数名和参数值，错位时字节边界及文件摘要仍然有效。
  const fragments = [
    ["text", valueSpan, "x"], ["event", handlerSpan, "x"],
    ["navigation", nav.span, "wx.navigateTo", "wx.redirectTo"],
    ["argument", arg.span, '"key"', '"other"'],
    ["value", arg.valueSpan, literal, '"other"'],
    ["parameter", dest.route.params[0].span, "x"], ["read", expressionSpan, "x"],
  ]
  let source = ""
  const sites = fragments.map(([kind, span, fragment, other = ""]) => {
    source += other
    const start = Buffer.byteLength(source)
    source += fragment
    return { kind, span, start, end: Buffer.byteLength(source) }
  })
  const path = "page.js", bytes = Buffer.from(source)
  const generated = new Map([[path, bytes]])
  const hash = data => createHash("sha256").update(data).digest("hex")
  const encode = data => Buffer.from(JSON.stringify(data))
  const sources = facts.coverage.map(({ file }) => ({ file, length: 420, sha256: hash(file) }))
  const { application, entry, sdk, theme } = client
  function locate(pathSpan = dest.route.pathSpan, marks = sites) {
    const ir = { kind: "appNavigation", buildId: "", origin: { application, entry, sdk, theme, sources },
      root: { content: { texts: [], button } },
      pushTarget: { page: { declaration: dest.declaration, pathSpan, parameter },
        content: { reference } } }
    const buildId = hash(encode(ir)), plan = encode({ ...ir, buildId }), target = "wechat"
    const files = [{ path, sha256: hash(bytes), sites: marks }]
    const sourceMap = encode({ target, buildId, files })
    return locateGenerated(graph, { target, revision, buildId, sources, sourceMapSha256: hash(sourceMap) },
      { plan, sourceMap, generated }, { span: handlerSpan })
  }
  const initial = locate()
  assert.deepEqual(initial, [{ path, ...sites[1] }])
  for (const [i, [, , , other]] of fragments.entries()) {
    if (!other) continue
    const end = sites[i].start
    const wrong = { ...sites[i], start: end - Buffer.byteLength(other), end }
    assert.throws(() => locate(undefined, sites.with(i, wrong)), /生成位置/, wrong.kind)
  }
  assert.throws(() => locate(at(331, 337)))
  function replace(version, ...uses) {
    const references = refs.concat(uses)
    return graph.update(revision, { revision, declarations: [], references,
      coverage: [{ ...coverage, referenceCount: references.length, version, replaces: version - 1 }] })
  }
  const other = { ...handler, target: "other" }
  for (const [i, uses] of [[], [other], [handler, other]].entries()) {
    assert.ok(replace(i + 2, ...reads, ...uses))
    assert.throws(() => locate())
    const roots = [actionNameSpan, handlerSpan, nav.span].map(span => ({ span }))
    const [decl, control, call] = graph.query({ revision, roots }).results
    assert.equal(decl.bindings[0].declaration.id, "action")
    assert(control.bindings.some(b => b.kind === "clientComponent"))
    assert(call.bindings.some(b => b.kind === "clientNavigation"))
  }
  let version = 5
  for (const read of reads) {
    const wrong = { ...read, target: "shadow" }
    const rest = reads.filter(r => r !== read)
    for (const update of [rest, [...rest, wrong], [...reads, wrong]]) {
      assert.ok(replace(version++, handler, ...update))
      assert.throws(() => locate())
      const [decl, call] = graph.query({ revision, roots: [{ span: bindingSpan }, { span: nav.span }] }).results
      assert(decl.bindings.some(b => b.kind === "declaration" && b.declaration.id === "binding"))
      assert(call.bindings.some(b => b.kind === "clientNavigation"))
    }
  }
  assert.ok(replace(version, handler, ...reads))
  assert.equal(replace(3, other), false)
  assert.deepEqual(locate(), initial)
})

test("微信导航的禁用初值、保护和模板只认生效项，原展开仍须有效", () => {
  const facts = navigationFacts("app")
  const { client, revision } = facts
  const { application, entry, sdk, theme, pages: [, dest], navigations: [nav] } = client
  const at = (start, end) => ({ file: nav.span.file, start, end })
  const optionsSpan = at(103, 106), actionNameSpan = at(140, 144), bindingSpan = at(373, 378)
  const spread = at(221, 224), nameSpan = at(226, 234), prior = at(125, 130), current = at(236, 241)
  const handlerSpan = at(252, 256), clickSpan = at(243, 257), valueSpan = at(258, 262)
  const expressionSpan = at(390, 395)
  facts.declarations.push({ id: "opts", name: "opts", span: optionsSpan },
    { id: "open", name: "open", span: actionNameSpan }, { id: "input", name: "key", span: bindingSpan })
  facts.references.push({ target: "input", span: expressionSpan }, { target: "open", span: handlerSpan },
    { target: "opts", span: spread })
  facts.coverage[1].referenceCount += 3
  const span = at(208, 275), tagSpan = at(209, 215), importSpan = sdk.references[1].span
  const attributes = [
    { kind: "spread", span: at(216, 225), valueSpan: spread, dynamic: false, properties: [
      { kind: "property", name: "disabled", value: false, span: at(115, 130),
        nameSpan: at(115, 123), valueSpan: prior, overriddenBy: nameSpan },
    ] },
    { kind: "property", name: "disabled", value: false, span: at(226, 242), nameSpan, valueSpan: current },
    { kind: "property", name: "onClick", value: "dynamic", span: clickSpan, nameSpan: at(243, 250), valueSpan: handlerSpan },
  ]
  client.components.push({ name: "Button", origin: { kind: "sdk", importSpan }, span, tagSpan, attributes,
    children: [{ kind: "text", span: valueSpan }] })
  const graph = new SourceGraph(facts)
  const button = { span, tagSpan, importSpan, handlerSpan, clickSpan, valueSpan,
    named: { actionSpan: at(132, 177), actionNameSpan, optionsSpan, attributes },
    navigation: { span: nav.span, parameter: { ...nav.params[0], value: "" } } }
  const parameter = { ...dest.route.params[0], bindingSpan, destructureSpan: at(372, 379) }
  const hash = bytes => createHash("sha256").update(bytes).digest("hex")
  const encode = obj => Buffer.from(JSON.stringify(obj))
  const sources = facts.coverage.map(({ file }) => ({ file, length: 420, sha256: hash(file) }))
  const ir = { kind: "appNavigation", buildId: "", origin: { application, entry, sdk, theme, sources },
    root: { content: { texts: [], button } },
    pushTarget: { route: "/next", page: { declaration: dest.declaration, pathSpan: dest.route.pathSpan, parameter },
      content: { reference: { expressionSpan, fieldSpan: expressionSpan } } } }
  const buildId = hash(encode(ir)), plan = encode({ ...ir, buildId }), target = "wechat"
  const generated = new Map()
  function file(path, rows) {
    const bytes = Buffer.from(rows.map(([, , value]) => value ?? "x").join(""))
    generated.set(path, bytes)
    let end = 0
    const sites = rows.map(([kind, span, value]) => {
      const start = end
      end += value?.length ?? 1
      return { kind, span, start, end }
    })
    return { path, sha256: hash(bytes), sites }
  }
  const guard = ["disabled", current], label = ["text", valueSpan], event = ["event", handlerSpan]
  const param = ["parameter", parameter.span], read = ["read", expressionSpan]
  const files = [
    file("pages/home/index.js", [[...guard, "false"], label, event, guard, ["navigation", nav.span, "wx.navigateTo"],
      ["argument", nav.params[0].span, '"key"'], ["value", nav.params[0].valueSpan, '""']]),
    file("pages/home/index.wxml", [guard, event, label]),
    file("next/index.js", [param, param, read]), file("next/index.wxml", [read]),
  ]
  function locate(span) {
    const sourceMap = encode({ target, buildId, files })
    return locateGenerated(graph, { target, revision, buildId, sources, sourceMapSha256: hash(sourceMap) },
      { plan, sourceMap, generated }, { span })
  }
  assert.equal(locate(current).length, 3)
  assert.deepEqual(locate(prior), [])
  for (const site of files[0].sites.slice(-3)) {
    site.start++
    assert.throws(() => locate(current), /生成位置/, site.kind)
    site.start--
  }
  files[0].sites[3].span = prior
  assert.throws(() => locate(current))
  files[0].sites[3].span = current
  const coverage = facts.coverage[1]
  assert(graph.update(revision, { revision, declarations: [], references: facts.references.slice(1, -1),
    coverage: [{ ...coverage, version: 2, replaces: 1, referenceCount: coverage.referenceCount - 1 }] }))
  assert.throws(() => locate(current))
})

function dialogFixture() {
  const facts = clientFacts(), { client, revision } = facts
  const { application, entry, sdk, theme, pages: [page] } = client, importSpan = sdk.references[1].span
  const at = (start, end = start + 1) => ({ file: page.span.file, start, end })
  page.span.end = 499
  page.setupSpan.end = 495
  function node(name, start, end, attributes, children) {
    const span = at(start, end), tagSpan = at(start + 1, start + 1 + name.length)
    client.components.push({ name, span, tagSpan, origin: { kind: "sdk", importSpan }, attributes, children })
    return { span, tagSpan, importSpan }
  }
  const attr = (name, span, valueSpan) => ({ kind: "property", name, span, valueSpan, value: "dynamic",
    nameSpan: at(span.start, span.start + name.length) })
  const state = (start, initial) => ({ initial, importSpan, bindingSpan: at(start), setterSpan: at(start + 3),
    span: at(start + 8, start + 19 + JSON.stringify(initial).length),
    initialSpan: at(start + 17, start + 17 + JSON.stringify(initial).length) })
  const write = (start, value) => ({ value, setterSpan: at(start),
    valueSpan: at(start + 2, start + 2 + JSON.stringify(value).length), span: at(start, start + 3 + JSON.stringify(value).length) })
  const open = state(145, false), result = state(112, "x")
  const cancel = { declarationSpan: at(175, 201), nameSpan: at(184), close: write(190, false),
    span: at(371, 383), handlerSpan: at(381) }
  const confirm = { declarationSpan: at(205, 240), nameSpan: at(214), update: write(220, "x"), close: write(228, false),
    span: at(385, 398), handlerSpan: at(396) }
  const clickSpan = at(280, 302), handlerSpan = at(289, 301), openSpan = at(350, 358), readSpan = at(356)
  const button = { ...node("Button", 270, 315, [attr("onClick", clickSpan, handlerSpan)],
    [{ kind: "text", span: at(303) }]), valueSpan: at(303), value: "x", clickSpan, handlerSpan, update: write(294, true) }
  const text = { ...node("Text", 316, 335, [], [{ kind: "expression", span: at(322, 325) }]), expressionSpan: at(323) }
  const message = { ...node("Text", 402, 421, [], [{ kind: "text", span: at(408) }]), valueSpan: at(408), value: "x" }
  const titleSpan = at(365, 368)
  const panel = { ...node("Dialog", 340, 440, [attr("open", openSpan, readSpan), attr("title", at(359, 368), titleSpan),
    attr("onCancel", cancel.span, cancel.handlerSpan), attr("onConfirm", confirm.span, confirm.handlerSpan)],
    [{ kind: "element", span: message.span }]), title: "x", titleSpan, text: message, openSpan, readSpan, confirm, cancel }
  const root = node("Page", 260, 460, [], [button, text, panel].map(({ span }) => ({ kind: "element", span })))
  client.components.sort((a, b) => a.span.start - b.span.start)
  client.states = [result, open].map(s => ({ owner: page.declaration, span: s.span, initialSpan: s.initialSpan,
    bindings: [s.bindingSpan, s.setterSpan] }))
  const refs = []
  for (const [id, span, ...uses] of [["o", open.bindingSpan, readSpan], ["r", result.bindingSpan, text.expressionSpan],
    ["s", open.setterSpan, button.update.setterSpan, confirm.close.setterSpan, cancel.close.setterSpan],
    ["u", result.setterSpan, confirm.update.setterSpan], ["a", confirm.nameSpan, confirm.handlerSpan],
    ["b", cancel.nameSpan, cancel.handlerSpan]]) {
    facts.declarations.push({ id, name: id, span })
    for (const use of uses) refs.push({ target: id, span: use })
  }
  facts.references.push(...refs)
  const coverage = facts.coverage[1]
  coverage.referenceCount = refs.length
  const graph = new SourceGraph(facts)
  const sources = facts.coverage.map(({ file }) => ({ file, length: 500, sha256: "a".repeat(64) }))
  const body = { ...root, texts: [], dialog: { open, result, button, text, panel } }
  const ir = { kind: "webDocument", buildId: "", origin: { application, entry, sdk, theme, sources },
    document: { address: "/", page: { ...page, renderSpan: at(250, 480) }, body } }
  let version = 1
  function replace(references) {
    assert.ok(graph.update(revision, { revision, references, declarations: [],
      coverage: [{ ...coverage, referenceCount: references.length, replaces: version, version: ++version }] }))
  }
  return { graph, ir, revision, refs, replace }
}

test("浏览器弹窗依次核两组状态、同文与具名决定，同一 setter 的关闭写入不得互换", () => {
  const { graph, ir, revision, refs, replace } = dialogFixture()
  const { open, result, button, text, panel } = ir.document.body.dialog
  const { confirm, cancel } = panel
  let code = ""
  const marks = []
  function mark(kind, span, token = "i") {
    marks.push({ kind, span, start: code.length, end: code.length + token.length })
    code += token + " "
  }
  for (const state of [open, result]) {
    mark("state", state.span)
    mark("initial", state.initialSpan, JSON.stringify(state.initial))
  }
  for (const [span, ...calls] of [[button.handlerSpan, button.update], [confirm.nameSpan, confirm.update, confirm.close],
    [cancel.nameSpan, cancel.close]]) {
    mark("event", span)
    for (const w of calls) {
      mark("update", w.setterSpan)
      mark("value", w.valueSpan, JSON.stringify(w.value))
    }
  }
  mark("read", panel.readSpan)
  mark("event", confirm.handlerSpan)
  mark("event", cancel.handlerSpan)
  mark("button", button.tagSpan)
  mark("event", button.handlerSpan)
  mark("text", button.valueSpan, '"x"')
  mark("read", text.expressionSpan)
  mark("dialog", panel.tagSpan)
  mark("title", panel.titleSpan, '"x"')
  mark("text", panel.text.valueSpan, '"x"')
  const path = "app/Editor.jsx"
  const build = (entries = marks) => editorProject(ir, "browser", revision, [[path, code, entries],
    ["app/page.jsx"], ["app/base.css"], ["app/layout.jsx"], ["app/ui/dialog.mjs"], ["app/web/dialog.mjs"],
    ["package.json"], ["next.config.mjs"], ["pnpm-lock.yaml"], ["pnpm-workspace.yaml"]])
  const locate = ({ basis, files } = build()) => locateGenerated(graph, basis, files, { span: button.handlerSpan })
  assert.deepEqual(locate().map(x => x.start), [marks[4].start, marks[19].start])
  for (const [a, b] of [[4, 7], [10, 13], [11, 14], [16, 17], [20, 24]]) {
    assert.throws(() => locate(build(marks.with(a, { ...marks[a], span: marks[b].span })
      .with(b, { ...marks[b], span: marks[a].span }))))
  }
  const missing = refs.filter(r => r.target !== "a")
  const data = build(), files = data.files.generated
  class ChangingFiles extends Map {
    get(name) {
      const bytes = super.get(name)
      if (name === path) {
        replace(missing)
        replace(refs)
      }
      return bytes
    }
  }
  data.files.generated = new ChangingFiles(files)
  assert.throws(() => locate(data))
  replace(missing)
  assert.throws(() => locate())
  replace(refs)
  assert.equal(locate().length, 2)
})

test("macOS 弹窗按原生引用区分两次关闭写入，缺能力、换端或交付前更正均不交旧位置", () => {
  const { graph, ir, revision, refs, replace } = dialogFixture()
  const { page, body } = ir.document
  const { open, result, button, text, panel } = body.dialog, { confirm, cancel } = panel
  const rows = [
    ["page", page.declaration], ["content", body.tagSpan], ["state", open.span], ["initial", open.initialSpan],
    ["state", result.span], ["initial", result.initialSpan], ["button", button.tagSpan], ["text", button.valueSpan],
    ["event", button.handlerSpan], ["update", button.update.setterSpan], ["value", button.update.valueSpan],
    ["read", text.expressionSpan], ["dialog", panel.tagSpan], ["read", panel.readSpan], ["title", panel.titleSpan],
    ["text", panel.text.valueSpan], ["confirm", confirm.handlerSpan], ["update", confirm.update.setterSpan],
    ["value", confirm.update.valueSpan], ["update", confirm.close.setterSpan], ["value", confirm.close.valueSpan],
    ["cancel", cancel.handlerSpan], ["update", cancel.close.setterSpan], ["value", cancel.close.valueSpan],
  ].map(([kind, span]) => ({ kind, span }))
  const required = { content: true, text: true, button: true, disabled: false, loading: false, navigate: false,
    parameter: false, state: true, dialog: true }
  const project = editorProject(ir, "macOS", revision, [])
  const locate = nativeEditor(graph, project, rows, required)
  for (const [i, row] of rows.entries()) {
    const hit = locate(i + 1, rows, required, "macOS")
    assert.deepEqual({ kind: hit.kind, span: hit.span }, row)
  }
  assert.throws(() => locate(13, rows, { ...required, dialog: false }, "macOS"))
  assert.throws(() => locate(13, rows, required, "windows"))
  assert.throws(() => locate(20, rows.with(19, rows[22]).with(22, rows[19]), required, "macOS"))
  assert.throws(() => locate(8, rows.with(7, rows[15]).with(15, rows[7]), required, "macOS"))
  const missing = refs.filter(r => r.target !== "b")
  const failure = { page: 0, reference: 22, get reason() {
    replace(missing)
    replace(refs)
    return "Reference"
  } }
  assert.throws(() => locate(22, rows, required, "macOS", failure))
  replace(missing)
  assert.throws(() => locate(22, rows, required, "macOS"))
  replace(refs)
  assert.deepEqual(locate(22, rows, required, "macOS").span, cancel.handlerSpan)
})
