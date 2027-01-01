import assert from "node:assert/strict"
import { test } from "node:test"
import { operation } from "../dist/operation.js"
import { checkCollectionCapacities } from "../dist/collection.js"
import { deleteLockScope } from "../dist/delete-lock.js"
import { selectedWrites } from "../dist/write-sites.js"
import { execution } from "../dist/trace.js"

const span = (start, end = start + 1) => ({ file: "source.ts", start, end })
const ref = (model, field, start) => ({ model, field, via: null, span: span(start) })
const projection = (name, field, start) => ({ name, field, span: span(start, field.span.end) })
const match = (fieldId, start) => ({
  fieldId, input: "owner", sourceSpan: span(15), span: span(start, start + 3),
  fieldSpan: span(start), inputSpan: span(start + 2),
})

// 只核装入的声明与使用点。成员声明在范围声明之前，二者不能按先后猜测。
function fixture() {
  const owner = { id: "pk", name: "id", kind: "primaryKey", modelId: "owner", nullable: false }
  const foreign = (id, name) => ({ id, name, kind: "reference", modelId: "edge", nullable: false,
    targetKey: { modelId: owner.modelId, fieldId: owner.id } })
  const from = foreign("a", "from")
  const to = foreign("b", "to")
  const group = { kind: "unique", span: span(4, 12), fields: [{ field: from, span: span(5) }, { field: to, span: span(9) }] }
  const origin = name => ({ id: name, name, moduleId: "provider", span: span(1) })
  const models = new Map([
    ["owner", { origin: origin("owner"), key: owner, fields: new Map([["id", owner]]) }],
    ["edge", { origin: origin("edge"), fields: new Map([["from", from], ["to", to]]), keyGroups: [group] }],
  ])
  const action = {
    kind: "collectionQuery", scope: "scope", items: "rows", maxItems: 3, groupSpan: group.span,
    member: projection("other", ref("edge", "to", 20), 17), key: projection("id", ref("owner", "id", 24), 22),
    version: { name: "revision", field: ref("edge", "from", 28), span: span(26, 30) },
    itemsSpan: span(35), parent: match("pk", 45), one: span(49),
    onMissing: { code: "MISSING", declarationSpan: span(41), responseSpan: span(34), bindingSpan: span(43),
      testSpan: span(51), failSpan: span(53) },
    itemsBindingSpan: span(56), filter: match("a", 58),
    orderBy: { field: ref("edge", "to", 63), direction: "asc", span: span(62) },
    scopeSpan: span(67), resultSpan: span(69),
  }
  const query = { id: "read", moduleId: "provider", name: "read", span: span(40), execute: span(65), action }
  return { action, group, models, inspect: () => operation(query, models) }
}

test("整组读取按外键区分集合版本与成员，要求同一授权的完整范围且不产生写点", () => {
  const { uses, collection, batch } = fixture().inspect()
  assert.equal(batch, undefined)
  const version = uses.find(use => use.role === "collectionVersion")
  assert.deepEqual([version.resultName, version.output, version.field.id], ["scope", "revision", "a"])
  assert.equal(version.permission, undefined)
  assert.deepEqual(uses.filter(use => use.input).map(use => [use.input.sourceSpan, use.field.id]),
    [[span(15), "pk"], [span(15), "a"]])
  assert.deepEqual(collection.requirements, {
    operationId: "read", sameGrant: true, rows: ["owner"],
    collection: { foreignKeyId: "a", parentInput: "owner", memberRowWhitelistAllowed: false },
    read: ["pk", "b"], filter: ["pk", "a"], join: ["pk", "a"], order: ["b"],
    create: ["edge"], delete: ["edge"], write: ["a", "b"],
  })
})

test("整组读取拒绝借用成员位置、换输入、换角色、错序与截断", () => {
  for (const change of [
    a => {
      a.version.span = a.member.span
      a.version.field.span = a.member.field.span
    },
    a => a.filter.sourceSpan = span(16),
    a => a.filter.fieldId = "b",
    a => a.member.field.field = "from",
    a => a.orderBy.direction = "desc",
    a => a.one = a.itemsBindingSpan,
    (_, group) => group.kind = "index",
    (_, group) => group.fields.reverse(),
    (_, group) => group.fields[1].span = group.fields[0].span,
    a => a.limit = 3,
  ]) {
    const { action, group, inspect } = fixture()
    change(action, group)
    assert.throws(inspect, /整组|唯一组|父行/)
  }
})

