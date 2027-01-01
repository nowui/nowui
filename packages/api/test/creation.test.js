import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import { archivedReceiptCheck } from "../dist/archived-receipt.js"
import { candidate, creationContract, receiptCandidate } from "../dist/candidate.js"
import * as creation from "../dist/creation.js"
import { receiptCheck, receiptWrite } from "../dist/receipt.js"
import { createClient } from "../dist/client.js"
import { commandErrors } from "../dist/error-codes.js"

const { creationLimit, decodeCreation, encodeCreation } = creation
const text = { name: "label", kind: "text", maxLength: 4, optional: false, nullable: false }
const input = {
  kind: "batchCreate", name: "parents", minItems: 1, maxItems: 100, maxTotalItems: 100,
  fields: [text],
  child: {
    name: "children", minItems: 0, maxItems: 100,
    fields: [
      { name: "n", kind: "integer", min: -1, max: 1, optional: false, nullable: false },
      ...["a", "b", "c", "d"].map(name => ({ name, kind: "boolean", optional: true, nullable: true }))
    ]
  }
}
const output = { kind: "list", name: "keys", maxItems: 100, fields: [{ name: "id", kind: "uuid", nullable: false }] }
const contract = creationContract(input, output)
const encode = children => encodeCreation(contract.input, { parents: [{ label: "😀".repeat(4), children }] })
const limited = error => error === creationLimit

test("创建合同限定两层，拒绝未知字段、默认值和错误容量", () => {
  assert.deepEqual(contract, { input, output })
  for (const change of [
    { fields: [] }, { fields: [text, text] }, { fields: [{ ...text, name: "children" }] },
    { fields: [{ ...text, default: null }] }, { maxTotalItems: 101 }, { minItems: 0 },
    { child: { ...input.child, extra: true } }, { child: { ...input.child, minItems: 100 } }
  ]) assert.throws(() => creationContract({ ...input, ...change }, output))
  for (const change of [{ maxItems: 99 }, { fields: [] }, { fields: [{ ...output.fields[0], nullable: true }] }]) {
    assert.throws(() => creationContract(input, { ...output, ...change }))
  }
})

test("保留子项原顺序、缺项、空值与假值，子数组必填", () => {
  const children = [{ b: false, n: 0, a: null }, { n: -1 }]
  const result = encode(children)
  assert.equal(result.parentCount, 1)
  assert.equal(result.body, encode([{ n: 0, a: null, b: false }, { n: -1 }]).body)
  assert.deepEqual(JSON.parse(result.body).parents[0].children, children)
  assert.notEqual(result.body, encode(children.toReversed()).body)
  assert.equal(encode([]).parentCount, 1)
  assert.throws(() => encodeCreation(input, { parents: [{ label: "" }] }))
  for (const value of [null, undefined, Array(1), [{}], [{ n: 2 }], [{ n: null }], [{ n: 1, a: undefined }],
    [{ n: 1, extra: false }]]) assert.throws(() => encode(value))
  assert.throws(() => encodeCreation(input, { parents: [{ label: "😀".repeat(5), children: [] }] }))
})

test("父子共用总量、列组合和 UTF-8 字节预算", () => {
  const variants = Array.from({ length: 16 }, (_, bits) => {
    const value = { n: 0 }
    for (const [i, name] of ["a", "b", "c", "d"].entries()) if (bits & (1 << i)) value[name] = null
    return value
  })
  encode(variants.slice(0, 15))
  assert.throws(() => encode(variants), limited)
  encode(Array(99).fill({ n: 1 }))
  assert.throws(() => encode(Array(100).fill({ n: 1 })), limited)
  const large = { ...input, fields: [{ ...text, maxLength: 4096 }] }
  const parents = Array(20).fill({ label: "😀".repeat(4096), children: [] })
  assert.throws(() => encodeCreation(large, { parents }), limited)
})

test("按独立父位置核对返回的全部键，缺一读权拒绝整份", () => {
  const ids = [2, 1].map(n => "00000000-0000-4000-8000-00000000000" + n)
  const pairs = ids.map((id, index) => [index, id]).reverse()
  const body = keys => JSON.stringify({ keys: keys.map(id => ({ id })) })
  const read = (raw, assigned = pairs, allowed = () => true) =>
    decodeCreation(contract.output, raw, ids.length, assigned, allowed)
  const raw = body(ids)
  const result = read(raw)
  assert.deepEqual(result.keys.map(row => row.id), ids)
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.keys) && result.keys.every(Object.isFrozen))
  for (const missing of ids) assert.throws(() => read(raw, pairs, keys => !keys.includes(missing)))
  for (const invalid of [body([]), body(ids.toReversed()), body([ids[0], ids[0]]), body([null, ids[1]]),
    '{"keys":[],"keys":[]}', '{"keys":[{},{}]}']) assert.throws(() => read(invalid))
  for (const invalid of [[], [pairs[0], pairs[0]], [[0, ids[0]], [1, ids[0]]]]) {
    assert.throws(() => read(raw, invalid))
  }
})

