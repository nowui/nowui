import assert from "node:assert/strict"
import { test } from "node:test"
import { api, application, db, Field, Model, Request, Response } from "@nowui/api"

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
