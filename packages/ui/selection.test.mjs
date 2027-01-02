import assert from "node:assert/strict"
import test from "node:test"
import { choiceGroup } from "./selection.mjs"

const options = [{ key: "a", label: "A" }, { key: "A", label: "A" }]

test("同名候选按原键选择，回填、禁用和过期事件不交付", () => {
  const owner = new AbortController()
  const bind = choiceGroup(false, owner.signal)
  const values = []
  const initial = { options, accessibilityLabel: "级别", value: "a", onChange: value => values.push(value) }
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
  const props = { options, accessibilityLabel: "级别", value: ["a"], onChange: assert.fail }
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

test("组名和每个选项标签都须为完整的非空白文字，失效后旧选择不能交付", () => {
  const bind = choiceGroup(false, new AbortController().signal)
  const props = { options, accessibilityLabel: "级别", value: "a", onChange: assert.fail }
  for (const label of [undefined, "", "\ufeff\u0085\u3000", "\ud800", "A\udc00"]) {
    const old = bind(props)
    assert(!bind({ ...props, options: [options[0], { key: "A", label }] }))
    assert(!old("A"))
    const current = bind(props)
    assert(!bind({ ...props, accessibilityLabel: label }))
    assert(!current("A"))
  }
  assert(bind({ ...props, options: [{ key: "a", label: "🧭" }] }))
})

test("多选整组核实后仅交付一次，保留原序，换序不算修改", () => {
  const bind = choiceGroup(true, new AbortController().signal)
  const results = []
  const change = bind({
    options, accessibilityLabel: "级别", value: [],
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
  const clear = bind({ options, accessibilityLabel: "级别", value: next, onChange: value => results.push(value) })
  assert(!clear(["A", "a"]))
  assert(clear([]))
  assert.deepEqual(results[1], [])
})
