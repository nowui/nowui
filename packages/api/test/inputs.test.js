import assert from "node:assert/strict"
import { test } from "node:test"
import { api, application, db, Field, lock, Model, Request, Response } from "@nowui/api"

class RecordModel extends Model({
  recordId: Field.primaryKey(),
  active: Field.boolean({ default: true }),
  count: Field.integer({ min: 0 }),
  note: Field.text({ maxLength: 2, nullable: true, default: null })
}) {}

const fields = RecordModel.fields
class List extends Request.page({ active: fields.active.optional() }) {}
class Result extends Response({ recordId: fields.recordId }) {}
class Change extends Request({
  recordId: fields.recordId,
  version: fields.version,
  count: fields.count.optional(),
  note: fields.note.optional()
}) {}
class Batch extends Request({ changes: Field.array(Change, { minItems: 1 }) }) {}

function mustNotRun() {
  assert.fail("声明和编码不得调用操作或读取 getter")
}

const list = api.query({ request: List, response: Response.page(Result), execute: mustNotRun })
const save = api.command({ request: Batch, recovery: "receipt", execute: mustNotRun })
const first = { recordId: "10000000-0000-4000-8000-000000000001", version: 9007199254740993n }
const second = { recordId: "10000000-0000-4000-8000-000000000002", version: 2n }

test("声明保留只读元数据，执行仅由 Server 负责", () => {
  assert.equal(fields.active.isOptional, false)
  assert.equal(List.fields.active.isOptional, true)
  assert.ok(Object.isFrozen(fields) && Object.isFrozen(fields.active.rule))
  assert.equal("execute" in list, false)
  assert.equal("execute" in save, false)
  assert.throws(() => db.select(Result), /NowUI Server/)
  assert.throws(() => new RecordModel(), TypeError)
})

test("省略筛选不带入模型默认值，false 不丢失，分页超预算被拒绝", () => {
  assert.equal(list.encodeInput({}), "{}")
  assert.equal(list.encodeInput({ active: false }), '{"active":false}')
  assert.throws(() => list.encodeInput({ active: undefined }), /input.active/)
  assert.throws(() => list.encodeInput({ active: null }), /input.active/)
  assert.throws(() => list.encodeInput({ pageIndex: 0 }), /input.pageIndex/)
  assert.throws(() => list.encodeInput({ pageSize: 101 }), /页长/)
  assert.throws(() => list.encodeInput({ pageIndex: 1002, pageSize: 100 }), /偏移/)
})

test("逐项编码缺项、0、null 与大版本，保持原输入", () => {
  const input = { changes: [{ ...first, count: 0 }, { ...second, note: null }] }
  assert.deepEqual(JSON.parse(save.encodeInput(input)), { changes: [
    { recordId: first.recordId, version: "9007199254740993", count: 0 },
    { recordId: second.recordId, version: "2", note: null }
  ] })
  assert.equal(input.changes[0].version, first.version)
  assert.equal("note" in input.changes[0], false)
})

test("同一键与版本可以删除，不能替代更新赋值，重复目标按键拒绝", () => {
  class Target extends Request({ recordId: fields.recordId, version: fields.version }) {}
  class Removal extends Request({ targets: Field.array(Target, { minItems: 1 }) }) {}
  const remove = api.command({ request: Removal, execute: mustNotRun })
  assert.deepEqual(JSON.parse(remove.encodeInput({ targets: [first, second] })), { targets: [
    { recordId: first.recordId, version: "9007199254740993" },
    { recordId: second.recordId, version: "2" }
  ] })
  assert.throws(() => save.encodeInput({ changes: [{ ...second, count: 0 }, first] }), /changes\[1\].*待修改/)
  assert.throws(() => remove.encodeInput({ targets: [first, { ...first, version: 1n }] }), /targets\[1\].*重复/)
  for (const target of [{ recordId: first.recordId }, { ...first, note: null }, { version: 1n }]) {
    assert.throws(() => remove.encodeInput({ targets: [target] }), /targets\[0\]/)
  }
  assert.throws(() => db.delete(RecordModel, [first]), /NowUI Server/)
})

