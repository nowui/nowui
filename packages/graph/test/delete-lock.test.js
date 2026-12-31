import assert from "node:assert/strict"
import { test } from "node:test"
import { commandInputs } from "../dist/candidate-command.js"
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
