import assert from "node:assert/strict"
import { test } from "node:test"
import { commandInputs } from "../dist/candidate-command.js"
import { deleteLockScope, lockApprovalGap } from "../dist/delete-lock.js"
import { operation } from "../dist/operation.js"
import { execution } from "../dist/trace.js"

// 只模拟已解析的字段、位置和运行记录，不作为真实授权或数据库执行证据。
const span = (start, end, file = "delete.ts") => ({ file, start, end })
const ref = (model, field, span) => ({ model, field, via: null, span })
const guard = (field, start) => ({
  field, input: field, span: span(start, start + 10), inputSpan: span(start + 5, start + 10),
})
const owner = (id, name, definitions) => ({
  origin: { id, name, moduleId: "module" },
  fields: new Map(Object.entries(definitions).map(([name, kind]) => [name, {
    id: id + "/" + name, moduleId: "module", modelId: id, name, kind, nullable: false,
    ...(kind === "reference" && { targetKey: { modelId: "parent", fieldId: "parent/id" } }),
  }])),
})
const models = new Map([
  ["Parent", owner("parent", "Parent", { id: "primaryKey" })],
  ["Link", owner("link", "Link", { id: "primaryKey", version: "version", left: "reference", right: "reference" })],
])
const declaration = {
  id: "op", moduleId: "module", name: "remove", span: span(0, 5), execute: span(90, 95),
  action: {
    kind: "delete", model: "Link", items: "rows", minItems: 1, maxItems: 100,
    key: guard("id", 60), version: guard("version", 75), span: span(50, 59),
    lock: {
      id: "5d40d31c-87ac-44c1-ab3f-d3c86eb96119", name: "parentLock", slot: "parents", mode: "exclusive",
      keyName: "id", key: ref("Parent", "id", span(15, 17, "locks.ts")),
      foreignKey: ref("Link", "left", span(2, 6, "row.ts")), input: "left",
      declarationSpan: span(0, 10, "locks.ts"), callSpan: span(6, 40), itemsSpan: span(15, 20),
      inputSpan: span(24, 31), lockedSpan: span(41, 47),
    },
  },
}

test("候选外键与删除条件独立，同一目标的另一角色不能冒用本次输入", () => {
  const entry = operation(declaration, models)
  assert.deepEqual(entry.uses.map(use => use.field.id), ["link/id", "link/version"])
  assert.deepEqual(entry.lock.requirements, {
    rows: ["link", "parent"], delete: "link",
    filter: ["link/id", "link/version", "link/left", "parent/id"], join: ["link/left", "parent/id"],
  })
  assert.throws(() => commandInputs(entry, {}, {}), /带锁删除/)
  for (const change of [
    lock => lock.foreignKey.field = "right",
    lock => lock.key = ref("Link", "id", lock.key.span),
    lock => lock.key.via = "left",
    lock => lock.mode = "shared",
    lock => lock.itemsSpan = declaration.action.span,
    lock => lock.inputSpan = lock.itemsSpan,
    lock => lock.foreignKey.span = lock.key.span,
    lock => lock.lockedSpan = declaration.execute,
  ]) {
    const bad = structuredClone(declaration)
    change(bad.action.lock)
    assert.throws(() => operation(bad, models), /锁/)
  }
})

test("普通删除即使命中且已提交也不能证明获锁", () => {
  const entry = operation(declaration, models)
  const trace = {
    buildId: "b", operationId: "op", traceId: "t", outcome: "committed", inputCount: 1, sqlCount: 1,
    statements: [{ kind: "delete", columns: ["id", "version"], inputIndexes: [0], matchedIndexes: [0], rowCount: 1 }],
  }
  assert.equal(execution(entry, "b", trace).reason, "lock-evidence-unavailable")
  const ordinary = structuredClone(declaration)
  delete ordinary.action.lock
  assert.equal(execution(operation(ordinary, models), "b", trace, [0]).item.effect, "committed")
})

const command = operation(declaration, models)

test("锁批准按根操作和两端原列双向核对，不能覆盖未保护的同模型写入", () => {
  const operations = new Map([["op", command]])
  const scope = deleteLockScope(operations)
  const expected = {
    operationId: "op", lockId: declaration.action.lock.id, mode: "exclusive", modelId: "link",
    foreignKeyId: "link/left", parentModelId: "parent", parentKeyId: "parent/id",
  }
  assert.equal(lockApprovalGap(scope, [expected]), undefined)
  assert.equal(lockApprovalGap(scope, undefined), "lock-approval-missing")
  assert.equal(lockApprovalGap(scope, []), "lock-approval-missing")
  assert.equal(lockApprovalGap(scope, [{ ...expected, foreignKeyId: "link/right" }]), "lock-approval-mismatch")
  assert.equal(lockApprovalGap(scope, [expected, expected]), "lock-approval-mismatch")
  const ordinary = structuredClone(declaration)
  delete ordinary.action.lock
  operations.set("other", operation({ ...ordinary, id: "other" }, models))
  assert.throws(() => deleteLockScope(operations), /未声明共同锁.*other/)
})

