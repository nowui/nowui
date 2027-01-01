import assert from "node:assert/strict"
import test from "node:test"
import { creationContract } from "../dist/candidate.js"
import { creationLimit, decodeCreation, encodeCreation } from "../dist/creation.js"

const text = { name: "label", kind: "text", maxLength: 4, optional: false, nullable: false }
const input = {
  kind: "batchCreate", name: "parents", minItems: 1, maxItems: 100, maxTotalItems: 100,
  fields: [text],
  child: {
    name: "children", minItems: 0, maxItems: 100,
    fields: [
      { name: "n", kind: "integer", min: -1, max: 1, optional: false, nullable: false },
      ...["a", "b", "c", "d"].map(name => ({ name, kind: "boolean", optional: true, nullable: true }))
    ]
  }
}
const output = { kind: "list", name: "keys", maxItems: 100, fields: [{ name: "id", kind: "uuid", nullable: false }] }
const contract = creationContract(input, output)
const encode = children => encodeCreation(contract.input, { parents: [{ label: "😀".repeat(4), children }] })
const limited = error => error === creationLimit

test("创建合同限定两层，拒绝未知字段、默认值和错误容量", () => {
  assert.deepEqual(contract, { input, output })
  for (const change of [
    { fields: [] }, { fields: [text, text] }, { fields: [{ ...text, name: "children" }] },
    { fields: [{ ...text, default: null }] }, { maxTotalItems: 101 }, { minItems: 0 },
    { child: { ...input.child, extra: true } }, { child: { ...input.child, minItems: 100 } }
  ]) assert.throws(() => creationContract({ ...input, ...change }, output))
  for (const change of [{ maxItems: 99 }, { fields: [] }, { fields: [{ ...output.fields[0], nullable: true }] }]) {
    assert.throws(() => creationContract(input, { ...output, ...change }))
  }
})

test("保留子项原顺序、缺项、空值与假值，子数组必填", () => {
  const children = [{ b: false, n: 0, a: null }, { n: -1 }]
  const result = encode(children)
  assert.equal(result.parentCount, 1)
  assert.equal(result.body, encode([{ n: 0, a: null, b: false }, { n: -1 }]).body)
  assert.deepEqual(JSON.parse(result.body).parents[0].children, children)
  assert.notEqual(result.body, encode(children.toReversed()).body)
  assert.equal(encode([]).parentCount, 1)
  assert.throws(() => encodeCreation(input, { parents: [{ label: "" }] }))
  for (const value of [null, undefined, Array(1), [{}], [{ n: 2 }], [{ n: null }], [{ n: 1, a: undefined }],
    [{ n: 1, extra: false }]]) assert.throws(() => encode(value))
  assert.throws(() => encodeCreation(input, { parents: [{ label: "😀".repeat(5), children: [] }] }))
})

test("父子共用总量、列组合和 UTF-8 字节预算", () => {
  const variants = Array.from({ length: 16 }, (_, bits) => {
    const value = { n: 0 }
    for (const [i, name] of ["a", "b", "c", "d"].entries()) if (bits & (1 << i)) value[name] = null
    return value
  })
  encode(variants.slice(0, 15))
  assert.throws(() => encode(variants), limited)
  encode(Array(99).fill({ n: 1 }))
  assert.throws(() => encode(Array(100).fill({ n: 1 })), limited)
  const large = { ...input, fields: [{ ...text, maxLength: 4096 }] }
  const parents = Array(20).fill({ label: "😀".repeat(4096), children: [] })
  assert.throws(() => encodeCreation(large, { parents }), limited)
})

test("按独立父位置核对返回的全部键，缺一读权拒绝整份", () => {
  const ids = [2, 1].map(n => "00000000-0000-4000-8000-00000000000" + n)
  const pairs = ids.map((id, index) => [index, id]).reverse()
  const body = keys => JSON.stringify({ keys: keys.map(id => ({ id })) })
  const read = (raw, assigned = pairs, allowed = () => true) =>
    decodeCreation(contract.output, raw, ids.length, assigned, allowed)
  const raw = body(ids)
  const result = read(raw)
  assert.deepEqual(result.keys.map(row => row.id), ids)
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.keys) && result.keys.every(Object.isFrozen))
  for (const missing of ids) assert.throws(() => read(raw, pairs, id => id !== missing))
  for (const invalid of [body([]), body(ids.toReversed()), body([ids[0], ids[0]]), body([null, ids[1]]),
    '{"keys":[],"keys":[]}', '{"keys":[{},{}]}']) assert.throws(() => read(invalid))
  for (const invalid of [[], [pairs[0], pairs[0]], [[0, ids[0]], [1, ids[0]]]]) {
    assert.throws(() => read(raw, invalid))
  }
})
