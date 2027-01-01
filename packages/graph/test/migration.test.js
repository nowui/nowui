import assert from "node:assert/strict"
import { test } from "node:test"
import { ApiGraph } from "../dist/index.js"

const span = start => ({ file: "schema.ts", start, end: start + 1 })
function graph(buildId, modelId, position) {
  const project = { id: "project", name: "project", version: "1", manifest: "package.json" }
  const field = (id, name, kind, column, site) => ({
    id, name, kind, column, span: site, references: null, nullable: false, default: null,
  })
  return new ApiGraph({
    buildId, revision: buildId, maxRequestBytes: 1024, operations: [],
    assembly: { project, application: { id: "application", span: span(1) },
      sdkVersion: "1", sdkAbi: "1", modules: [], imports: [], groups: [] },
    models: [{ id: modelId, moduleId: project.id, name: modelId, table: modelId, span: span(2),
      fields: [
        field("key", "key", "primaryKey", "key", span(position)),
        ...["version", "createdAt", "updatedAt"].map((kind, i) =>
          field(modelId + "/" + kind, kind, kind, ["version", "created_at", "updated_at"][i], span(2))),
      ] }],
  })
}

test("迁移下标只对应本报告的差异，字段归属和物理位置逐版核对", () => {
  const previous = graph("before", "a", 3)
  const current = graph("after", "b", 4)
  const change = { entity: "field", id: "key", aspect: "model", beforeSpan: span(3), afterSpan: span(4), operationIds: [] }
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
  proposal.after.table = "a"
  assert.throws(trace, /物理映射/)
  proposal.after.table = "b"
  change.afterSpan = change.beforeSpan
  assert.throws(trace, /迁移位置/)
})