test("整组读取的一次语句对应两处条件，父行不存在、空组和超过上限分别核对", () => {
  const target = fixture().inspect()
  const statement = {
    kind: "collection", columns: ["id", "from", "to"], conditionIndexes: [0, 1],
    inputIndexes: [], matchedIndexes: [], parameterCount: 4, bindingElementCount: 4,
  }
  const observe = (rowCount, resultCount, change = {}, extra = {}) => execution(target, "build", {
    buildId: "build", traceId: "trace", operationId: "read", verificationStatus: "checked",
    verificationId: "check", verificationAllowed: true, inputCount: 1, outcome: resultCount === undefined ? "failed" : "read",
    sqlCount: 1, driverCallCount: 1, statements: [{ ...statement, rowCount, ...change }], resultCount, ...extra,
  })
  const empty = observe(1, 0)
  assert.equal(empty.resultCount, 0)
  const [sql] = empty.statements
  assert.deepEqual(sql.paths, ["action.key", "action.version", "action.member"])
  assert.deepEqual([sql.one, sql.execute], [target.collection.one, target.origin.execute])
  assert.deepEqual(sql.conditions.applied.map(c => c.path), ["action.parent", "action.filter"])
  assert.equal(observe(3, 3).outcome, "read")
  assert.equal(observe(4).outcome, "failed")
  assert.equal(observe(4, 3).reason, "row-count-mismatch")
  assert.equal(observe(0, 0).reason, "row-count-mismatch")
  assert.equal(observe(1, 2).reason, "result-count-mismatch")
  assert.equal(observe(1, 0, { columns: ["id", "to", "from"] }).reason, "projection-mismatch")
  assert.equal(observe(1, 0, { conditionIndexes: [0] }).reason, "collection-condition-mismatch")
  assert.equal(observe(1, 0, { conditionIndexes: undefined }).statements[0].conditions.reason, "conditions-unrecorded")
  assert.equal(observe(1, 0, { bindingElementCount: 3 }).reason, "collection-binding-mismatch")
  assert.equal(observe(0).declaredError, undefined)
  const missing = { declaredError: "MISSING" }
  assert.equal(observe(0, undefined, {}, missing).declaredError, "MISSING")
  assert.equal(observe(1, undefined, {}, missing).reason, "declared-error-mismatch")
  assert.equal(observe(undefined, undefined, {}, missing).reason, "declared-error-unverified")
  assert.equal(observe(0, undefined, { conditionIndexes: undefined }, missing).reason, "declared-error-unverified")
  const denied = observe(undefined, undefined, {}, { outcome: "rejected", statements: [], driverCallCount: 0, sqlCount: 0 })
  assert.equal(denied.outcome, "rejected")
  assert.equal(denied.declaredError, undefined)
})

function saving() {
  const { models, action: read, inspect: inspectRead } = fixture()
  const child = models.get("edge")
  child.key = { id: "row", name: "id", kind: "primaryKey", nullable: false }
  child.fields.set("id", child.key)
  child.fields.set("version", { id: "rev", name: "version", kind: "version", system: true, nullable: false })
  const error = (code, declaration, start) =>
    ({ code, declarationSpan: span(declaration), testSpan: span(start), failSpan: span(start + 1) })
  const assignment = (field, input, start) =>
    ({ field, input, span: span(start, start + 3), inputSpan: span(start + 2) })
  const action = {
    kind: "collectionSave", key: read.key, version: read.version, groupSpan: read.groupSpan, maxItems: read.maxItems,
    target: projection("desired", ref("edge", "to", 32), 31),
    versionInput: { name: "revision", span: span(33) }, items: { name: "rows", span: span(34) },
    clear: { name: "clear", span: span(35) }, currentKey: projection("rowId", ref("edge", "id", 38), 37),
    currentVersion: projection("old", ref("edge", "version", 41), 40), member: projection("other", ref("edge", "to", 45), 44),
    lock: { id: "2fbca4cd-6afe-4ef9-be30-9a01d6a897b2", name: "mutex", slot: "owners", mode: "exclusive",
      keyName: "id", key: ref("owner", "id", 43), declarationSpan: span(42), callSpan: span(55, 59),
      inputSpan: span(57), lockedSpan: span(60) },
    wanted: span(61), invalid: error("INVALID_SET", 51, 62),
    parent: match("pk", 65), one: span(68), stale: error("STALE", 52, 69),
    filter: match("a", 71), orderBy: { field: ref("edge", "to", 75), direction: "asc", span: span(74) },
    list: span(76), existing: span(77), remove: span(78), add: span(79), unchanged: error("UNCHANGED", 53, 80),
    delete: { testSpan: span(82), span: span(83), key: assignment("id", "rowId", 84),
      version: assignment("version", "old", 87), execute: span(90) },
    insert: { testSpan: span(91), span: span(92), source: assignment("from", "owner", 93),
      target: assignment("to", "desired", 96) },
  }
  const root = { id: "save", name: "save", moduleId: "provider", span: span(50), execute: span(99), action }
  return { action, read, inspectRead, inspect: () => operation(root, models) }
}

test("整组保存按同一锁保护两处差集，按真实角色核对读写容量", () => {
  const { read, action, inspectRead, inspect } = saving()
  const save = inspect()
  const sites = selectedWrites([save])
  assert.deepEqual(sites.map(s => [s.stage, s.execute]), [["delete", span(90)], ["insert", span(99)]])
  assert.equal(deleteLockScope(sites).size, 1)
  assert.equal(save.lock.memberFieldId, "b")
  assert.equal(save.lock.itemsSpan, undefined)
  assert.deepEqual(save.uses.filter(u => u.localSource).map(u => u.localSource.path),
    ["action.currentKey", "action.currentVersion"])
  assert.ok(save.uses.every(u => !u.output))
  assert.deepEqual(save.save.requirements.read, ["pk", "b", "row", "rev"])
  assert.deepEqual(save.save.requirements.onInsert, { rows: ["owner"], join: ["b"], target: "desired" })
  action.maxItems = 2
  assert.throws(() => checkCollectionCapacities([inspect(), inspectRead()]), /容量/)
  read.maxItems = 2
  checkCollectionCapacities([inspect(), inspectRead()])
  action.maxItems = 3
  assert.throws(() => checkCollectionCapacities([inspectRead(), inspect()]), /容量/)
  checkCollectionCapacities([inspectRead()])
})

test("整组保存拒绝借用另一侧外键、旧键版本和错序的声明或差集", () => {
  for (const change of [
    a => a.target.field.field = "from", a => a.delete.version.input = "rowId", a => a.insert.source.input = "desired",
    a => a.lock.inputSpan = a.parent.inputSpan, a => a.clear.span = a.items.span,
    a => a.stale.code = a.invalid.code, a => a.delete.testSpan = a.insert.testSpan,
    a => a.member = projection("other", ref("edge", "to", 20), 17),
    a => a.key = projection("id", ref("owner", "id", 48), 47),
  ]) {
    const { action, inspect } = saving()
    change(action)
    assert.throws(inspect, /整组|重叠|所属/)
  }
})