test("参数锁只声明候选键，同一资源下仍按删除目标查重", () => {
  const parentLock = lock({ recordId: fields.recordId })
  const target = Request({
    recordId: fields.recordId, version: fields.version, parentId: Field.reference(() => RecordModel)
  })
  const request = Request({ targets: Field.array(target, { minItems: 1 }) })
  const operation = api.command({
    request,
    locks: { parents: input => mustNotRun() },
    execute(input, locked) { mustNotRun() }
  })
  const a = { ...first, parentId: first.recordId }
  const b = { ...second, parentId: first.recordId }
  assert.equal(JSON.parse(operation.encodeInput({ targets: [a, b] })).targets.length, 2)
  assert.throws(() => operation.encodeInput({ targets: [a, a] }), /targets\[1\].*重复/)
  assert.throws(() => operation.encodeInput({ targets: [first] }), /targets\[0\].parentId/)
  assert.throws(() => operation.encodeInput({ targets: [a], locked: true }), /合同外/)
  assert.throws(() => parentLock.exclusive([{ recordId: first.recordId }]), /NowUI Server/)
  assert.equal("locked" in operation, false)
  assert.equal("locks" in operation, false)
})

test("参数锁要求一个主键和一个映射，拒绝查询或带回执的命令", () => {
  for (const fieldsOfLock of [{}, { x: fields.version }, { x: fields.recordId.optional() },
    { x: fields.recordId, y: fields.recordId }, { get x() { mustNotRun() } }]) {
    assert.throws(() => lock(fieldsOfLock), TypeError)
  }
  const definition = { request: Batch, locks: { parents: mustNotRun }, execute: mustNotRun }
  assert.throws(() => api.query({ ...definition, response: Result }), TypeError)
  assert.throws(() => api.command({ ...definition, recovery: "receipt" }), TypeError)
  assert.throws(() => api.command({ ...definition, response: Result }), TypeError)
  assert.throws(() => api.command({ ...definition, get locks() { mustNotRun() } }), TypeError)
  for (const locks of [{}, { x: true }, { x: mustNotRun, y: mustNotRun }, { get x() { mustNotRun() } }]) {
    assert.throws(() => api.command({ ...definition, locks }), TypeError)
  }
})

test("带锁命令沿用本操作的错误声明，拒绝重复和框架保留码", () => {
  const definition = {
    request: Batch, locks: { parents: mustNotRun },
    execute(input, locked) { mustNotRun() }
  }
  const operation = api.command({ ...definition, errors: ["STALE_SCOPE"] })
  assert.deepEqual(operation.errors, ["STALE_SCOPE"])
  assert.deepEqual(api.command(definition).errors, [])
  assert.equal(operation.decodeOutput(""), undefined)
  for (const errors of [["A", "A"], ["bad"], ["CONFLICT"], ["INVALID_INPUT"], ["COMMIT_UNKNOWN"]]) {
    assert.throws(() => api.command({ ...definition, errors }), TypeError)
  }
})

test("判别值选择整批必填字段，分支内重复目标按原位置拒绝", () => {
  const target = { recordId: fields.recordId, version: fields.version }
  const amounts = Request({ ...target, count: fields.count })
  const notes = Request({ ...target, note: fields.note })
  const amountBatch = Request({ rows: Field.array(amounts, { minItems: 1 }) })
  const noteBatch = Request({ rows: Field.array(notes, { minItems: 1 }) })
  const edit = Field.variant("kind", { amount: amountBatch, text: noteBatch })
  const request = Request({ edit })
  const change = api.command({ request, execute: mustNotRun })
  const encode = (kind, rows) => change.encodeInput({ edit: { kind, rows } })
  const value = { ...first, count: 0 }
  const clear = { ...second, note: null }
  assert.deepEqual(JSON.parse(encode("text", [clear])), {
    edit: { kind: "text", rows: [{ ...clear, version: "2" }] }
  })
  assert.equal(JSON.parse(encode("amount", [value])).edit.rows[0].count, 0)
  assert.throws(() => encode("text", [clear, first]), /edit\.rows\[1\]\.note/)
  assert.throws(() => encode("amount", [value, clear]), /edit\.rows\[1\]/)
  assert.throws(() => encode("text", [{ ...clear, count: 0 }]), /合同外/)
  assert.throws(() => encode("missing", [clear]), /未知分支/)
  assert.throws(() => encode("text", [clear, , clear]), /空洞/)
  assert.throws(() => encode("text", []), /数组项数/)
  const repeated = [value, { ...value, version: 1n }]
  assert.throws(() => encode("amount", repeated), /edit\.rows\[1\].*重复/)

  const input = { edit: { kind: "amount", rows: repeated } }
  const read = api.query({ request, response: Result, execute: mustNotRun })
  assert.doesNotThrow(() => read.encodeInput(input))
  const create = api.command({ request, response: Result, execute: mustNotRun })
  assert.doesNotThrow(() => create.encodeInput(input))
  const nested = api.command({ request: Request({ group: Field.object(request) }), execute: mustNotRun })
  assert.doesNotThrow(() => nested.encodeInput({ group: input }))
  const ordinary = api.command({ request: Request({ group: Field.object(amountBatch) }), execute: mustNotRun })
  assert.doesNotThrow(() => ordinary.encodeInput({ group: { rows: repeated } }))
  const wider = Request({ ...target, count: fields.count, note: fields.note })
  for (const other of [
    Request({ otherRows: Field.array(notes, { minItems: 1 }) }),
    Request({ rows: Field.array(wider, { minItems: 1 }) })
  ]) {
    const edit = Field.variant("kind", { amount: amountBatch, other })
    const command = api.command({ request: Request({ edit }), execute: mustNotRun })
    assert.doesNotThrow(() => command.encodeInput(input))
  }
})

