import assert from "node:assert/strict"
import { test } from "node:test"
import { operation } from "../dist/operation.js"

const span = (start, end = start + 1) => ({ file: "source.ts", start, end })
const ref = (model, field, start) => ({ model, field, via: null, span: span(start) })
const projection = (name, field, start) => ({ name, field, span: span(start, field.span.end) })
const match = (fieldId, start) => ({
  fieldId, input: "owner", sourceSpan: span(15), span: span(start, start + 3),
  fieldSpan: span(start), inputSpan: span(start + 2),
})

// 只核装入的声明与使用点。成员声明在范围声明之前，二者不能按先后猜测。
function fixture() {
  const owner = { id: "pk", kind: "primaryKey", modelId: "owner", nullable: false }
  const foreign = id => ({ id, kind: "reference", modelId: "edge", nullable: false,
    targetKey: { modelId: owner.modelId, fieldId: owner.id } })
  const from = foreign("a")
  const to = foreign("b")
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
  return { action, group, inspect: () => operation(query, models) }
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
