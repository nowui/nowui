import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { test } from "node:test"
import { ApiGraph } from "../dist/index.js"

const ids = new Map()
function identity(name) {
  if (!ids.has(name)) ids.set(name, randomUUID())
  return ids.get(name)
}

const span = start => ({ file: "module/schema.ts", start, end: start + 1 })
function build(revision, modelId, position, selected = [], table = modelId, columns = [], constraints = {}, indexes = []) {
  const project = { id: identity("project"), name: "project", version: "1", manifest: "package.json" }
  const module = { id: identity("module"), name: "module", version: "1", manifest: "module/package.json" }
  const field = (id, name, kind, column, site) => ({
    id, name, kind, column, span: site, references: null, nullable: false, default: null,
  })
  const match = (field, start) => ({ field, input: field, span: span(start), inputSpan: span(start + 1) })
  const operations = selected.map(([id, start]) => ({
    id: identity(id), name: id, moduleId: module.id, span: span(start), execute: span(start + 8),
    action: { kind: "delete", model: modelId, items: "rows", minItems: 1, maxItems: 100, span: span(start + 1),
      key: match("key", start + 2), version: match("version", start + 4) },
  }))
  const members = operations.map(({ id, name, span: declaration }, i) => ({ id, name, declaration, span: span(100 + i) }))
  const plan = {
    buildId: "", revision, maxRequestBytes: 1024, operations,
    assembly: { project, application: { id: identity("application"), span: { file: "src/main.ts", start: 1, end: 10 } },
      sdkVersion: "1", sdkAbi: "1", modules: [module], imports: [{ consumerId: project.id, providerId: module.id, specifier: "module/api",
        target: "module/schema.ts", span: { file: "src/main.ts", start: 0, end: 1 }, reexport: false }],
      groups: members.length ? [{ moduleId: module.id, name: "ops", span: span(7),
        selectedAt: { ...span(8), file: "src/main.ts" }, members }] : [] },
    models: [{ id: identity(modelId), moduleId: module.id, name: modelId, table, span: span(2), indexes,
      fields: [
        field(identity("key"), "key", "primaryKey", "key", span(position)),
        ...columns.map((name, i) => ({
          ...field(identity(name), name, "text", name, span(50 + i)), nullable: true, maxLength: 32, default: "null", ...constraints,
        })),
        ...["version", "createdAt", "updatedAt"].map((kind, i) =>
          field(identity(modelId) + "/" + kind, kind, kind, ["version", "created_at", "updated_at"][i], span(2))),
      ] }],
  }
  plan.buildId = createHash("sha256").update(JSON.stringify(plan)).digest("hex")
  return { graph: new ApiGraph(plan), buildId: plan.buildId, plan }
}

