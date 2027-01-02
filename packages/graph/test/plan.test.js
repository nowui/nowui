import assert from "node:assert/strict"
import { test } from "node:test"
import { operation } from "../dist/operation.js"
import { childScope } from "../dist/grouped.js"

const span = (start, end = start + 1, file = "api.ts") => ({ file, start, end })
const assignment = (field, start) => ({ field, input: field, span: span(start, start + 3), inputSpan: span(start + 2) })
const fields = new Map(["primaryKey", "version", "integer", "boolean"].map(kind => [kind, { id: kind, kind }]))
const owner = { origin: { name: "Row" }, fields, currencyBindings: [] }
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

test("分组游标按根执行点核页长，每组预览单独限量", () => {
  const parent = { ...owner, key: fields.get("primaryKey") }
  const child = { ...parent, origin: { name: "Child" }, fields: new Map(fields) }
  child.fields.set("owner", { kind: "reference", references: "Row" })
  const scope = new Map([["Row", parent], ["Child", child]])
  const ref = (field, start, model = "Child") => ({ model, field, via: null, span: span(start) })
  const row = (model, start) => ({
    projection: [{ name: "id", span: span(start), field: ref("primaryKey", start + 1, model) }],
    orderBy: [{ direction: "asc", span: span(start + 2), field: ref("primaryKey", start + 3, model) }],
  })
  const sites = ["exists", "collectKeys", "inPage", "aggregateWhere", "previewWhere", "index",
    "lookupTotal", "lookupPreview", "fail", "result"]
  const check = (page, limit = 2) => operation({
    id: "query", name: "query", moduleId: "root", span: span(1), execute: span(80),
    action: {
      kind: "groupedQuery", model: "Row", childModel: "Child", ...row("Row", 10),
      key: ref("primaryKey", 2, "Row"), foreignKey: ref("owner", 3), page,
      conditions: [{ field: ref("boolean", 4), comparison: "equal", value: true, span: span(4) }],
      aggregate: { key: ref("owner", 81), sum: ref("integer", 82), countName: "count", sumName: "sum", span: span(83) },
      preview: { key: ref("owner", 84), ...row("Child", 85), limit, itemsName: "rows", hasMoreName: "more", span: span(90) },
      sites: Object.fromEntries(sites.map((name, i) => [name, span(100 + i)])), missingError: "MISSING",
    },
  }, scope)
  const page = { span: span(80), defaultPageSize: 10, maxPageSize: 20 }
  assert.deepEqual(check(page).paging, page)
  assert.equal(check({ ...page, defaultPageSize: 1, maxPageSize: 1 }).grouped.preview.limit, 2)
  assert.throws(() => check({ ...page, span: span(79) }), /执行点/)
  for (const change of [{ defaultPageSize: 0 }, { maxPageSize: 9 }, { maxPageSize: 101 }]) {
    assert.throws(() => check({ ...page, ...change }), /页长/)
  }
  for (const limit of [0, 101]) assert.throws(() => check(page, limit), /每组预览上限/)
})

test("同一次谓词内逐项核对原列，两个存在判断可以各自调用同一外部函数", () => {
  const child = { origin: { name: "Child" }, fields: new Map(fields) }
  child.fields.set("owner", { kind: "reference", references: owner.origin.name })
  const parent = { ...owner, key: fields.get("primaryKey") }
  const ref = (field, site) => ({ model: "Child", field, via: null, span: site })
  const check = (conditions, index = 0) => childScope({
    foreignKey: ref("owner", span(10 + index)), conditions,
  }, parent, child, `action.exists[${index}]`)
  const at = (a, b) => span(a, b, "predicate.ts")
  const bareBoolean = { field: ref("boolean", at(1, 5)), comparison: "equal", value: true, span: at(1, 5) }
  const positive = { field: ref("integer", at(7, 10)), comparison: "greaterThan", value: 0, span: at(7, 14) }
  for (const index of [0, 1]) assert.equal(check([bareBoolean, positive], index).conditions.length, 2)
  for (const invalid of [
    [bareBoolean, bareBoolean], [positive, bareBoolean], [{ ...bareBoolean, value: false }],
    [{ ...positive, span: at(7, 10) }], [{ ...positive, span: at(6, 14) }],
    [{ ...positive, field: ref("integer", at(7, 7)) }],
    [bareBoolean, { ...positive, span: span(7, 14), field: ref("integer", span(7, 10)) }],
  ]) assert.throws(() => check(invalid), /同一筛选函数/)
})