test("同名父项和子项保留原位置、缺省和显式值，累计项数封顶", () => {
  class Child extends Request({
    count: fields.count, active: fields.active.optional(), note: fields.note.optional()
  }) {}
  class Parent extends Request({ name: Field.text({ maxLength: 10 }), items: Field.array(Child) }) {}
  const create = api.command({
    request: Request({ groups: Field.array(Parent, { minItems: 1 }) }),
    response: Response({ groups: Field.array(Result) }),
    recovery: "receipt",
    execute: mustNotRun
  })
  const left = { name: "同名", items: [{ count: 0 }, { count: 3, active: false }] }
  const right = { name: "同名", items: [{ count: 5, note: null }] }
  const empty = { name: "空组", items: [] }
  assert.equal(create.recovery, "receipt")
  for (const groups of [[left, right, empty], [right, left]]) {
    assert.deepEqual(JSON.parse(create.encodeInput({ groups })), { groups })
  }
  for (const invalid of [{ name: "空组" }, { ...left, items: [{ count: 0, active: undefined }] }]) {
    assert.throws(() => create.encodeInput({ groups: [right, invalid] }), /groups\[1\]\.items/)
  }
  const batch = size => ({ groups: [{ name: "组", items: Array(size).fill({ count: 0 }) }] })
  assert.doesNotThrow(() => create.encodeInput(batch(99)))
  assert.throws(() => create.encodeInput(batch(100)), /数组项数/)
})

test("拒绝额外键、非数据属性、稀疏数组、越界和非法标量，错误保留原项位置", () => {
  for (const invalid of [
    { count: undefined }, { count: null }, { count: -1 }, { count: 2 ** 53 },
    { note: "\ud800" }, { note: "a\0" }, { note: "123" }, { extra: true },
    { recordId: "bad" }, { version: 1 }, { version: 0n }, { version: 2n ** 63n }
  ]) {
    const changes = [{ ...first, count: 1 }, { ...second, ...invalid }]
    assert.throws(() => save.encodeInput({ changes }), /input\.changes\[1\]/)
  }
  assert.doesNotThrow(() => save.encodeInput({ changes: [{ ...first, note: "😀字" }] }))
  assert.throws(() => save.encodeInput({ changes: [first] }), /待修改字段/)
  assert.throws(() => save.encodeInput({ changes: [{ ...first, count: 2 }, { ...first, note: null }] }), /重复/)
  const getter = Object.defineProperty({ ...first }, "note", { get: mustNotRun, enumerable: true })
  assert.throws(() => save.encodeInput({ changes: [getter] }), /note/)
  for (const changes of [[], new Array(2), Array(101).fill(first)]) {
    assert.throws(() => save.encodeInput({ changes }), /input.changes/)
  }
})

test("请求体预算计入 UTF-8 编码和 JSON 转义后的字节数", () => {
  class Search extends Request.page({ term: Field.text({ maxLength: 200000 }) }) {}
  const find = api.query({ request: Search, response: Response.page(Result), execute: mustNotRun })
  assert.throws(() => find.encodeInput({ term: "汉".repeat(90000) }), /256 KiB/)
  assert.throws(() => find.encodeInput({ term: "\n".repeat(140000) }), /256 KiB/)
})

test("模块导出不自动装配，完整选用保持成员顺序，拒绝重复", () => {
  const actions = api.operations([list, save])
  assert.deepEqual(application({ operations: [] }).operations, [])
  const selected = application({ operations: [actions] })
  assert.deepEqual(selected.operations[0].members, [list, save])
  assert.throws(() => api.operations([]), TypeError)
  assert.throws(() => api.operations([list, list]), TypeError)
  assert.throws(() => application({ operations: [{ ...actions }] }), TypeError)
  assert.throws(() => application({ operations: [actions, actions] }), TypeError)
})
