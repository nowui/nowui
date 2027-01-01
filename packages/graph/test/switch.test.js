import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { switchEvidence } from "../dist/migration.js"

test("切换须匹配上版扩列的账本、复制方向和批量上限，不能借用回填记录", () => {
  const previousBuildId = "1".repeat(64)
  const buildId = "2".repeat(64)
  const targetDigest = "3".repeat(64)
  const structureDigest = "4".repeat(64)
  const old = { buildId: previousBuildId, releaseId: "first", targetDigest, structureDigest, migrationDigest: "5".repeat(64) }
  const report = { previousBuildId, buildId, migration: { status: "reviewRequired", blockers: [],
    previousStructureDigest: structureDigest, targetStructureDigest: structureDigest,
    basis: { ledger: old, targetDigest, verificationId: "before" } } }
  const diffBytes = Buffer.from(JSON.stringify(report))
  const copy = { applicationId: "app", moduleId: "module", modelId: "model",
    sourceFieldId: "first", targetFieldId: "last", batchSize: 3 }
  const previousExecution = { outcome: "committed", transactionId: "1", ledger: old, copy }
  const execution = { outcome: "committed", transactionId: "2", previousReleaseId: "first",
    verificationId: "after", snapshot: "snapshot", checkedAt: "time", switch: copy,
    ledger: { buildId, releaseId: "second", targetDigest, structureDigest,
      migrationDigest: createHash("sha256").update(diffBytes).digest("hex") } }
  const trace = patch => switchEvidence(report, "app", { id: "first", moduleId: "module", modelId: "model" },
    { id: "last" }, { diffBytes, execution, previousExecution, ...patch })
  assert.equal(trace().execution.outcome, "committed")
  assert.throws(() => trace({ indexAttempt: { outcome: "created" } }), /建索引尝试/)
  assert.throws(() => trace({ previousExecution: { ...previousExecution, indexOid: "1" } }), /其他步骤/)
  assert.equal(trace({ previousExecution: undefined }).execution, "unknown")
  for (const change of [{ batchSize: 2 }, { sourceFieldId: "last", targetFieldId: "first" }]) {
    assert.throws(() => trace({ execution: { ...execution, switch: { ...copy, ...change } } }), /复制关系/)
  }
  assert.throws(() => trace({ previousExecution: { ...previousExecution, ledger: { ...old, migrationDigest: buildId } } }), /账本/)
  assert.throws(() => trace({ previousExecution: { ...previousExecution, outcome: "rolledBack" } }), /扩列/)
  assert.throws(() => trace({ execution: { ...execution, switch: undefined, copy } }), /复制关系/)
})