const capability = { kind: "create", installationId: "a".repeat(64), parentKeyId: crypto.randomUUID() }
const service = { domain: "domain", environment: "test", targetDigest: "b".repeat(64),
  epoch: crypto.randomUUID(), normalization: 1, capability }
const installed = {
  context: Object.freeze({ providerApplicationId: "provider", consumerProjectId: "client",
    target: "web", buildId: "build", candidateId: "candidate" }),
  service, command: { ...contract, operationId: "create", kind: "command", recovery: "receipt",
    errors: Object.keys(commandErrors) }
}

function attempt() {
  const ids = [crypto.randomUUID(), crypto.randomUUID()]
  const epoch = new AbortController()
  const grant = ticket => ({ ticket, signal: epoch.signal, current: () => true })
  const history = { ...service, subject: "subject", appointment: "role", scope: "scope",
    revision: "revision", actionId: "action" }
  const keys = ids.map((id, index) => [index, id])
  const result = { keys: ids.map(id => ({ id })) }
  const proof = record => ({ record, retained: true, state: "committed",
    body: JSON.stringify(result), parentKeys: keys.toReversed() })
  const events = []
  let saved
  const host = {
    authorize: grant, authorizeCheck: (_, ticket) => grant(ticket), history: () => history,
    async digest() { return "digest" },
    async register(_, record) {
      if (saved) return "existing"
      saved = JSON.stringify(record)
      return record
    },
    async submit(_, record) { events.push("submit"); return proof(record) },
    async restore() {
      const record = JSON.parse(saved)
      Object.freeze(record.capability)
      return Object.freeze(record)
    },
    async lookup(_, record) { events.push("lookup"); return proof(record) },
    allowed: () => true,
    canReadAll(ticket, record, field, requested) {
      events.push("read")
      assert.equal(field, capability.parentKeyId)
      assert.equal(record.parentCount, ids.length)
      assert.equal(ticket.operationId, installed.command.operationId)
      assert.ok(Object.isFrozen(requested))
      assert.deepEqual(requested, ids)
      return host.allowed(requested)
    }
  }
  const client = createClient()
  const op = client.operation(receiptWrite(installed, host, {}, creation))
  const send = () => client.request(op, { parents: ids.map(() => ({ label: "", children: [] })) })
  const check = receiptCheck(installed, host, creation)
  return { host, history, events, send, check, result, epoch }
}

test("创建将原序全部父键一次交给同一授权路径，重启只查原登记", async () => {
  const { host, events, send, check, result } = attempt()
  assert.deepEqual(await send(), result)
  assert.deepEqual(await check(), { state: "committed", result })
  await assert.rejects(send(), { code: "COMMIT_UNKNOWN" })
  assert.deepEqual(events, ["submit", "read", "lookup", "read"])
  const record = await host.restore()
  for (const change of [{ installationId: "c".repeat(64) }, { parentKeyId: crypto.randomUUID() }]) {
    host.restore = async () => Object.freeze({ ...record, capability: Object.freeze({ ...capability, ...change }) })
    assert.equal(await check(), "incompatible")
  }
  assert.equal(events.length, 4)
})

test("缺少同一条完整授权或撤权时整份拒交，保留确认提交", async () => {
  const { host, events, send, check, result, epoch } = attempt()
  const paths = result.keys.map(row => [row.id])
  host.allowed = ids => paths.some(path => ids.every(id => path.includes(id)))
  await assert.rejects(send(), { code: "EXECUTION_FAILED", outcome: "committed" })
  assert.deepEqual(await check(), { state: "committed" })
  host.allowed = () => { epoch.abort(); return true }
  assert.equal(await check(), "denied")
  assert.deepEqual(events, ["submit", "read", "lookup", "read", "lookup", "read"])
})

