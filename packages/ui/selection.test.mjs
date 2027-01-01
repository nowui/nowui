import assert from "node:assert/strict"
import test from "node:test"
import { choiceGroup } from "./selection.mjs"

const options = [{ key: "a", label: "A" }, { key: "A", label: "A" }]

test("同名候选按原键选择，回填、禁用和过期事件不交付", () => {
  const owner = new AbortController()
  const bind = choiceGroup(false, owner.signal)
  const values = []
  const initial = { options, value: "a", onChange: value => values.push(value) }
  const stale = bind(initial)
  const disabled = bind({ ...initial, disabled: true })
  assert(!disabled("A"))
  const change = bind({ ...initial, value: "A" })
  assert(!stale("A"))
  assert(!change("A"))
  assert(!change(["a"]))
  assert(!change(null))
  assert.deepEqual(values, [])
  assert(change("a"))
  assert.deepEqual(values, ["a"])
  const pending = bind(initial)
  owner.abort()
  assert(!pending("A"))
})

test("重复或缺失候选和非法初值不能产生可用绑定，空目录不补首项", () => {
  const { signal } = new AbortController()
  const one = choiceGroup(false, signal)
  const many = choiceGroup(true, signal)
  const props = { options, value: ["a"], onChange: assert.fail }
  const previous = many(props)
  assert(!many({ ...props, options: [...options, options[0]] }))
  assert(!previous([]))
  assert(!many({ ...props, field: {} }))
  assert(!many({ ...props, checked: false }))
  assert(!many({ ...props, defaultValue: [] }))
  assert(!many({ ...props, value: ["a", "a"] }))
  assert(!many({ ...props, value: ["missing"] }))
  assert(!one({ ...props, options: [], value: "a" }))
  assert(!one({ ...props, value: null }))
  const empty = many({ ...props, options: [], value: [] })
  assert(!empty([]))
  assert(!empty(["a"]))
})

test("多选整组核实后仅交付一次，保留原序，换序不算修改", () => {
  const bind = choiceGroup(true, new AbortController().signal)
  const results = []
  const change = bind({
    options, value: [],
    onChange(value) {
      results.push(value)
      assert(!change(["a"]))
    }
  })
  for (const invalid of [["a", "a"], ["a", "missing"], ["a", null], Array(2), "a", null]) {
    assert(!change(invalid))
  }
  assert.deepEqual(results, [])
  const next = ["A", "a"]
  assert(change(next))
  next.reverse()
  assert.deepEqual(results, [["A", "a"]])
  assert(Object.isFrozen(results[0]))
  const clear = bind({ options, value: next, onChange: value => results.push(value) })
  assert(!clear(["A", "a"]))
  assert(clear([]))
  assert.deepEqual(results[1], [])
})