test("迁移下标只对应本报告的差异，字段归属和物理位置逐版核对", () => {
  const { graph: previous, buildId: previousBuildId } = build("before", "a", 3, [["both", 10], ["old", 20]])
  const { graph: current, buildId } = build("after", "b", 4, [["both", 30], ["next", 40]])
  const change = { entity: "field", id: identity("key"), aspect: "model", beforeSpan: span(3), afterSpan: span(4), operationIds: ["both", "old", "next"].map(identity) }
  const proposal = { changeIndex: 1, conflictingId: null, kind: "ownershipChanged",
    before: { table: "a", column: "key" }, after: { table: "b", column: "key" } }
  const report = { previousBuildId, buildId, changes: [{}, change],
    migration: { status: "reviewRequired", basis: { verificationId: "ref" }, blockers: ["manualResolutionRequired"], proposals: [proposal] } }
  const trace = () => current.traceMigration(previous, report, 1)
  const result = trace()
  assert.equal(result.before.declaration.modelId, identity("a"))
  assert.equal(result.after.declaration.modelId, identity("b"))
  assert.equal(result.referencedVerificationId, "ref")
  assert.equal(result.verification, "unknown")
  assert.equal(result.execution, "unknown")
  assert.equal(result.recoveryPoint, "unknown")
  assert.equal(current.traceMigration(previous, report, 0).reason, "proposal-not-found")
  assert.equal(previous.traceMigration(current, report, 1).reason, "build-mismatch")
  const [both, old, next] = result.operations
  assert.deepEqual([both.before.span, both.after.span], [span(10), span(30)])
  assert.equal(old.after.reason, "not-in-selected-plan")
  assert.equal(next.before.reason, "not-in-selected-plan")
  const other = build("before", "a", 3, [["both", 10], ["old", 20]]).graph
  assert.equal(current.traceMigration(other, report, 1, result.offset).reason, "stale-offset")
  const read = (index, offset) => index.query({ buildId: previousBuildId, revision: "before",
    roots: [{ operationId: identity("both"), offset }] }).results[0]
  const first = read(previous)
  assert.deepEqual(read(previous, first.offset), first)
  assert.equal(read(other, first.offset).reason, "stale-offset")
  const altered = structuredClone(report)
  altered.migration.basis.verificationId = "another"
  assert.equal(current.traceMigration(previous, altered, 1, result.offset).reason, "stale-offset")
  altered.migration.proposals.push(proposal)
  assert.throws(() => current.traceMigration(previous, altered, 1), /提议重复/)
  change.operationIds.push("unknown")
  assert.throws(trace, /两版装配中均不存在/)
  change.operationIds.pop()
  const missing = structuredClone(report)
  Object.assign(missing.changes[1], { id: "absent", beforeSpan: null, afterSpan: null })
  Object.assign(missing.migration.proposals[0], { before: null, after: null })
  assert.throws(() => current.traceMigration(previous, missing, 1), /两版均未找到/)
  proposal.after.table = "a"
  assert.throws(trace, /物理映射/)
  proposal.after.table = "b"
  change.afterSpan = change.beforeSpan
  assert.throws(trace, /迁移位置/)
})

test("迁移提交绑定原字节、两份账本和事务内复验，不能代替恢复点", () => {
  const { graph: previous, buildId: previousBuildId, plan: before } = build("before", "a", 3)
  const { graph: current, buildId, plan: after } = build("after", "a", 4, [], "b")
  const targetDigest = "c".repeat(64)
  const previousStructureDigest = "d".repeat(64)
  const targetStructureDigest = "e".repeat(64)
  const ledger = { releaseId: "old", targetDigest, buildId: previousBuildId,
    structureDigest: previousStructureDigest, migrationDigest: "f".repeat(64) }
  const report = { previousBuildId, buildId,
    changes: [{ entity: "model", id: identity("a"), aspect: "table", before: "a", after: "b", beforeSpan: span(2), afterSpan: span(2), operationIds: [] }],
    migration: { status: "reviewRequired", previousStructureDigest, targetStructureDigest,
      basis: { targetDigest, ledger, verificationId: "before" }, blockers: [],
      proposals: [{ changeIndex: 0, kind: "rename", before: { table: "a", column: null }, after: { table: "b", column: null }, conflictingId: null }] } }
  const bytes = value => Buffer.from(JSON.stringify(value))
  const diffBytes = bytes(report)
  const execution = { outcome: "committed", previousReleaseId: "old", transactionId: "42",
    verificationId: "after", checkedAt: "time", snapshot: "snapshot",
    ledger: { releaseId: "next", buildId, targetDigest, structureDigest: targetStructureDigest,
      migrationDigest: createHash("sha256").update(diffBytes).digest("hex") } }
  const trace = (evidence, offset) => current.traceMigration(previous, report, 0, offset, evidence)
  const observed = trace({ diffBytes, execution: bytes(execution) })
  assert.equal(observed.execution.outcome, "committed")
  assert.equal(observed.verification.phase, "in-transaction")
  assert.equal(observed.recoveryPoint, "unknown")
  const stale = plan => new ApiGraph({ ...plan, revision: "edited" })
  for (const [old, next] of [[stale(before), current], [previous, stale(after)]]) {
    assert.equal(next.traceMigration(old, report, 0).execution, "unknown")
    assert.equal(next.traceMigration(old, report, 0, undefined, { diffBytes, execution }).reason, "build-mismatch")
  }
  assert.equal(trace({ execution }).execution, "unknown")
  assert.equal(trace({ diffBytes }).execution, "unknown")
  assert.equal(trace({ diffBytes, execution: {} }).execution, "unknown")
  assert.equal(trace(undefined, observed.offset).reason, "stale-offset")
  for (const key of ["migrationDigest", "structureDigest", "targetDigest", "buildId"]) {
    assert.throws(() => trace({ diffBytes, execution: {
      ...execution, ledger: { ...execution.ledger, [key]: "0".repeat(64) },
    } }), /账本/)
  }
  for (const patch of [{ previousReleaseId: "other" }, { transactionId: "" }, { verificationId: "before" },
    { outcome: "failed" }, { snapshot: null }]) {
    assert.throws(() => trace({ diffBytes, execution: { ...execution, ...patch } }))
  }
  assert.throws(() => trace({ diffBytes, execution: { ...execution, copy: {} } }), /复制关系/)
  for (const patch of [{ indexOid: "1" }, { attemptTransactionId: "1" }]) {
    assert.throws(() => trace({ diffBytes, execution: { ...execution, ...patch } }), /其他步骤/)
  }
  const duplicate = Buffer.from('{"outcome"\n:"failed",' + JSON.stringify(execution).slice(1))
  assert.throws(() => trace({ diffBytes, execution: duplicate }), /重复键/)
  const reordered = bytes({ buildId, ...report })
  assert.throws(() => trace({ diffBytes: reordered, execution }), /原件/)
  report.migration.blockers.push("manualResolutionRequired")
  assert.throws(() => trace({ diffBytes, execution }), /原件/)
  assert.throws(() => trace({ diffBytes: bytes(report), execution }), /阻断/)
})

