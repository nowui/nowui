import test from "node:test"
import assert from "node:assert/strict"
import { creation } from "../dist/creation.js"

const span = (start, end = start + 1) => ({ file: "root.ts", start, end })
function model(name, extra) {
  const key = { id: name, name: "id", kind: "primaryKey", nullable: false }
  return { origin: { name }, key, fields: new Map([[key.name, key], ...extra.map(f => [f.name, f])]) }
}
const parent = model("Parent", [{ id: "path", name: "path", kind: "text", maxLength: 36 },
  { id: "a", name: "a", kind: "text" }])
const child = model("Child", [{ id: "ref", name: "ref", kind: "reference", references: "Parent", nullable: false },
  { id: "b", name: "b", kind: "integer" }, { id: "c", name: "c", kind: "boolean" }])
const value = (field, start) => ({ field, input: field, optional: false,
  span: span(start, start + 4), inputSpan: span(start + 2, start + 4) })
const action = {
  recovery: "receipt", recoverySpan: span(1, 10), maxTotalItems: 100,
  parent: { items: "parents", key: "id", span: span(12), execute: span(30),
    minItems: 1, maxItems: 100, values: [value("a", 14)] },
  path: { prefix: "", field: "path", span: span(20, 25), keySpan: span(23, 25) },
  sites: { flatten: span(32), parentKey: span(36), childGuard: span(38) },
  child: { items: "children", key: "id", span: span(34), execute: span(60),
    minItems: 0, maxItems: 100, values: [value("b", 40), value("c", 50)] },
  foreignKey: { model: "Child", field: "ref", via: null, span: span(46) },
  result: { name: "list", span: span(65), returnSpan: span(70), maxItems: 100,
    projection: [{ name: "id", span: span(66), field: { field: "id", model: "Parent", via: null, span: span(67) } }] },
}

test("创建按父子输入分别核对容量、赋值与执行位置，派生列可在普通列之间", () => {
  const read = data => creation(data, parent, child, action.parent.execute)
  assert.equal(read(action).creation.maxTotalItems, 100)
  for (const [edit, reason] of [
    [a => a.child.values[1].input = "b", /重复使用/],
    [a => a.parent.values[0].input = a.child.items, /子项数组/],
    [a => a.maxTotalItems = 101, /合计/],
    [a => a.parent.minItems = 0, /父项/],
    [a => a.child.maxItems = 101, /合计/],
    [a => a.child.minItems = 100, /最少项数/],
    [a => a.parent.execute = a.child.execute, /依次定位/],
    [a => a.child.values[0].inputSpan = a.recoverySpan, /原项/],
    [a => a.foreignKey.span = a.child.values[0].span, /派生列/],
  ]) {
    const copy = structuredClone(action)
    edit(copy)
    assert.throws(() => read(copy), reason)
  }
})
