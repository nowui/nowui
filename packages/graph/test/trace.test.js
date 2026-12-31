import assert from "node:assert/strict"
import { test } from "node:test"
import { collectTraces, execution } from "../dist/trace.js"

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
  const traces = collectTraces(new Set(["attempt"]), [rollback, bad])
  assert.equal(execution(target, "build", traces.get("attempt")).reason, "conflicting-trace")
})