function expansion(constraints) {
  const { graph: previous, buildId: previousBuildId } = build("before", "a", 3, [], "a", ["source"], constraints)
  const { graph: current, buildId } = build("after", "a", 3, [], "a", ["source", "target"], constraints)
  const targetDigest = "3".repeat(64)
  const previousStructureDigest = "4".repeat(64)
  const targetStructureDigest = "5".repeat(64)
  const ledger = { releaseId: "old", targetDigest, buildId: previousBuildId,
    structureDigest: previousStructureDigest, migrationDigest: "6".repeat(64) }
  const report = { previousBuildId, buildId,
    changes: [{ entity: "field", id: identity("target"), aspect: "presence", beforeSpan: null, afterSpan: span(51), operationIds: [] }],
    migration: { status: "reviewRequired", previousStructureDigest, targetStructureDigest,
      basis: { targetDigest, ledger, verificationId: "before" }, blockers: [],
      proposals: [{ changeIndex: 0, kind: "newInTarget", before: null, after: { table: "a", column: "target" }, conflictingId: null }] } }
  const diffBytes = Buffer.from(JSON.stringify(report))
  const copy = { applicationId: identity("application"), moduleId: identity("module"), modelId: identity("a"),
    sourceFieldId: identity("source"), targetFieldId: identity("target"), batchSize: 3 }
  const release = { releaseId: "new", buildId, targetDigest, migrationDigest: createHash("sha256").update(diffBytes).digest("hex") }
  const execution = { outcome: "committed", previousReleaseId: "old", transactionId: "10",
    verificationId: "after", checkedAt: "time", snapshot: "snapshot", copy,
    ledger: { ...release, structureDigest: targetStructureDigest } }
  const keys = [1, 2].map(n => "00000000-0000-0000-0000-00000000000" + n)
  const batch = { ...release, ...copy, transactionId: "11", snapshot: "batch", outcome: "committed",
    keys, versions: ["1", "9223372036854775807"], matchedIndexes: [1, 0] }
  const trace = (patch = {}, submit = execution, offset) =>
    current.traceMigration(previous, report, 0, offset, { diffBytes, execution: submit, batch: { ...batch, ...patch } })
  return { previous, current, report, previousStructureDigest, execution, copy, batch, keys, trace }
}

