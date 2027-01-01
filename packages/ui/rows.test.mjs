import assert from "node:assert/strict"
import test from "node:test"
import { rowWindow } from "./rows.mjs"

const a = { key: "a", revision: 1n }
const b = { key: "b", revision: 2n }
const state = Object.freeze({ selected: true, draft: "" })

test("重排和筛除保留行状态，实例、窗口与编辑修订隔离", () => {
  const list = rowWindow(2)
  const other = rowWindow(2)
  assert(list.begin()([a, b]))
  assert(other.begin()([a, b]))
  const [first] = list.bindings()
  assert(!other.update(first, state))
  assert(list.update(first, state))
  assert(!list.update(first, null))
  const [edited] = list.bindings()
  const late = list.begin()
  assert(list.begin()([b, a]))
  assert(!late([a]))
  assert(!list.update(edited, null))
  const [left, right] = list.bindings()
  assert.equal(list.read(left), undefined)
  assert.equal(list.read(right), state)
  assert(list.begin()([]))
  assert.equal(list.read(right), undefined)
  assert(list.begin()([a]))
  assert.equal(list.bindings()[0].identity, first.identity)
  assert.equal(list.read(list.bindings()[0]), state)
})

test("隔离须重新核准，删除阻断旧页，同键重插换代", () => {
  const list = rowWindow(2)
  assert(list.begin()([a]))
  const [initial] = list.bindings()
  assert(list.update(initial, state))
  const late = list.begin()
  const old = list.isolate(initial.identity)
  const restore = list.isolate(initial.identity)
  assert(!old())
  assert(!late([a]))
  assert(!list.begin()([a]))
  assert(restore())
  assert(!restore())
  assert.deepEqual(list.bindings(), [])
  assert(list.begin()([a]))
  const [active] = list.bindings()
  assert.equal(list.read(active), state)
  const insert = list.remove(active.identity)
  assert(!list.begin()([a]))
  const stale = list.begin()
  assert(insert())
  assert(!stale([a]))
  assert(list.begin()([a]))
  const [replacement] = list.bindings()
  assert.notEqual(replacement.identity, active.identity)
  assert.equal(list.read(replacement), undefined)
  assert(!list.remove(active.identity))
  assert(!list.update(active, state))
  const pending = list.begin()
  list.close()
  assert(!pending([a]))
  assert.equal(list.begin(), undefined)
  assert.equal(list.read(replacement), undefined)
})

test("重复键、旧版本及超出容量的页均不改变原窗口", () => {
  const list = rowWindow(2)
  assert(list.begin()([b]))
  const [before] = list.bindings()
  for (const entries of [[a, a], [a, { ...b, revision: 1n }], [null], [{ key: "b" }], [{ ...b, revision: 2 }]]) {
    const accept = list.begin()
    assert(!accept(entries))
    assert(!accept([a]))
    assert.equal(list.bindings()[0], before)
  }
  assert(list.begin()([{ key: "c", revision: 1n }]))
  assert(!list.begin()([a]))
})

test("读取窗口过程中失效不能恢复旧绑定", () => {
  const list = rowWindow(1)
  assert(list.begin()([a]))
  const entry = {
    get key() {
      list.close()
      return a.key
    },
    revision: a.revision
  }
  assert(!list.begin()([entry]))
  assert.deepEqual(list.bindings(), [])
})
