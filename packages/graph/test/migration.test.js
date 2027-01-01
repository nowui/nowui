import assert from "node:assert/strict"
import { test } from "node:test"
import { ApiGraph } from "../dist/index.js"

const span = start => ({ file: "schema.ts", start, end: start + 1 })
function graph(buildId, modelId, position, selected = []) {
  const project = { id: "project", name: "project", version: "1", manifest: "package.json" }
  const field = (id, name, kind, column, site) => ({
    id, name, kind, column, span: site, references: null, nullable: false, default: null,
  })
  const match = (field, start) => ({ field, input: field, span: span(start), inputSpan: span(start + 1) })
  const operations = selected.map(([id, start]) => ({
    id, name: id, moduleId: project.id, span: span(start), execute: span(start + 8),
    action: { kind: "delete", model: modelId, items: "rows", minItems: 1, maxItems: 100, span: span(start + 1),
      key: match("key", start + 2), version: match("version", start + 4) },
  }))
  const members = operations.map(({ id, name, span: declaration }, i) => ({ id, name, declaration, span: span(100 + i) }))
  return new ApiGraph({
    buildId, revision: buildId, maxRequestBytes: 1024, operations,
    assembly: { project, application: { id: "application", span: span(1) },
      sdkVersion: "1", sdkAbi: "1", modules: [], imports: [],
      groups: [{ moduleId: project.id, name: "ops", span: span(7), selectedAt: span(8), members }] },
    models: [{ id: modelId, moduleId: project.id, name: modelId, table: modelId, span: span(2),
      fields: [
        field("key", "key", "primaryKey", "key", span(position)),
        ...["version", "createdAt", "updatedAt"].map((kind, i) =>
          field(modelId + "/" + kind, kind, kind, ["version", "created_at", "updated_at"][i], span(2))),
      ] }],
  })
}

test("迁移下标只对应本报告的差异，字段归属和物理位置逐版核对", () => {
  const previous = graph("before", "a", 3, [["both", 10], ["old", 20]])
  const current = graph("after", "b", 4, [["both", 30], ["next", 40]])
  const change = { entity: "field", id: "key", aspect: "model", beforeSpan: span(3), afterSpan: span(4), operationIds: ["both", "old", "next"] }
  const proposal = { changeIndex: 1, conflictingId: null, kind: "ownershipChanged",
    before: { table: "a", column: "key" }, after: { table: "b", column: "key" } }
  const report = { previousBuildId: "before", buildId: "after", changes: [{}, change],
    migration: { status: "reviewRequired", basis: { verificationId: "ref" }, blockers: ["manualResolutionRequired"], proposals: [proposal] } }
  const trace = () => current.traceMigration(previous, report, 1)
  const result = trace()
  assert.equal(result.before.declaration.modelId, "a")
  assert.equal(result.after.declaration.modelId, "b")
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
