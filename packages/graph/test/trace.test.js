import assert from "node:assert/strict"
import { test } from "node:test"
import { protection } from "../dist/protection.js"
import { collectRecords, execution } from "../dist/trace.js"

// 仅验证记录核对规则。合成反例不能作为数据库执行或性能证据。
const target = {
  origin: { id: "op", kind: "command" },
  batch: { minItems: 1, maxItems: 3 },
  uses: [
    { role: "write", field: { name: "title" }, path: "action.set[0]" },
    { role: "write", field: { name: "count" }, path: "action.set[1]" },
  ],
}

const rollback = {
  buildId: "build", operationId: "op", traceId: "attempt", outcome: "rolledBack",
  inputCount: 3, sqlCount: 2,
  statements: [
    { kind: "update", columns: ["count"], inputIndexes: [2, 0], matchedIndexes: [0, 2] },
    { kind: "update", columns: ["title"], inputIndexes: [1], matchedIndexes: [] },
  ],
}

test("按分组的原项核对命中和赋值，不把命中或提交未知当成已提交", () => {
  const result = execution(target, "build", rollback)
  assert.equal(result.outcome, "rolledBack")
  assert.equal(result.sqlCount, 2)
  assert.deepEqual(result.statements[0].paths, ["action.set[1]"])
  assert.deepEqual(result.statements[0].matchedIndexes, [0, 2])
  assert.equal(execution(target, "build", { ...rollback, outcome: "committed" }).reason, "incomplete-commit")
  const unknown = structuredClone(rollback)
  unknown.statements[1].matchedIndexes = [1]
  unknown.outcome = "unknown"
  assert.equal(execution(target, "build", unknown).outcome, "unknown")
  unknown.statements[1].matchedIndexes = [0]
  assert.equal(execution(target, "build", unknown).reason, "invalid-match")
})

test("记录缺失、版本错配、次数不符和同一追踪号冲突都不能据此归因", () => {
  assert.equal(execution(target, "build", undefined).reason, "trace-not-found")
  assert.equal(execution(target, "new", rollback).reason, "trace-mismatch")
  const bad = { ...rollback, sqlCount: 1 }
  assert.equal(execution(target, "build", bad).reason, "sql-count-mismatch")
  const traces = collectRecords("traceId", new Set(["attempt"]), [rollback, bad])
  assert.equal(execution(target, "build", traces.get("attempt")).reason, "conflicting-trace")
})

test("同次核对分别检查目标、物理映射、写入与存量，未执行不能断言已放行", () => {
  const model = { origin: { id: "model", table: "t" }, fields: new Map([["x", { id: "field", column: "x" }]]) }
  const item = {
    modelId: "model", table: "t", fields: { field: "x" }, newWritesProtected: true,
    existingRowsValidated: true, differences: [],
  }
  const report = {
    verificationId: "check", buildId: "build", targetDigest: "db", checkedAt: "then", snapshot: "s",
    models: [item], blockedOperations: [],
  }
  const inspect = (change, sqlCount = 0) => protection("build", "db", "check", { ...report, ...change },
    [model], { operationId: "op", sqlCount })
  assert.equal(inspect({}).admission, "unconfirmed")
  assert.equal(inspect({ verificationId: "next" }).reason, "report-mismatch")
  assert.equal(inspect({ targetDigest: "other" }).reason, "target-mismatch")
  assert.equal(inspect({ models: [{ ...item, fields: { another: "x" } }] }).reason, "column-mismatch")
  const blocked = {
    blockedOperations: ["op"],
    models: [{ ...item, existingRowsValidated: false, differences: ["存量未验证"] }],
  }
  assert.equal(inspect(blocked).admission, "blocked")
  assert.equal(inspect(blocked).models[0].newWritesProtected, true)
  assert.equal(inspect(blocked, 1).reason, "admission-conflict")
})

test("逐条读取只采用记录的条件，缺失、越界和重复都不能证明已筛选", () => {
  const query = {
    origin: { id: "op", kind: "query" },
    uses: [
      { role: "filter", path: "action.filters[0]" },
      { role: "filter", path: "action.filters[1]" },
    ],
  }
  const statement = { kind: "page", columns: [], inputIndexes: [], matchedIndexes: [] }
  const read = indexes => execution(query, "build", {
    buildId: "build", traceId: "read", operationId: "op", outcome: "read", inputCount: 1,
    sqlCount: 1, statements: [{ ...statement, conditionIndexes: indexes }],
  }).statements[0].conditions
  assert.equal(read([1]).applied[0].path, "action.filters[1]")
  assert.equal(read([1]).skipped[0].path, "action.filters[0]")
  assert.equal(read([]).skipped.length, 2)
  assert.equal(read(undefined).reason, "conditions-unrecorded")
  for (const invalid of [[1, 1], [2], [-1], ["0"], [0.5]]) {
    assert.equal(read(invalid).reason, "invalid-condition-index")
  }
})
