import assert from "node:assert/strict"
import { test } from "node:test"
import { bindWorkerObservation } from "../dist/index.js"

const summary = { total: 5, segment: 2, allowReject: true, through: 5, rejected: 1, cancelled: false, generation: 3 }
const records = Array.from({ length: 5 }, (_, i) => ({ position: i + 1, rejected: i === 1, audit: Math.floor(i / 2) }))
const audits = [{ starts: 1, ends: 2, generation: 1 }, { starts: 3, ends: 4, generation: 3 },
  { starts: 5, ends: 5, generation: 3 }]

function inspect(data) {
  return bindWorkerObservation(ticket => ({
    ticket, signal: new AbortController().signal, current: () => true,
    observe: request => ({ ticket: request, trace: JSON.stringify(data) }),
  }))()
}

test("后台进度、原项与历史段代次分别核实，取消保留已提交前缀", () => {
  assert.equal(inspect(summary).segments, null)
  assert.deepEqual(inspect({ ...summary, records }).segments.map(s => s.generation), [null, null, null])
  const full = inspect({ ...summary, records, audits })
  assert.deepEqual(full.segments, audits.map((a, i) => ({ ...a, rejected: Number(i === 0), succeeded: i === 1 ? 2 : 1 })))
  assert.equal(full.succeeded, 4)
  assert.equal(full.remaining, 0)
  const partial = inspect({ ...summary, through: 2, cancelled: true, records: records.slice(0, 2), audits: audits.slice(0, 1) })
  assert.equal(partial.remaining, 3)
  assert.equal(partial.succeeded, 1)
  assert.equal(partial.segments[0].generation, 1)
  const empty = inspect({ ...summary, through: 0, generation: 0, rejected: 0, cancelled: true, records: [] })
  assert.equal(empty.remaining, summary.total)
  assert.deepEqual(empty.segments, [])
})

test("拒绝断段、错位、审计串用、代次矛盾和未允许的原文", () => {
  for (const change of [
    { total: 4097 }, { segment: 101 }, { cancelled: true }, { through: 3, records: undefined, audits: undefined },
    { generation: 0 }, { allowReject: false }, { rejected: 2 }, { records: undefined }, { records: records.slice(1) },
    { records: records.toReversed() }, { records: records.with(0, { ...records[0], item: true }) },
    { records: records.with(1, { ...records[1], audit: 1 }) },
    { records: records.with(4, { ...records[4], audit: 0 }) },
    { audits: audits.slice(1) }, { audits: audits.with(0, { ...audits[0], ends: 1 }) },
    { audits: audits.with(2, { ...audits[2], generation: 2 }) }, { generation: 2 },
    { audits: audits.with(0, { ...audits[0], holder: true }) }, { task: true },
  ]) assert.equal(inspect({ ...summary, records, audits, ...change }), undefined)
})

test("后台查阅每次绑定当次观察，拒绝串票和读取期间撤权", () => {
  for (const stale of [true, false]) {
    let allowed = true
    const read = bindWorkerObservation(ticket => ({
      ticket, signal: new AbortController().signal, current: () => allowed,
      observe(request) {
        allowed = stale
        return { ticket: stale ? ticket : request, trace: JSON.stringify(summary) }
      },
    }))
    assert.equal(read(), undefined)
    if (!stale) {
      allowed = true
      assert.equal(read(), undefined)
    }
  }
})
