import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "../ui/pages.mjs"
import { refreshControl } from "./refresh.mjs"

test("拉动前后须同一滚动所有者且位于起点，取消与重绑不触发刷新", () => {
  const owner = {}, nested = {}
  let edge = false
  const bind = refreshControl(new AbortController().signal)
  const pull = bind(owner, () => {
    assert(!pull(owner))
    return edge
  }, assert.fail)
  assert(!pull(owner))
  edge = true
  assert(!pull(nested))
  const cancel = pull(owner)
  assert(!pull(owner))
  assert(!cancel(owner, false))
  assert(!cancel(owner, true))
  assert(!pull(owner)(nested, true))
  const moved = pull(owner)
  edge = false
  assert(!moved(owner, true))
  edge = true
  const stale = pull(owner)
  bind(owner, () => true, assert.fail)
  assert(!stale(owner, true))
  assert(!pull(owner))
})

test("确认只发起一次，取消等待后仍等实际结算，展示结束不采纳迟到结果", async () => {
  const pages = pageWindow(assert.fail)
  pages.show(pages.current(), pages.mount({}))
  const bind = refreshControl(pages.current().display)
  const owner = {}
  const calls = []
  const pull = bind(owner, () => true, async ({ wait, publish }) => {
    const value = await wait(() => {
      const call = Promise.withResolvers()
      calls.push(call)
      assert(!pull(owner))
      return call.promise
    })
    publish(() => assert.equal(value, 1))
  })
  const finish = pull(owner)
  const first = finish(owner, true)
  assert(!finish(owner, true))
  first.cancel()
  assert.equal(await first.done, "cancelled")
  assert(!pull(owner))
  calls[0].resolve(0)
  await first.drained
  const second = pull(owner)(owner, true)
  calls[1].resolve(1)
  assert.equal(await second.done, "completed")
  await second.drained
  const third = pull(owner)(owner, true)
  pages.show(pages.current(), undefined)
  assert.equal(await third.done, "cancelled")
  assert(!pull(owner))
  calls[2].resolve(2)
  await third.drained
  assert.equal(calls.length, 3)
  pages.stop()
})
