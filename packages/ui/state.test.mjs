import test from "node:test"
import assert from "node:assert/strict"
import { stateSlots } from "./state.mjs"

function screen(useState) {
  const [number, set] = useState(0)
  const [checked, toggle] = useState(false)
  return { number, checked, set, toggle, captured: () => set(number + 1) }
}

test("同一段内读已捕获的值，按前值连续更新，提交后才切换显示", () => {
  const slots = stateSlots(new AbortController().signal)
  assert(slots.prepare(screen)())
  const initial = slots.current()
  for (let i = 0; i < 3; i++) initial.captured()
  assert.equal(slots.current().number, 0)
  assert(slots.prepare(screen)())
  const one = slots.current()
  assert.equal(one.number, 1)
  for (let i = 0; i < 3; i++) one.set(previous => previous + 1)
  assert.equal(slots.current().number, 1)
  assert(slots.prepare(screen)())
  assert.equal(slots.current().number, 4)
})

test("显示同文时，提交前后分别调用原动作和新动作", () => {
  const slots = stateSlots(new AbortController().signal)
  const opened = []
  function render(useState) {
    const [id, select] = useState("A")
    return { text: "查看", select, open: () => opened.push(id) }
  }
  assert(slots.prepare(render)())
  const first = slots.current()
  first.select("B")
  const commit = slots.prepare(render)
  slots.current().open()
  assert(commit())
  assert.equal(slots.current().text, first.text)
  slots.current().open()
  assert.deepEqual(opened, ["A", "B"])
})

test("已开始动作等待后保留原捕获，前值函数读取最新状态", async () => {
  const slots = stateSlots(new AbortController().signal)
  assert(slots.prepare(screen)())
  slots.current().set(1)
  assert(slots.prepare(screen)())
  const one = slots.current()
  const action = (async () => {
    await Promise.resolve()
    assert.equal(one.number, 1)
    one.set(previous => previous + 1)
  })()
  one.set(previous => previous + 1)
  one.set(previous => previous + 1)
  one.toggle(true)
  assert(slots.prepare(screen)())
  assert.equal(slots.current().number, 3)
  await action
  assert(slots.prepare(screen)())
  assert.equal(slots.current().number, 4)
  assert(slots.current().checked)
})

test("未提交或失效求值不能写入，实例与调用位置分开", () => {
  const controller = new AbortController()
  const slots = stateSlots(controller.signal)
  const other = stateSlots(new AbortController().signal)
  let leaked
  const old = slots.prepare(use => { leaked = screen(use); return leaked })
  leaked.set(assert.fail)
  assert.equal(slots.current(), undefined)
  assert(slots.prepare(screen)())
  assert(!old())
  leaked.set(assert.fail)
  const first = slots.current()
  const stale = slots.prepare(screen)
  first.set(2)
  assert(!stale())
  assert.equal(slots.current(), first)
  assert(other.prepare(screen)())
  assert.equal(other.current().number, 0)
  assert(slots.prepare(screen)())
  assert.equal(slots.current().number, 2)
  assert(slots.prepare(use => {
    const [number] = use(99)
    const [checked] = use(true)
    return { number, checked }
  })())
  assert.deepEqual(slots.current(), { number: 2, checked: false })
  const late = slots.prepare(screen)
  controller.abort()
  first.set(assert.fail)
  assert(!late())
  assert.equal(slots.current(), undefined)
  assert.equal(slots.prepare(assert.fail), undefined)
})

test("调用次数漂移、异步声明和同步重入均不能替换当前快照", () => {
  const slots = stateSlots(new AbortController().signal)
  let escaped
  assert(slots.prepare(use => { escaped = use; return screen(use) })())
  const first = slots.current()
  assert.throws(() => escaped(1))
  assert.throws(() => slots.prepare(use => use(1)))
  assert.throws(() => slots.prepare(use => { screen(use); use(1) }))
  assert.throws(() => slots.prepare(use => { use(0)[1](1) }))
  assert.throws(() => first.set(() => first.toggle(true)))
  assert.throws(() => first.set(() => slots.prepare(screen)))
  assert.throws(() => first.set(async () => 1))
  assert.equal(slots.current(), first)
  assert(slots.prepare(screen)())
  assert.equal(slots.current().number, 0)
  assert.equal(slots.current().checked, false)
})

test("更新中实例失效不写回", () => {
  const controller = new AbortController()
  const slots = stateSlots(controller.signal)
  assert(slots.prepare(screen)())
  slots.current().set(() => {
    controller.abort()
    return 1
  })
  assert.equal(slots.current(), undefined)
})
