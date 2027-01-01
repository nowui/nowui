import assert from "node:assert/strict"
import { test } from "node:test"
import { receiptReader } from "../dist/receipt-candidate.js"

const identity = {
  target: "web", providerApplicationId: "provider", candidateId: "candidate",
  consumerProjectId: "00000000-0000-4000-8000-000000000001",
}
const context = { ...identity, buildId: "build" }
const service = { domain: "domain", environment: "test", targetDigest: "a".repeat(64),
  epoch: "00000000-0000-0000-0000-000000000002", normalization: 1 }
const ids = ["a", "b"]
const recoverySpan = { file: "entry.ts", start: 10, end: 19 }
const operations = new Map(ids.map(id => [id, { origin: { name: id }, batch: { recoverySpan } }]))
const contract = { kind: "command", recovery: "receipt", input: { kind: "batchUpdate" }, output: { kind: "void" } }
const links = new Map(ids.map(id => [id, { contract }]))
const authority = { approve: c => c, approveCheck: (_, type) => type, history: () => service, generation: () => "g" }
const roots = ids.map(operationId => ({ operationId, generation: "g", service }))
const installed = { approval: { context, roots }, consumer: {} }
function bind(change = {}, installation, matched = true) {
  return receiptReader({ identity, limits: {}, links }, "build", operations, { ...authority, ...change },
    installation, () => matched)
}

test("每个回执根分别核对独立批准、连续历史和代次，不能借用另一根", () => {
  assert.equal(bind({ approve: c => ({ ...c }) }), undefined)
  assert.equal(bind({ approveCheck: (_, type) => ({ ...type }) }), undefined)
  assert.equal(bind({ approveCheck: (_, type) => type.operationId === "a" ? type : undefined }), undefined)
  assert.equal(bind({ generation: (_, id) => id }), undefined)
  for (const change of [{ epoch: "00000000-0000-0000-0000-000000000000" }, { targetDigest: "" },
    { normalization: 2 }, { domain: "" }, { environment: "" }]) {
    assert.equal(bind({ history: (_, t) => t.operationId === "a" ? service : { ...service, ...change } }), undefined)
  }
  for (const other of [roots.slice(1), [...roots].reverse(), [roots[0], roots[0]],
    [roots[0], { ...roots[1], generation: "old" }], [roots[0], { ...roots[1], service: { ...service, domain: "other" } }]]) {
    assert.equal(bind({}, { ...installed, approval: { context, roots: other } }), undefined)
  }
})

test("逐项结构不附宿主身份和历史，安装核对与执行分开，失效后不能再次使用", () => {
  const expected = { name: "a", contract, recoverySpan, status: "candidate-only",
    installation: "unknown", toolAuthorization: "unknown", execution: "unknown" }
  assert.deepEqual(bind()("a"), expected)
  assert.deepEqual(bind({}, installed, false)("a"), expected)
  assert.deepEqual(bind({ generation: undefined }, installed)("a"), expected)
  assert.equal(bind()("other"), undefined)
  for (const failure of [{ approve: () => undefined }, { approveCheck: () => undefined }, { generation: () => "new" },
    { history: () => ({ ...service, targetDigest: "b".repeat(64) }) }, { history: () => { throw Error() } }]) {
    let current = authority
    const read = bind({ approve: c => current.approve(c), approveCheck: (c,t) => current.approveCheck(c,t),
      generation: () => current.generation(), history: () => current.history() }, installed)
    assert.deepEqual(read("a"), { ...expected, installation: "matched" })
    current = { ...authority, ...failure }
    assert.equal(read("b"), undefined)
    current = authority
    assert.equal(read("a"), undefined)
  }
})