test("单批回填核对复制关系和原项，命中后回滚不算提交，不交付原键与版本", () => {
  const { previous, current, report, previousStructureDigest, execution, copy, batch, keys, trace } = expansion()
  for (const maxLength of [1, 4096]) assert.equal(expansion({ maxLength }).trace().batch.outcome, "committed")
  for (const invalid of [{ kind: "integer", min: null, maxLength: null },
    { nullable: false, default: null }, { default: { text: "null" } }]) {
    assert.throws(() => expansion(invalid).trace(), /回填复制关系/)
  }
  assert.throws(() => expansion({ maxLength: 4097 }), /文本长度上限/)
  for (const edit of [r => r.changes[0].aspect = "name", r => r.migration.proposals[0].kind = "rename"]) {
    const other = structuredClone(report)
    edit(other)
    const bytes = Buffer.from(JSON.stringify(other))
    const migrationDigest = createHash("sha256").update(bytes).digest("hex")
    assert.throws(() => current.traceMigration(previous, other, 0, undefined, {
      diffBytes: bytes, execution: { ...execution, ledger: { ...execution.ledger, migrationDigest } },
      batch: { ...batch, migrationDigest },
    }), /回填复制关系/)
  }
  const answer = trace()
  assert.deepEqual(answer.batch.source.span, span(50))
  assert.deepEqual(answer.batch.target.span, span(51))
  assert.deepEqual(answer.batch.items.map(row => row.committed), [true, true])
  assert.equal(answer.recoveryPoint, "unknown")
  for (const secret of [...keys, batch.versions[1]]) assert.ok(!JSON.stringify(answer).includes(secret))
  const conflict = { outcome: "rolledBack", matchedIndexes: [1] }
  assert.deepEqual(trace(conflict).batch.items, [
    { index: 0, matched: false, committed: false }, { index: 1, matched: true, committed: false },
  ])
  assert.equal(trace(conflict, execution, answer.offset).reason, "stale-offset")
  assert.equal(trace({ keys: keys.toReversed() }, execution, answer.offset).reason, "stale-offset")
  assert.equal(trace({ versions: ["2", "3"] }, execution, answer.offset).reason, "stale-offset")
  assert.equal(current.traceMigration(previous, report, 0, undefined, { batch }).batch, "unknown")
  assert.throws(() => trace({}, { ...execution, copy: undefined }))
  for (const batchSize of [undefined, 0, 1, 1.5, 101]) {
    assert.throws(() => trace({ batchSize }, { ...execution, copy: { ...copy, batchSize } }))
  }
  assert.throws(() => trace({ batchSize: 2 }), /批量上限/)
  assert.throws(() => trace({ indexOid: "1" }), /其他步骤/)
  assert.throws(() => trace({ structureDigest: previousStructureDigest }), /结构摘要/)
  assert.throws(() => trace({ outcome: "verified" }), /终态/)
  assert.equal(trace({ batchSize: 1, keys: keys.slice(0, 1), versions: ["1"], matchedIndexes: [0] },
    { ...execution, copy: { ...copy, batchSize: 1 } }).batch.items.length, 1)
  assert.throws(() => trace({ sourceFieldId: identity("target") }, { ...execution, copy: { ...copy, sourceFieldId: identity("target") } }))
  for (const patch of [{ releaseId: "other" }, { targetDigest: "other" }, { sourceFieldId: identity("key") },
    { matchedIndexes: [1] }, { matchedIndexes: [1, 1] }, { matchedIndexes: [0, 2] },
    { keys: [keys[0], keys[0]] }, { keys: ["invalid", keys[1]] }, { versions: ["1"] },
    { versions: ["0", "1"] }, { versions: ["01", "1"] }, { versions: ["1", "9223372036854775808"] }]) {
    assert.throws(() => trace(patch), /回填/)
  }
})

