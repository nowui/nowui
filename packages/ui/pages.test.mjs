import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "./pages.mjs"

test("首次展示不等初始化结束，重渲染只更新回调，真正离开和返回各一次", async () => {
  const window = pageWindow(assert.fail)
  const log = []
  const gate = Promise.withResolvers()
  const instance = window.mount({ onShow: assert.fail })
  const hooks = {
    async onLoad() {
      log.push("load")
      await gate.promise
      log.push("continued")
    },
    onShow() { log.push("show") }
  }
  window.commit(instance, hooks)
  hooks.onShow = assert.fail
  assert.deepEqual(log, [])
  const empty = window.current()
  assert(window.show(empty, instance))
  const first = window.current()
  assert.deepEqual(log, ["load", "show"])
  window.commit(instance, {
    onShow() { log.push("return") },
    onHide() { log.push("hide") },
    onDispose() { log.push("dispose") }
  })
  assert(!window.show(first, instance))
  assert.equal(window.current(), first)
  gate.resolve()
  await gate.promise
  assert(window.show(first, undefined))
  assert(first.display.aborted && first.record.aborted && !instance.aborted)
  assert(!window.show(empty, instance))
  assert(window.show(window.current(), instance))
  assert(!window.show(first, undefined))
  assert(window.dispose(instance))
  assert(!window.dispose(instance))
  assert(instance.aborted)
  assert.deepEqual(log, ["load", "show", "continued", "hide", "return", "hide", "dispose"])
})

test("记录换绑不重启展示期，离开后返回不恢复原任务", () => {
  const window = pageWindow(assert.fail)
  const other = pageWindow(assert.fail)
  let shows = 0
  const first = window.mount({ onShow() { shows++ } })
  const second = window.mount({})
  assert(!other.show(other.current(), first))
  assert(window.show(window.current(), first))
  const a = window.current()
  assert(window.rebind(a))
  const b = window.current()
  assert(window.rebind(b))
  const back = window.current()
  assert(a.record.aborted && b.record.aborted && !back.record.aborted)
  assert(!window.rebind(a))
  assert.equal(back.display, a.display)
  assert.equal(shows, 1)
  assert(window.show(back, second))
  assert(window.show(window.current(), first))
  assert.equal(shows, 2)
  assert(back.record.aborted && back.display.aborted && !first.aborted)
  assert(!window.show(back, second))
  other.stop()
  assert(!window.current().display.aborted)
  window.stop()
  assert(first.aborted && second.aborted)
  assert(!window.commit(first, {}))
  assert(!window.mount({}))
})

test("展示任务中止时同步销毁，先收尾原期再清理一次", () => {
  const window = pageWindow(assert.fail)
  const log = []
  const instance = window.mount({
    onHide() { log.push("hide") },
    onDispose() { log.push("dispose") }
  })
  window.show(window.current(), instance)
  const view = window.current()
  view.display.addEventListener("abort", () => window.dispose(instance))
  assert(window.show(view, undefined))
  window.stop()
  assert.deepEqual(log, ["hide", "dispose"])
})

test("初始化中销毁不再调用显示回调，异步失败仅向宿主报告一次", async () => {
  const failures = []
  const window = pageWindow(name => failures.push(name))
  const instance = window.mount({
    onLoad() { window.dispose(instance) },
    onShow: assert.fail,
    async onDispose() { throw new Error() }
  })
  window.show(window.current(), instance)
  await Promise.resolve()
  assert.deepEqual(failures, ["onDispose"])
})

test("预览取消保留本期，关停先撤销所有实例的任务资格", () => {
  const log = []
  const window = pageWindow(assert.fail)
  const first = window.mount({ onDispose() { log.push(second.aborted) } })
  const second = window.mount({ onHide() { log.push(first.aborted) } })
  window.show(window.current(), second)
  const view = window.current()
  // 宿主只将明确完成的转场提交给协调器。
  const finishGesture = completed => completed && window.show(view, first)
  assert(!finishGesture(false))
  assert.equal(window.current(), view)
  assert(!view.display.aborted)
  window.stop()
  window.stop()
  assert(!finishGesture(true))
  assert(view.record.aborted)
  assert.deepEqual(log, [true, true])
})
