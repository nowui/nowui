import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "./pages.mjs"
import { stateSlots } from "./state.mjs"
import { taskSlot } from "./tasks.mjs"

test("缓存命中异步恢复，动作保留原快照，前值更新读取最新状态", async () => {
  const owner = new AbortController()
  const state = stateSlots(owner.signal)
  const render = () => state.prepare(useState => useState(0))()
  render()
  const [value, set] = state.current()
  const events = []
  const task = taskSlot(owner.signal)(async ({ wait, publish }) => {
    events.push("start")
    const delta = await wait(() => 2)
    publish(() => {
      events.push(value)
      set(before => before + delta)
    })
  })
  set(1)
  events.push("caller")
  assert.equal(await task.done, "completed")
  render()
  assert.deepEqual(events, ["start", "caller", 0])
  assert.equal(state.current()[0], 3)
})

test("记录往返时旧动作执行清理但不得发布或再调用，底层晚于等待方结束", async () => {
  const pages = pageWindow(assert.fail)
  const instance = pages.mount({})
  pages.show(pages.current(), instance)
  const late = Promise.withResolvers()
  const events = []
  const start = taskSlot(pages.current().record)
  const old = start(async ({ wait, publish }) => {
    try {
      await wait(() => late.promise)
    } catch (error) {
      events.push("catch")
      await assert.rejects(wait(assert.fail), reason => reason === error)
    } finally {
      events.push("cleanup")
      assert(!publish(assert.fail))
    }
  })
  old.drained.then(() => events.push("drained"))
  pages.rebind(pages.current())
  pages.rebind(pages.current())
  assert.equal(start(assert.fail), undefined)
  const fresh = taskSlot(pages.current().record)(({ publish }) => publish(() => events.push("fresh")))
  assert.equal(await fresh.done, "completed")
  assert.equal(await old.done, "cancelled")
  assert.deepEqual(events, ["fresh", "catch", "cleanup"])
  late.reject(new Error("late"))
  await old.drained
  assert.equal(events.at(-1), "drained")
  pages.stop()
})

test("同一动作替换不清除后继，组合等待先失败仍跟踪另一调用", async () => {
  const start = taskSlot(new AbortController().signal)
  const slow = Promise.withResolvers()
  const old = start(async ({ wait, publish }) => {
    try {
      await wait(() => slow.promise)
    } finally {
      assert(!publish(assert.fail))
    }
  })
  const failing = start(({ wait }) => Promise.all([
    wait(() => { throw new Error("failed") }),
    wait(() => slow.promise)
  ]))
  let drained = false
  failing.drained.then(() => { drained = true })
  assert.equal(await old.done, "cancelled")
  await assert.rejects(failing.done, /failed/)
  assert(!drained)
  slow.resolve()
  await Promise.all([old.drained, failing.drained])
  assert(drained)
})

test("取消监听器同步重入时只让最新动作采纳，旧句柄不能取消新任务", async () => {
  const start = taskSlot(new AbortController().signal)
  const finish = Promise.withResolvers()
  let latest
  let published = 0
  const first = start(({ wait }) => wait(signal => {
    signal.addEventListener("abort", () => {
      latest = start(async ({ wait, publish }) => {
        await wait(() => finish.promise)
        publish(() => published++)
      })
    }, { once: true })
    return finish.promise
  }))
  const middle = start(assert.fail)
  first.cancel()
  assert.equal(await first.done, "cancelled")
  assert.equal(await middle.done, "cancelled")
  finish.resolve()
  assert.equal(await latest.done, "completed")
  assert.equal(published, 1)
})
