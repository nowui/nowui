import assert from "node:assert/strict"
import { test } from "node:test"
import { SourceGraph } from "@nowui/graph"

const revision = "draft"
const id = "field"
const declaration = { id, name: "field", span: { file: "model.ts", start: 4, end: 9 } }
const hits = Array.from({ length: 65 }, (_, i) => ({
  target: id, span: { file: "read.ts", start: i * 7, end: i * 7 + 5 },
}))
const report = { file: "other.ts", producer: "ts", revision, version: 1, status: "checked", referenceCount: 0 }
const facts = { revision, declarations: [declaration], references: hits, coverage: [report] }
const roots = [{ id, file: "other.ts" }, { id, file: "read.ts" }]

function start(graph, options = {}, reader = {}) {
  const controller = new AbortController()
  const query = { revision, roots, maxPages: 8, maxBytes: 65536, deadline: 10, signal: controller.signal, ...options }
  const session = { reader, call: {}, graph, query }
  const host = { controller, session, current: () => session, now: () => 1 }
  const bind = () => graph.bindQuery(() => host.current(), () => host.now())
  const call = bind()
  assert(call)
  const read = key => call.deliver(call.prepare(key))
  return Object.assign(host, { call, bind, read })
}

test("同图读者与调用各自续读，交付前取消一方不影响另一方", () => {
  const graph = new SourceGraph(facts)
  const a = start(graph), b = start(graph), c = start(graph, {}, a.session.reader)
  const first = a.read()
  assert.deepEqual(a.read(), first)
  assert.deepEqual(first.unfinished, [1])
  assert.equal(first.results[0].verifiedZero, true)
  assert.equal("nextOffset" in first.results[1], false)
  const queued = a.call.prepare(first.next)
  for (const other of [b, c]) {
    const head = other.read()
    assert.equal(other.call.prepare(first.next), undefined)
    const handle = other.call.prepare(head.next)
    assert.equal(other.call.deliver(queued), undefined)
    const middle = other.call.deliver(handle)
    assert.deepEqual(other.read(head.next), middle)
    const end = other.read(middle.next)
    assert.equal(end.results[0].index, 1)
    assert.deepEqual(end.unfinished, [])
    assert.deepEqual([head.results[1], middle.results[0], end.results[0]].flatMap(r => r.references), hits.map(h => h.span))
    assert.equal(other.call.prepare(head.next), undefined)
  }
  a.controller.abort()
  assert.equal(a.call.deliver(queued), undefined)
  assert.equal(a.bind(), undefined)
})

test("同版更正撤销旧零和排队答复，无关页继续；换版再换回不复活原调用", () => {
  const graph = new SourceGraph(facts)
  const retry = start(graph), queued = start(graph), notStarted = start(graph)
  const independent = start(graph, { roots: [roots[1]] })
  assert.equal(retry.read().results[0].verifiedZero, true)
  const stale = queued.call.prepare(), next = independent.read().next
  const pending = independent.call.prepare(next)
  const span = { file: report.file, start: 20, end: 25 }
  const change = { revision, declarations: [], references: [{ span, target: id }],
    coverage: [{ ...report, replaces: 1, version: 2, referenceCount: 1 }] }
  assert.equal(graph.update(revision, change), true)
  assert.equal(graph.update(revision, change), false)
  assert.equal(notStarted.call.prepare(), undefined)
  assert.equal(retry.call.prepare(), undefined)
  assert.equal(queued.call.deliver(stale), undefined)
  const result = independent.call.deliver(pending)
  assert.deepEqual(result.results[0].references, hits.slice(32, 64).map(h => h.span))
  assert.deepEqual(start(graph).read().results[0].references, [span])
  assert(graph.update(revision, { ...facts, revision: "new", coverage: [] }))
  assert(graph.update("new", facts))
  assert.equal(independent.call.prepare(result.next), undefined)
})

test("页和字节计入本次领取，末页并发只占一次，缺证重试不接新答案", async () => {
  const graph = new SourceGraph(facts)
  const pair = start(graph, { maxPages: 2 })
  const first = pair.read()
  const [one, two] = await Promise.all([1, 2].map(async () => pair.call.prepare(first.next)))
  assert.equal(one, two)
  const last = pair.call.deliver(one)
  assert.deepEqual(last.unfinished, [1])
  assert.equal(last.next, undefined)
  assert.equal(pair.call.deliver(two), undefined)
  assert.equal(pair.call.prepare(first.next), undefined)
  const limited = start(graph, { maxBytes: Buffer.byteLength(JSON.stringify(first)) })
  const cut = limited.read()
  assert.deepEqual(cut.unfinished, [1])
  assert.equal(cut.next, undefined)
  assert.equal(limited.read(), undefined)
  const gap = start(graph, { roots: [{ id: "other" }, ...roots] })
  const page = gap.read()
  assert.equal(page.results[0].reason, "declaration-not-found")
  assert.deepEqual(page.unfinished, [2])
  assert.equal(gap.read(), undefined)
  const retry = start(graph, { maxPages: 2 })
  assert(retry.read().next)
  assert.equal(retry.read(), undefined)
})

