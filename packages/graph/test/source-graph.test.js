import assert from "node:assert/strict"
import { test } from "node:test"
import { SourceGraph } from "@nowui/graph"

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
  assert.equal(query(32).reason, "stale-offset")
  assert.equal(query(first.nextOffset + "x").reason, "stale-offset")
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

function clientFacts() {
  const revision = "first"
  const entry = { file: "src/main.tsx", start: 100, end: 160 }
  const app = { id: "00000000-0000-4000-8000-000000000001", name: "app", version: "1", manifest: "package.json" }
  const lib = { id: "00000000-0000-4000-8000-000000000002", name: "lib", version: "1", manifest: "../lib/package.json" }
  const declaration = { file: "../lib/web/start.tsx", start: 60, end: 65 }
  const span = { ...entry, start: 120, end: 131 }
  const files = [entry.file, declaration.file]
  return {
    revision, declarations: [{ id: "page", name: "Start", span: declaration }],
    references: [{ target: "page", span: { ...span, end: 125 } }],
    coverage: files.map((file, i) => ({ revision, producer: "compiler", file, version: 1,
      status: "checked", referenceCount: 1 - i })),
    client: { revision, target: "web", entry, application: app, packages: [app, lib],
      routes: [{ name: "initialRoute", span, declaration }],
      imports: [{ consumerId: app.id, providerId: lib.id, specifier: "lib/web/start", target: declaration.file,
        span: { ...entry, start: 50, end: 65 }, reexport: false }],
      sdk: { name: "@nowui/web", version: "1", abi: "a".repeat(64), declaration: "dist/index.d.ts",
        references: [app, lib].map((p, i) => ({ consumerId: p.id, reexport: false,
          span: { file: files[i], start: 15, end: 27 } })),
        jsxImportSource: "@nowui/web", jsxRuntime: "@nowui/web/jsx-runtime",
        jsxDeclaration: "dist/jsx-runtime.d.ts", jsxFiles: files },
    },
  }
}

test("入口、路由声明和导入按实际端与声明摘要绑定，换稿不复用旧位置", () => {
  const facts = clientFacts()
  const { client, revision } = facts
  const graph = new SourceGraph(facts)
  const query = span => graph.query({ revision, roots: [{ span }] }).results[0]
  const [route] = client.routes
  const entry = query(client.entry)
  assert.equal(entry.bindings[0].kind, "clientEntry")
  assert.deepEqual(query(route.declaration).bindings.map(b => b.kind), ["declaration", "clientRoute"])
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
