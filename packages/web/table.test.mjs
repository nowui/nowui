import assert from "node:assert/strict"
import test from "node:test"
import { tableWindow } from "./table.mjs"

const left = { colKey: "x", title: "同名" }
const right = { colKey: "y", title: "同名" }
const row = (key, x, y) => ({ key, cells: [{ field: "x", text: x }, { field: "y", text: y }] })
const table = {
  rowKey: "id", columns: [left, right],
  rows: [row("z", "同", "2"), row("a", "同", "1"), row("b", "", "3")]
}
const keys = page => page.map(item => item.key)

test("表格按原列先排序再分页，同值在两个方向都按原序", () => {
  const view = tableWindow(table, true)
  assert.deepEqual(keys(view.prepare(1, 2, right)()), ["a", "z"])
  const first = view.prepare(1, 2, left)()
  assert.deepEqual(keys(first), ["b", "z"])
  assert.deepEqual(first[0].texts, ["", "3"])
  assert.deepEqual(keys(view.prepare(2, 2, left)()), ["a"])
  assert.deepEqual(keys(view.prepare(1, 2, left, true)()), ["z", "a"])
  assert.deepEqual(keys(view.prepare(1, 2, right, true)()), ["b", "z"])
  assert.deepEqual(keys(view.prepare(1, 3)()), ["z", "a", "b"])
  assert.deepEqual(keys(table.rows), ["z", "a", "b"])
})

test("表格换页再回按原键保留选中，旧页和旧绑定不再生效", () => {
  const view = tableWindow(table, true)
  view.prepare(1, 2)()
  const [old] = view.bindings()
  assert(view.update(old, true))
  const late = view.prepare(1, 2, left)
  const next = view.prepare(2, 2, right)
  assert.deepEqual(keys(next()), ["b"])
  assert.equal(next(), undefined)
  assert.equal(late(), undefined)
  assert.equal(view.read(view.bindings()[0]), undefined)
  view.prepare(1, 2, right)()
  const [other, back] = view.bindings()
  assert.equal(back.identity, old.identity)
  assert.equal("revision" in back, false)
  assert.equal(view.read(back), true)
  assert.equal(view.read(other), undefined)
  assert(!view.update(old, false))
  const afterClose = view.prepare(1, 1)
  view.close()
  assert.equal(afterClose(), undefined)
  assert.deepEqual(view.bindings(), [])
})

test("表格单页不作完整集合，拒绝跨页重复键、错列和无效页", () => {
  assert.equal(tableWindow({ ...table, total: table.rows.length }), undefined)
  assert.equal(tableWindow(table, false), undefined)
  assert.equal(tableWindow({ ...table, rows: [...table.rows, table.rows[0]] }, true), undefined)
  assert.equal(tableWindow({ ...table, columns: [right, left] }, true), undefined)
  const view = tableWindow(table, true)
  assert.equal(view.prepare(1, 1, { ...left }), undefined)
  assert.equal(view.prepare(1, 1, left.title), undefined)
  assert.equal(view.prepare(1, 0), undefined)
  assert.equal(view.prepare(3, 2), undefined)
  assert.equal(tableWindow({ ...table, rows: [] }, true), undefined)
})