test("余量放不下各未读起点的必要信息时不发续页，恰够时可重试再读完", () => {
  let reads = 0
  class Count extends SourceGraph {
    query(query) { reads++; return super.query(query) }
  }
  const span = hits[0].span
  const declarations = Array.from({ length: 32 }, (_, i) => ({ id: String(i), name: "键", span }))
  const graph = new Count({ ...facts, declarations: [declaration, ...declarations], references: hits.slice(0, 33) })
  const options = { roots: [roots[0], { span }, roots[1]], maxPages: 3 }
  const size = page => Buffer.byteLength(JSON.stringify(page))
  const full = start(graph, options)
  const first = full.read()
  const last = full.read(first.next)
  assert.deepEqual(first.unfinished, [1, 2])
  assert.deepEqual(last.results.map(r => r.index), [1, 2])
  const [bindings, references] = last.results
  const minimum = size({ ...last, results: [{ ...bindings, bindings: [] }, { ...references, references: [] }] })
  for (const left of [1, 16, minimum - 1]) {
    const limited = start(graph, { ...options, maxBytes: size(first) + left })
    reads = 0
    const page = limited.read()
    assert.deepEqual(page.results, first.results)
    assert.deepEqual(page.unfinished, [1, 2])
    assert.equal(page.next, undefined)
    assert.equal(limited.call.prepare(), undefined)
    assert.equal(reads, 1)
  }
  const exact = start(graph, { ...options, maxBytes: 2 * size(first) + size(last) })
  const head = exact.read()
  assert.deepEqual(exact.read(), head)
  assert.deepEqual(exact.read(head.next), last)
})

test("原信号、范围、期限和读者均在送出前核准，异常或重入时收回在途页", () => {
  const graph = new SourceGraph(facts)
  for (const change of [
    h => h.current = () => undefined,
    h => h.session.reader = {},
    h => h.session.query.roots = [roots[1]],
    h => h.session.query.signal = new AbortController().signal,
    h => h.now = () => 10,
    h => h.now = () => { throw Error() },
    h => h.current = () => { throw Error() },
    h => h.current = () => { h.call.prepare(); return h.session },
    h => h.call.close(),
  ]) {
    const h = start(graph), handle = h.call.prepare()
    change(h)
    assert.equal(h.call.deliver(handle), undefined)
    h.current = () => h.session
    h.now = () => 1
    assert.equal(h.call.prepare(), undefined)
  }
})

test("无关更正恰用完末次额度时，未交付的首页和中间页仍保留原位置", () => {
  for (const middle of [false, true]) {
    const graph = new SourceGraph(facts)
    const h = start(graph, { roots: [roots[1]], maxPages: middle ? 3 : 2 })
    const key = middle ? h.read().next : undefined
    const pending = h.call.prepare(key)
    assert(graph.update(revision, { revision, declarations: [], references: [],
      coverage: [{ ...report, version: 2, replaces: 1 }] }))
    const page = h.call.deliver(pending)
    const startAt = middle ? 32 : 0
    assert.deepEqual(page.results[0].references, hits.slice(startAt, startAt + 32).map(h => h.span))
    assert.deepEqual(page.unfinished, [0])
    assert.equal(page.next, undefined)
    assert.equal(h.call.prepare(key), undefined)
  }
})

test("同位多页绑定复用原序，末项更正撤下旧游标和待交付的首页", () => {
  const span = { file: report.file, start: 8, end: 11 }
  const declarations = hits.slice(0, 33).map(({ span }, i) => ({ id: String(i), span, name: "key" }))
  const references = declarations.map(({ id }) => ({ span, target: id }))
  const coverage = [{ ...report, referenceCount: references.length }]
  const source = { revision, declarations, references, coverage }
  const graph = new SourceGraph(source)
  const query = (offset, index = graph) => index.query({ revision, roots: [{ span, offset }] }).results[0]
  const first = query()
  const next = first.nextOffset
  assert.deepEqual(query(first.offset), first)
  assert.deepEqual(query(next).bindings.map(b => b.declaration), declarations.slice(32))
  assert.equal(query(next, new SourceGraph(source)).reason, "stale-offset")
  const { call } = start(graph, { roots: [{ span }] })
  const queued = call.prepare()
  assert(queued)
  assert(graph.update(revision, { revision, declarations: [], references: references.slice(0, 32),
    coverage: [{ ...report, replaces: 1, version: 2, referenceCount: 32 }] }))
  assert.equal(call.deliver(queued), undefined)
  assert.equal(query(next).reason, "stale-offset")
  assert.equal(query(first.offset).reason, "stale-offset")
  assert.deepEqual(query().bindings, first.bindings)
  assert.equal(query().nextOffset, undefined)
})
