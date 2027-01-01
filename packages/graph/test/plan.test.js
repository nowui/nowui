import assert from "node:assert/strict"
import { test } from "node:test"
import { operation } from "../dist/operation.js"

const span = (start, end = start + 1, file = "api.ts") => ({ file, start, end })
const assignment = (field, start) => ({ field, input: field, span: span(start, start + 3), inputSpan: span(start + 2) })
const fields = new Map(["primaryKey", "version", "integer", "boolean"].map(kind => [kind, { id: kind, kind }]))
const owner = { origin: { name: "Row" }, fields }
const models = new Map([["Row", owner]])
const inspect = (action, calls = []) => operation({
  id: "action", name: "action", moduleId: "root", span: span(1), execute: span(80), action,
}, models, calls)

test("直接更新与转调更新均核对批界、键版本和不重复的实际输入", () => {
  const update = {
    kind: "command", model: "Row", items: "rows", minItems: 1, maxItems: 100, span: span(3), recovery: null,
    set: [assignment("integer", 5), assignment("boolean", 10)], key: assignment("primaryKey", 15), version: assignment("version", 20),
  }
  const service = [{ declaration: span(1, 2, "service.ts") }]
  for (const calls of [[], service]) {
    assert.equal(inspect(update, calls).batch.maxItems, 100)
    for (const change of [{ minItems: 0 }, { maxItems: 101 }, { minItems: 2, maxItems: 1 }]) {
      assert.throws(() => inspect({ ...update, ...change }, calls), /1 至 100/)
    }
    assert.throws(() => inspect({ ...update, version: update.set[0] }, calls), /主键和旧版本/)
    assert.throws(() => inspect({ ...update, set: [{ ...update.set[0], input: "version" }] }, calls), /一一对应/)
  }
  assert.throws(() => inspect({ ...update, recovery: "receipt" }, service), /回执/)
})

test("装入时拒绝改动分组页长和越界预览，不能等到生成候选再检查", () => {
  const page = { span: span(50), defaultPageSize: 20, maxPageSize: 100 }
  const query = { kind: "groupedQuery", model: "Row", childModel: "Row", page, aggregate: {} }
  for (const change of [{ defaultPageSize: 1 }, { maxPageSize: 99 }]) {
    assert.throws(() => inspect({ ...query, page: { ...page, ...change } }), /页长/)
  }
  for (const limit of [0, 101]) assert.throws(() => inspect({ ...query, preview: { limit } }), /每组预览上限/)
})