test("字段和操作不能冒用其他声明的永久身份", () => {
  assert.throws(() => build("before", "a", 3, [["key", 10]]), /不同声明不能共用永久身份/)
  assert.throws(() => build("after", "a", 3, [], "a", ["application"]), /不同声明不能共用永久身份/)
})

test("普通索引按原列和两次事务核实，单次建成不能证明发布", () => {
  const binding = { applicationId: identity("application"), moduleId: identity("module"),
    modelId: identity("a"), fieldId: identity("ref") }
  const group = { fields: [{ fieldId: binding.fieldId, span: span(61) }], span: { ...span(60), end: 63 } }
  const model = (revision, indexes) => build(revision, "a", 3, [], "a", ["ref"],
    { kind: "reference", references: "a", nullable: false, default: null, maxLength: null }, indexes)
  const { graph: previous, buildId: previousBuildId } = model("before", [])
  const { graph: current, buildId } = model("after", [group])
  const targetDigest = "c".repeat(64)
  const previousStructureDigest = "d".repeat(64)
  const targetStructureDigest = "e".repeat(64)
  const location = { table: "a", column: null }
  const report = { previousBuildId, buildId,
    changes: [{ entity: "model", id: binding.modelId, aspect: "indexes", before: null,
      after: [[binding.fieldId]], beforeSpan: span(2), afterSpan: span(2), operationIds: [] }],
    migration: { status: "reviewRequired", previousStructureDigest, targetStructureDigest, blockers: [],
      basis: { targetDigest, verificationId: "before", ledger: { releaseId: "old", targetDigest,
        buildId: previousBuildId, structureDigest: previousStructureDigest, migrationDigest: "f".repeat(64) } },
      proposals: [{ changeIndex: 0, kind: "indexesChanged", before: location, after: location,
        requiresRule: false, conflictingId: null }] } }
  const diffBytes = Buffer.from(JSON.stringify(report))
  const migrationDigest = createHash("sha256").update(diffBytes).digest("hex")
  const indexAttempt = { releaseId: "new", migrationDigest, transactionId: "41", outcome: "created",
    name: "__nowui_i_" + migrationDigest.slice(0, 48) }
  const execution = { outcome: "committed", previousReleaseId: "old", transactionId: "42",
    verificationId: "after", checkedAt: "time", snapshot: "snapshot",
    ledger: { releaseId: "new", buildId, targetDigest, structureDigest: targetStructureDigest, migrationDigest },
    index: binding, indexOid: "123", attemptTransactionId: "41" }
  const trace = evidence => current.traceMigration(previous, report, 0, undefined, { diffBytes, ...evidence })
  const created = trace({ indexAttempt })
  assert.equal(created.indexAttempt.outcome, "created")
  assert.equal(created.execution, "unknown")
  assert.equal(trace({ execution }).execution, "unknown")
  const { indexOid, ...incomplete } = execution
  assert.equal(trace({ indexAttempt, execution: incomplete }).execution, "unknown")
  const observed = trace({ indexAttempt: Buffer.from(JSON.stringify(indexAttempt)), execution })
  assert.deepEqual(observed.index.binding, binding)
  assert.deepEqual(observed.index.memberSpan, span(61))
  assert.equal(observed.indexOid, "123")
  assert.equal(observed.execution.outcome, "committed")
  assert.equal(observed.recoveryPoint, "unknown")
  for (const patch of [{ index: { ...binding, fieldId: identity("key") } }, { indexOid: "01" },
    { indexOid: "4294967296" }, { transactionId: "41" }, { attemptTransactionId: "43" }]) {
    assert.throws(() => trace({ indexAttempt, execution: { ...execution, ...patch } }), /索引交接/)
  }
  assert.throws(() => trace({ indexAttempt: { ...indexAttempt, name: "other" } }), /建索引尝试/)
})
