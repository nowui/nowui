import assert from "node:assert/strict"
import { test } from "node:test"
import { projectCandidate } from "../dist/candidate.js"
import { commandErrors } from "../dist/error-codes.js"
import { completeReceiptGroups, receiptReader } from "../dist/receipt-candidate.js"

const identity = {
  target: "web", providerApplicationId: "provider", candidateId: "candidate",
  consumerProjectId: "00000000-0000-4000-8000-000000000001",
}
const context = { ...identity, buildId: "build" }
const service = { domain: "domain", environment: "test", targetDigest: "a".repeat(64),
  epoch: "00000000-0000-0000-0000-000000000002", normalization: 1, capability: { kind: "update" } }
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
    { normalization: 2 }, { domain: "" }, { capability: undefined }, { capability: { kind: "create" } }, { environment: "" }]) {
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

test("创建候选只认两层原项字段及单个原序父键，不给普通入口或派生列", () => {
  const limits = { maxItems: 10, model: { moduleId: "module" } }
  const parent = { ...limits, items: "rows", minItems: 1 }
  const child = { ...limits, items: "nested", minItems: 0 }
  const field = { name: "value", kind: "text", nullable: true, maxLength: 8 }
  const input = { name: "value", optional: false }
  const entry = {
    origin: { kind: "create", name: "create", moduleId: "module", model: { id: "parent" } },
    creation: { parent, child, recovery: "receipt", recoverySpan, maxTotalItems: 100 },
    result: { name: parent.items, order: "parentInput" },
    uses: [
      { insert: "insertParent", path: "first", role: "write", field, input },
      { insert: "insertChild", path: "second", role: "write", field: { ...field, createDefault: "null" }, input: { ...input, optional: true },
        inputConstraint: { maxLength: 4 } },
      { insert: "insertChild", role: "write", field, path: "derived" },
      { role: "read", path: "result", field: { kind: "primaryKey", nullable: false }, output: "id" },
    ],
  }
  const selected = { kind: "command", operationId: "create", input: ["rows.value", "rows.nested.value"], output: ["rows.id"] }
  const scope = { ...context, operations: [selected] }
  const offered = { ...context, formatVersion: 1, operations: [{
    name: "create", operationId: "create", kind: "command", recovery: "receipt", errors: commandErrors,
    input: { kind: "batchCreate", name: "rows", minItems: 1, maxItems: 10, maxTotalItems: 100,
      fields: [{ ...field, optional: false }],
      child: { name: "nested", minItems: 0, maxItems: 10, fields: [{ ...field, optional: true, maxLength: 4 }] } },
    output: { kind: "list", name: "rows", maxItems: 10, fields: [{ name: "id", kind: "uuid", nullable: false }] },
  }] }
  const project = (data, trusted = true, approval = scope) => projectCandidate({ buildId: "build" }, approval, data,
    identity.providerApplicationId, new Map([["create", entry]]), new Map(), trusted)
  const link = project(offered).links.get("create")
  assert.deepEqual(link.contract.input, offered.operations[0].input)
  assert.deepEqual(link.input.map(i => i.source), ["first", "second"])
  assert.equal(link.output[0].source, "result")
  assert.throws(() => project(offered, false), /受信回执/)
  assert.throws(() => project(offered, true, { ...scope, operations: [{ ...selected, input: ["rows.value"] }] }), /范围/)
  for (const edit of [
    o => o.recovery = null, o => o.input.maxTotalItems++, o => o.input.child.minItems++,
    o => o.input.child.optional = true, o => o.input.child.fields[0].maxLength++,
    o => o.input.child.fields[0].optional = false, o => o.input.fields[0].default = null,
    o => o.input.child.fields[0].createDefault = "null",
    o => o.input.child.fields.push({ ...field, name: "derived" }), o => o.output.fields[0].nullable = true,
    o => o.output.maxItems++, o => o.output.fields[0].name = "other",
  ]) {
    const other = structuredClone(offered)
    edit(other.operations[0])
    assert.throws(() => project(other))
  }
})

test("创建回执逐根核对原父键和存储安装依据，更新历史和旧代次不能替代", () => {
  const parentKeyId = "00000000-0000-4000-8000-000000000003"
  const capability = { kind: "create", parentKeyId, installationId: "b".repeat(64) }
  const create = { ...contract, input: { kind: "batchCreate" }, output: { kind: "list" } }
  const projected = { identity, limits: {}, links: new Map(links).set("b", { contract: create }) }
  const entries = new Map(operations).set("b", { origin: { name: "b" }, creation: { recoverySpan },
    uses: [{ role: "generatedKey", insert: "insertParent", field: { id: parentKeyId } }] })
  let history = { ...service, capability }
  const host = { ...authority, history: (_, t) => t.operationId === "b" ? history : service }
  const setup = (stored, matched = true) => receiptReader(projected, "build", entries, host,
    { approval: { context, roots: [roots[0], { ...roots[1], service: stored }] }, consumer: {} }, () => matched)
  const read = setup(history)
  assert.deepEqual(read("b"), { name: "b", contract: create, recoverySpan, status: "candidate-only",
    installation: "matched", toolAuthorization: "unknown", execution: "unknown" })
  assert.equal(setup(history, false)("b").installation, "unknown")
  for (const invalid of [service, ...[{ kind: "update" }, { installationId: "" }, { installationId: "a".repeat(64) },
    { parentKeyId: service.epoch }].map(change => ({ ...service, capability: { ...capability, ...change } }))]) {
    assert.equal(setup(invalid), undefined)
  }
  history = service
  assert.equal(read("b"), undefined)
  assert.equal(setup(service), undefined)
  history = { ...service, capability }
  assert.equal(read("a"), undefined)
})

test("同一受信范围按本次选用集合及声明端核全，不从另一端或其他集合补项", () => {
  const group = { module: { manifest: "module/package.json" }, selectedAt: {} }
  const members = new Map(["web", "app", "web", "web"].map((target, i) => [i,
    { group: i === 3 ? { ...group } : group, declaration: { file: "module/api/" + target + "/entry.ts" } }]))
  const check = (...ids) => completeReceiptGroups(members, { identity, links: new Set(ids) })
  assert.equal(check(0, 2), true)
  assert.equal(check(0), false)
  assert.equal(check(0, 1, 2), false)
  assert.equal(check(0, 3), false)
  members.get(2).declaration.file = "module/api/entry.ts"
  assert.equal(check(0, 2), false)
})