test("创建不得借更新资格，登记后及等待核对时须重验存储与父键来源", async () => {
  const { host, history, send, events } = attempt()
  assert.throws(() => receiptWrite(installed, { ...host, canReadAll: undefined }, {}, creation))
  for (const invalid of [undefined, { kind: "update" }, { ...capability, installationId: "A".repeat(64) },
    { ...capability, parentKeyId: crypto.randomUUID() }]) {
    history.capability = invalid
    await assert.rejects(send(), { code: "FORBIDDEN" })
  }
  history.capability = capability
  host.register = async (_, record) => { history.capability = { kind: "update" }; return record }
  await assert.rejects(send(), { code: "FORBIDDEN" })
  assert.deepEqual(events, [])
  const pending = attempt()
  await pending.send()
  const lookup = pending.host.lookup
  pending.host.lookup = async (...args) => {
    const proof = await lookup(...args)
    pending.history.capability = { ...capability, installationId: "c".repeat(64) }
    return proof
  }
  assert.equal(await pending.check(), "denied")
  assert.deepEqual(pending.events, ["submit", "read", "lookup"])
})

test("创建候选要求独立核对和创建存储依据，不能沿用更新能力或普通入口", () => {
  const root = { ...installed.command, operationId: crypto.randomUUID(), name: "create" }
  const source = {
    formatVersion: 1, candidateId: "", providerApplicationId: crypto.randomUUID(),
    consumerProjectId: crypto.randomUUID(), target: "web", buildId: "0".repeat(64),
    maxRequestBytes: 262144, maxResponseBytes: 262144, operations: [root]
  }
  source.candidateId = createHash("sha256").update(JSON.stringify(source)).digest("hex")
  const bytes = JSON.stringify(source)
  const approve = { approve: c => c, approveCheck: (_, type) => type, history: () => service }
  assert.throws(() => candidate(bytes), /不支持承诺恢复/)
  assert.throws(() => receiptCandidate(bytes, { ...approve, approveCheck: () => undefined }))
  for (const invalid of [undefined, { kind: "update" }, { ...capability, installationId: "f".repeat(63) },
    { ...capability, parentKeyId: "other" }, { ...capability, extra: true }]) {
    assert.throws(() => receiptCandidate(bytes, {
      ...approve, history: () => ({ ...service, capability: invalid })
    }))
  }
  const { installation } = receiptCandidate(bytes, approve)
  const accepted = installation(root.operationId)
  assert.deepEqual(accepted.command, root)
  assert.ok(Object.isFrozen(accepted.service.capability))
  assert.ok(Object.isFrozen(accepted.command.input.child.fields[0]))
  assert.ok(Object.isFrozen(accepted.command.output.fields[0]))
})

test("跨版创建只读核对原序整批父键，交付前须再次取得同一条当前路径", async () => {
  const { send, host, events, result, epoch } = attempt()
  await send()
  const next = Object.freeze({ ...installed.context, buildId: "next", candidateId: "next-candidate" })
  const current = { ...installed, context: next }
  const record = await host.restore()
  const reader = {
    context: next, signal: epoch.signal, generation: "next", current: () => true,
    history: host.history, authorizeCheck: host.authorizeCheck,
    approveArchive: pair => pair,
    restore: async () => record,
    lookupArchived: (_, ticket, prior, saved) => {
      assert.equal(ticket.context, next)
      assert.equal(prior.context, installed.context)
      assert.equal(saved, record)
      return host.lookup(prior, saved)
    }
  }
  assert.throws(() => archivedReceiptCheck(installed, current, reader), /缺少跨版创建结果核对/)
  for (const mode of ["all", "partial", "switched", "mutable", "old", "failed", "revoked"]) {
    let first, checks = 0
    const check = archivedReceiptCheck(installed, current, {
      ...reader,
      canReadArchived(pair, ticket, prior, saved, field, ids) {
        checks++
        assert.equal(pair.to, ticket.context)
        assert.equal(pair.from, prior.context)
        assert.equal(saved, record)
        assert.equal(field, capability.parentKeyId)
        assert.deepEqual(ids, result.keys.map(row => row.id))
        assert.ok(Object.isFrozen(ids))
        if (mode === "partial") return
        if (mode === "mutable") return { ticket }
        if (mode === "old") return Object.freeze({ ticket: prior })
        if (checks === 1) return first = Object.freeze({ ticket })
        if (mode === "revoked") epoch.abort()
        if (mode === "failed") throw new Error()
        return mode === "switched" ? Object.freeze({ ticket }) : first
      }
    })
    const state = await check()
    if (mode === "revoked") assert.equal(state, "denied")
    else assert.deepEqual(state, mode === "all" ? { state: "committed", result } : { state: "committed" })
    assert.equal(checks, ["partial", "mutable", "old"].includes(mode) ? 1 : 2)
  }
  assert.equal(events.filter(name => name === "submit").length, 1)
  assert.equal(events.filter(name => name === "lookup").length, 7)
})