function sample() {
  const check = {
    kind: "lockCheck", columns: ["id", "version", "left"], inputIndexes: [0, 1, 2],
    matchedIndexes: [0, 1, 2], rowCount: 3, parameterCount: 3, bindingElementCount: 9,
  }
  const acquire = {
    kind: "lockAcquire", columns: ["id"], inputIndexes: [], matchedIndexes: [], parameterCount: 1,
    bindingElementCount: 2, rowCount: 2, resourceInputIndexes: [[0], [1, 2]], acquiredResourceIndexes: [1, 0],
  }
  const remove = { ...structuredClone(check), kind: "delete" }
  const inspect = (items, outcome = "rolledBack", index = 0) => execution(command, "build", {
    buildId: "build", operationId: "op", traceId: "t", outcome, inputCount: 3,
    sqlCount: items.length, driverCallCount: items.length, statements: items, groupCount: items.length ? 1 : undefined,
  }, [index])
  return { check, acquire, remove, inspect }
}

test("同一父资源的两项共享获锁记录，删除按第三条的实际命中和事务终态取证", () => {
  const { check, acquire, remove, inspect } = sample()
  const stages = [check, acquire, remove]
  for (const [index, resource] of [0, 1, 1].entries()) {
    const result = inspect(stages, "committed", index)
    assert.equal(result.item.statementIndex, 2)
    assert.deepEqual(result.item.lock, { lockId: command.lock.id, checkMatched: true, resourceIndex: resource, acquired: true })
    assert.equal(result.item.effect, "committed")
    assert.deepEqual(result.statements[1].acquiredResourceIndexes, [1, 0])
  }
  remove.matchedIndexes = [1, 2]
  remove.rowCount = 2
  assert.equal(inspect(stages).item.lock.checkMatched, true)
  assert.equal(inspect(stages).item.matched, false)
  assert.equal(inspect(stages, "rolledBack", 1).item.effect, "rolledBack")
  assert.equal(inspect(stages, "committed").reason, "incomplete-commit")
  assert.equal(inspect([check, acquire]).item.kind, "not-executed")
  assert.equal(inspect([check, acquire, { ...remove, matchedIndexes: [0, 1, 2], rowCount: 3 }], "unknown").item.effect, "unknown")
  assert.equal(inspect([check, remove]).reason, "lock-stage-missing")
  assert.equal(inspect([], "rejected").item.lock.checkMatched, null)
})

test("缺失的锁证据不能由行数补齐，资源组和绑定矛盾时拒绝归因", () => {
  const { check, acquire, remove, inspect } = sample()
  for (const groups of [[[0], [0, 1, 2]], [[0], [1]], [[1, 2], [0]], [[0], [2, 1]]]) {
    assert.equal(inspect([check, { ...acquire, resourceInputIndexes: groups }]).reason, "invalid-resource-groups")
  }
  assert.equal(inspect([check, { ...acquire, acquiredResourceIndexes: [1, 1] }]).reason, "lock-acquisition-mismatch")
  assert.equal(inspect([check, { ...acquire, bindingElementCount: 3 }]).reason, "lock-binding-mismatch")
  assert.equal(inspect([check, acquire, { ...remove, columns: ["id", "version", "right"] }]).reason, "lock-row-mismatch")
  const incomplete = { ...acquire, acquiredResourceIndexes: [1], rowCount: 1 }
  assert.equal(inspect([check, incomplete]).item.lock.acquired, false)
  assert.equal(inspect([check, incomplete, remove]).reason, "lock-acquisition-incomplete")
  delete acquire.acquiredResourceIndexes
  assert.equal(inspect([check, acquire]).item.lock.acquired, null)
  assert.equal(inspect([check, acquire, remove]).reason, "lock-acquisition-unrecorded")
  check.matchedIndexes = [1]
  check.rowCount = 1
  assert.equal(inspect([check]).item.lock.checkMatched, false)
  assert.equal(inspect([check, acquire]).reason, "lock-check-incomplete")
})
