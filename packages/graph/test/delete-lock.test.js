import assert from "node:assert/strict"
import { test } from "node:test"
import { assembly } from "../dist/assembly.js"
import { commandInputs } from "../dist/candidate-command.js"
import { deleteLockScope, lockApprovalGap } from "../dist/delete-lock.js"
import { operation } from "../dist/operation.js"
import { protection } from "../dist/protection.js"
import { collectRecords, execution } from "../dist/trace.js"
import { selectedWrites } from "../dist/write-sites.js"

// 只模拟已解析的字段、位置和运行记录，不作为真实授权或数据库执行证据。
const span = (start, end, file = "delete.ts") => ({ file, start, end })
const ref = (model, field, span) => ({ model, field, via: null, span })
const guard = (field, start) => ({
  field, input: field, span: span(start, start + 10), inputSpan: span(start + 5, start + 10),
})
const owner = (id, name, definitions) => ({
  origin: { id, name, moduleId: "module", table: name },
  keyGroups: [],
  fields: new Map(Object.entries(definitions).map(([name, kind]) => [name, {
    id: id + "/" + name, moduleId: "module", modelId: id, name, column: name, kind, nullable: false,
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
const entries = new Map([...models.values()].map(model => [model.origin.id, model]))
const rows = [...entries.values()].map(({ origin, fields }) => ({
  modelId: origin.id, table: origin.table, newWritesProtected: true, existingRowsValidated: true, differences: [],
  fields: Object.fromEntries([...fields.values()].map(field => [field.id, field.column])),
}))

function inspectReport(locks, root, extra = {}) {
  const report = {
    verificationId: "check", buildId: "build", targetDigest: "db", checkedAt: "then", snapshot: "s",
    models: rows, deleteLocks: [...locks.values()], blockedOperations: [], ...extra,
  }
  if (root.operationId) return protection("build", "db", "check", report, [...entries.values()], root, locks)
  return protection("build", "db", "check", report, [entries.get(root.modelId)], { root, models: entries }, locks)
}

test("从外键或父主键查删除批准时核实两端，指向同一父表的另一列不能借用", () => {
  const locks = deleteLockScope(selectedWrites([command]))
  const inspect = (modelId, fieldId, models = rows) => inspectReport(locks, { modelId, fieldId }, { models })
  assert.deepEqual(inspect("link", "link/left").deleteLocks, [...locks.values()])
  assert.deepEqual(inspect("parent", "parent/id").deleteLocks, [...locks.values()])
  assert.equal(inspect("link", "link/right").deleteLocks, undefined)
  assert.equal(inspect("link", undefined, [rows[1]]).reason, "model-not-verified")
  assert.equal(inspect("parent", "parent/id", [rows[0]]).reason, "model-not-verified")
  const changed = structuredClone(rows)
  changed[0].fields["parent/id"] = "other"
  assert.equal(inspect("link", "link/left", changed).reason, "column-mismatch")
})

function serviceDeletion(offset = 50) {
  const op = structuredClone(declaration)
  const lock = op.action.lock
  const root = (start, end) => span(offset + start, offset + end, "caller/remove.ts")
  op.id = "caller"
  op.moduleId = "consumer"
  for (const site of [op.span, lock.callSpan, lock.itemsSpan, lock.inputSpan, lock.lockedSpan]) {
    Object.assign(site, root(site.start, site.end))
  }
  op.serviceCalls = [{
    serviceId: "73b1adac-8f17-4175-89bd-2c5b6a879121", moduleId: "module", name: "removeLinks",
    call: root(55, 91), argument: root(67, 72), declaration: span(0, 11), parameter: span(12, 17),
    lock: { lockId: lock.id, slot: lock.slot, argument: root(74, 90), parameter: span(20, 25), typeSpan: span(33, 43) },
  }]
  return op
}

test("锁槽和原输入只可一次直传，根实参与提供方形参分别按源码核对", () => {
  const entry = operation(serviceDeletion(), models)
  assert.equal(entry.lock.moduleId, "module")
  assert.equal(entry.origin.moduleId, "consumer")
  assert.deepEqual(entry.lock.requirements, command.lock.requirements)
  assert.throws(() => commandInputs(entry, {}, {}), /带锁删除/)
  for (const change of [
    call => delete call.lock,
    call => call.lock = null,
    call => call.lock.lockId = call.serviceId,
    call => call.lock.slot = "other",
    call => call.lock.argument = call.argument,
    call => call.lock.parameter = call.parameter,
    call => call.lock.typeSpan = call.call,
    call => call.moduleId = "consumer",
    (call, op) => op.serviceCalls.push(call),
    (call, op) => delete op.action.lock,
    (call, op) => op.action.lock.foreignKey.span = call.argument,
    (call, op) => op.action.kind = "command",
  ]) {
    const op = serviceDeletion()
    change(op.serviceCalls[0], op)
    assert.throws(() => operation(op, models), /锁|证据/)
  }
})

test("同一把锁的直接删除与服务删除须分别批准，不能换用另一侧外键或彼此的记录", () => {
  const op = serviceDeletion()
  const through = operation(op, models)
  const operations = new Map([["op", command], [op.id, through]])
  const scope = deleteLockScope(selectedWrites(operations.values()))
  const direct = scope.get("op")
  const service = { ...direct, operationId: op.id, serviceId: op.serviceCalls[0].serviceId, providerModuleId: "module" }
  assert.deepEqual(scope.get(op.id), service)
  assert.equal(lockApprovalGap(scope, [service, direct]), undefined)
  assert.equal(lockApprovalGap(scope, [direct]), "lock-approval-missing")
  for (const change of [{ serviceId: "other" }, { providerModuleId: "consumer" }, { foreignKeyId: "link/right" }]) {
    assert.equal(lockApprovalGap(scope, [direct, { ...service, ...change }]), "lock-approval-mismatch")
  }
  assert.equal(lockApprovalGap(scope, [direct, { ...direct, operationId: op.id }]), "lock-approval-mismatch")
  assert.equal(execution(through, "build", { buildId: "build", operationId: "op" }).reason, "trace-mismatch")
  op.action.lock.foreignKey.field = op.action.lock.input = "right"
  operations.set(op.id, operation(op, models))
  assert.throws(() => deleteLockScope(selectedWrites(operations.values())), /同一外键/)
})

test("多个根可复用同一服务声明，公开导入仍须分别属于各自的根", () => {
  const op = serviceDeletion()
  const { origin, lock } = operation(op, models)
  const [call] = op.serviceCalls
  const pkg = (id, manifest) => ({ id, name: id, manifest, version: "1" })
  const data = {
    project: pkg("project", "app/package.json"), application: { id: "app", span: span(0, 3, "app/main.ts") },
    sdkVersion: "1", sdkAbi: "abi", modules: [pkg("consumer", "caller/package.json"), pkg("module", "package.json")],
    groups: [], imports: ["delete", "locks"].map((name, i) => ({
      consumerId: "consumer", providerId: "module", reexport: false, specifier: "module/" + name,
      span: span(1 + i * 20, 16 + i * 20, op.span.file), target: name + ".ts",
    })),
  }
  const index = () => assembly(data, () => {})
  const graph = index()
  graph.checkLockProvider(origin, lock, call)
  graph.registerCalls(origin, [call])
  const second = { ...serviceDeletion(200), id: "second" }
  const other = operation(second, models)
  graph.checkLockProvider(other.origin, other.lock, second.serviceCalls[0])
  graph.registerCalls(other.origin, second.serviceCalls)
  assert.deepEqual(graph.callers.get(call.serviceId).map(s => s.operation.id), ["caller", "second"])
  assert.throws(() => graph.checkLockProvider({ ...origin, span: call.declaration }, lock, call), /模块/)
  for (const name of ["module/", "module/../locks", "module/a//locks", "module/delete", "module/%2e/locks"]) {
    data.imports[1].specifier = name
    assert.throws(() => index().checkLockProvider(origin, lock, call), /公开/)
  }
})

test("集合版本按提供方、外键角色与全部已选写入口核对，执行记录不能补齐装载证据", () => {
  const locks = deleteLockScope(selectedWrites([command, operation(serviceDeletion(), models)]))
  const collection = {
    moduleId: "module", modelId: "link", foreignKeyId: "link/left", parentModelId: "parent", parentKeyId: "parent/id",
  }
  const scope = { ...collection, operationIds: ["op", "caller"], newWritesProtected: true, existingScopesValidated: true, differences: [] }
  const request = { operationId: "caller", sqlCount: 3 }
  const inspect = (change, root = request, extra) =>
    inspectReport(locks, root, { collectionVersion: { ...scope, ...change }, ...extra })
  assert.equal(inspectReport(locks, request).collectionVersion, undefined)
  const first = { verificationId: "check", collectionVersion: scope }
  const repeat = { ...first, collectionVersion: { ...scope, operationIds: ["caller", "op"] } }
  assert.equal(collectRecords("verificationId", new Set(["check"]), [first, repeat]).get("check"), first)
  const checked = inspect({ operationIds: ["caller", "op"] })
  assert.equal(checked.admission, "executed")
  assert.deepEqual(checked.deleteLocks, [locks.get("caller")])
  assert.deepEqual(checked.collectionVersion, scope)
  assert.deepEqual(inspect({}, { modelId: "parent", fieldId: "parent/id" }).collectionVersion, scope)
  assert.equal(inspect({}, { modelId: "link", fieldId: "link/right" }).collectionVersion, undefined)
  for (const wrong of [{ moduleId: "consumer" }, { modelId: "other" }, { foreignKeyId: "link/right" },
    { parentModelId: "link" }, { parentKeyId: "link/id" }]) {
    assert.equal(inspect(wrong).reason, "collection-role-mismatch")
  }
  for (const operationIds of [[], ["caller"], ["op", "op"], ["caller", "extra"], ["op", "caller", "extra"]]) {
    assert.equal(inspect({ operationIds }).reason, "collection-writers-mismatch")
  }
  assert.equal(inspect({}, request, { deleteLocks: [locks.get("caller")] }).reason, "lock-approval-missing")
  assert.equal(inspect({ newWritesProtected: undefined }).reason, "invalid-collection-evidence")
  assert.equal(inspect({ version: "1" }).reason, "invalid-collection-evidence")
  assert.equal(inspect({ differences: ["版本保护不一致"] }).reason, "inconsistent-collection-protection")
  const unsafe = { existingScopesValidated: false, differences: ["存量范围未核实"] }
  const blocked = { blockedOperations: scope.operationIds }
  const model = { modelId: "link" }
  const badParent = { ...rows[0], existingRowsValidated: false, differences: ["存量约束未核实"] }
  const badModel = { ...blocked, models: [badParent, rows[1]] }
  assert.equal(inspect({}, model, badModel).reason, "inconsistent-collection-protection")
  assert.equal(inspect({ newWritesProtected: false }, model, blocked).reason, "inconsistent-collection-protection")
  const failed = inspect({ ...unsafe, newWritesProtected: false }, model, badModel)
  assert.equal(failed.admission, "snapshot-only")
  assert.equal(failed.collectionVersion.newWritesProtected, false)
  assert.equal(inspect(unsafe).reason, "collection-admission-conflict")
  assert.equal(inspect(unsafe, request, blocked).reason, "admission-conflict")
  const denied = inspect(unsafe, { ...request, sqlCount: 0, verificationAllowed: false }, blocked)
  assert.equal(denied.admission, "blocked")
  assert.equal(denied.collectionVersion.existingScopesValidated, false)
  assert.equal(denied.models.every(model => model.existingRowsValidated), true)

  // 整组读依赖相同的集合版本，但不能列入写入口或取得任一删除操作的锁批准。
  const { operationIds } = scope
  const read = { operationId: "list", sqlCount: 1, collection }
  const result = inspect({}, read)
  assert.deepEqual(result.collectionVersion.operationIds, operationIds)
  assert.equal(result.deleteLocks, undefined)
  assert.equal(inspectReport(locks, read).reason, "collection-evidence-missing")
  const reverse = { ...read, collection: { ...collection, foreignKeyId: "link/right" } }
  assert.equal(inspect({}, reverse).reason, "collection-role-mismatch")
  assert.equal(inspect({ operationIds: [...operationIds, "list"] }, read).reason, "collection-writers-mismatch")
  assert.equal(inspect(unsafe, read, blocked).reason, "collection-admission-conflict")
  const suspended = { blockedOperations: [...operationIds, "list"] }
  assert.equal(inspect(unsafe, read, suspended).reason, "admission-conflict")
  assert.equal(inspect(unsafe, { ...read, sqlCount: 0 }, suspended).admission, "blocked")
})

test("锁批准按根操作和两端原列双向核对，不能覆盖未保护的同模型写入", () => {
  const operations = new Map([["op", command]])
  const scope = deleteLockScope(selectedWrites(operations.values()))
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
  assert.throws(() => deleteLockScope(selectedWrites(operations.values())), /未声明共同锁.*other/)
})

test("按实际目标查主子创建和各更新分支，保护核对不能漏过子项或跨包写入", () => {
  const parent = models.get("Parent").origin
  const child = models.get("Link").origin
  const origin = { ...command.origin, id: "add", model: parent, kind: "create" }
  const create = {
    origin, creation: {
      parent: { model: parent, span: span(10, 15), execute: span(20, 25) },
      child: { model: child, span: span(30, 35), execute: span(40, 45) },
    },
  }
  const branches = ["first", "second"].map((name, index) => ({
    name, index, batch: { span: span(50, 55) }, execute: span(70 + index * 10, 75 + index * 10),
  }))
  const variant = { origin: { ...command.origin, id: "change", kind: "variantCommand" }, variant: { branches } }
  const serviceCalls = [{ moduleId: child.moduleId }]
  const update = { origin: { ...command.origin, id: "edit", moduleId: "caller", kind: "command" },
    batch: command.batch, serviceCalls }
  const sites = selectedWrites([create, { origin: { kind: "query" } }, variant, update, command])
  assert.deepEqual(sites.map(s => [s.model.id, s.stage, s.execute.start]), [
    ["parent", "insertParent", 20], ["link", "insertChild", 40], ["link", "update", 70],
    ["link", "update", 80], ["link", "update", 90], ["link", "delete", 90],
  ])
  assert.deepEqual(sites.slice(2, 4).map(s => s.branch.name), ["first", "second"])
  assert.equal(sites[4].serviceCalls, serviceCalls)
  assert.throws(() => deleteLockScope(sites), /未声明共同锁.*add.*40/)
  assert.throws(() => deleteLockScope(selectedWrites([command, update])), /未声明共同锁.*edit/)
  assert.throws(() => deleteLockScope(selectedWrites([variant, command])), /未声明共同锁.*change.*70/)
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

test("整组保存按根和目标成员列独立核准，不借用同锁的删除批准", () => {
  const locks = deleteLockScope(selectedWrites([command]))
  const direct = locks.get("op")
  const save = { operationId: "save", lockId: direct.lockId, memberFieldId: "link/right" }
  locks.set("save", { ...direct, ...save })
  const version = {
    moduleId: "module", modelId: "link", foreignKeyId: "link/left", parentModelId: "parent", parentKeyId: "parent/id",
    operationIds: ["op", "save"], newWritesProtected: true, existingScopesValidated: true, differences: [], save,
  }
  const inspect = (collectionVersion, deleteLocks = [direct]) =>
    inspectReport(locks, { modelId: "link" }, { collectionVersion, deleteLocks })
  const snapshot = inspect(version)
  assert.equal(snapshot.admission, "snapshot-only")
  assert.deepEqual(snapshot.deleteLocks, [direct])
  assert.deepEqual(snapshot.collectionVersion.save, save)
  assert.equal(inspect(undefined).reason, "collection-evidence-missing")
  assert.equal(inspect({ ...version, save: undefined }).reason, "collection-save-missing")
  assert.equal(inspect({ ...version, operationIds: ["op", "save", "save"] }).reason, "collection-writers-mismatch")
  for (const wrong of [null, { ...save, memberFieldId: "link/left" }, { ...save, operationId: "op" }, { ...save, lockId: "other" }]) {
    assert.equal(inspect({ ...version, save: wrong }).reason, "collection-save-mismatch")
  }
  assert.equal(inspect(version, [direct, save]).reason, "lock-approval-mismatch")
  locks.delete("op")
  assert.deepEqual(inspect({ ...version, operationIds: ["save"] }, []).collectionVersion.save, save)
})
