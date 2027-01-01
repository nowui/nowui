import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "./pages.mjs"
import { protectedInput } from "./protected-input.mjs"

function setup(overrides = {}) {
  const window = pageWindow(assert.fail)
  const instance = window.mount({})
  window.show(window.current(), instance)
  const page = window.current()
  const end = new AbortController()
  const events = []
  let taken
  const host = Object.freeze({
    signal: end.signal,
    current: (owner, scope) => owner === window && scope === page,
    confirm: () => true,
    transfer(point) { events.push("transfer"); taken = point },
    consumed: point => taken === point,
    release() { events.push("release"); return true },
    ...overrides
  })
  return { input: protectedInput(window, page, host), events, window, page, end, host }
}

test("只确认本次编辑状态，重启后的同号修订不接收旧动作", async () => {
  const { input, events } = setup()
  assert.equal(await input.take(input.edit(1, "empty")), "empty")
  assert.equal(await input.take(input.edit(2, "composing")), "composing")
  assert.equal(await input.take(input.edit(3, "unknown")), "uncertain")
  assert.equal(await input.take(input.edit(5, "confirmed")), "uncertain")
  const old = input.edit(6, "confirmed")
  input.close()
  const fresh = setup()
  for (let n = 1; n <= 6; n++) fresh.input.edit(n, "confirmed")
  assert.equal(await fresh.input.take(old), "stale")
  assert.deepEqual(fresh.events, [])
  assert.deepEqual(events, ["release"])
  fresh.window.stop()
})

test("回车与点击在确认前互斥，确认中改回相同状态也要重新操作", async () => {
  const gate = Promise.withResolvers()
  let cancelled, nested
  const { input, events } = setup({
    confirm(point, signal) {
      if (point.revision !== 1) return true
      nested = input.take(point)
      cancelled = signal
      return gate.promise
    }
  })
  const first = input.edit(1, "confirmed")
  const pending = input.take(first)
  assert.equal(await nested, "busy")
  assert.equal(await input.take(first), "busy")
  input.edit(2, "empty")
  const next = input.edit(3, "confirmed")
  assert(cancelled.aborted)
  assert.equal(await pending, "changed")
  assert.equal(await input.take(first), "stale")
  assert.equal(await input.take(next), "transferred")
  gate.resolve(true)
  assert.equal(await input.take(next), "spent")
  input.close()
  assert.deepEqual(events, ["transfer", "release"])
})

test("乱序的旧事件与同值回声不打断确认，同号冲突、未知或无效修订撤下旧快照", async () => {
  for (const next of [1, 0, -1, NaN, 2 ** 54, 1.5, undefined, 2]) {
    for (const waiting of [false, true]) {
      const gate = Promise.withResolvers()
      const { input, events } = setup({ confirm: () => gate.promise })
      const old = input.edit(1, "confirmed")
      const pending = waiting && input.take(old)
      input.edit(next, next === 2 ? "unknown" : "composing")
      assert.equal(input.edit(1, "confirmed"), undefined)
      if (waiting) assert.equal(await pending, "changed")
      gate.resolve(true)
      assert.equal(await input.take(old), "stale")
      input.close()
      assert.deepEqual(events, ["release"])
    }
  }
  const { input } = setup()
  input.edit(1, "composing")
  const point = input.edit(2, "confirmed")
  const pending = input.take(point)
  input.edit(1, "composing")
  input.edit(2, "confirmed")
  assert.equal(await pending, "transferred")
})

test("隐藏、换绑、关窗和撤销同步释放，迟到确认不生效", async () => {
  for (const cause of ["hide", "rebind", "stop", "revoke"]) {
    const gate = Promise.withResolvers()
    const { input, events, window, page, end } = setup({ confirm: () => gate.promise })
    const point = input.edit(1, "confirmed")
    const pending = input.take(point)
    if (cause === "hide") {
      window.show(page)
      window.show(window.current(), page.instance)
    } else if (cause === "rebind") window.rebind(page)
    else if (cause === "stop") window.stop()
    else end.abort()
    assert.deepEqual(events, ["release"])
    assert.equal(await pending, "stale")
    gate.resolve(true)
    assert.equal(await input.take(point), "stale")
    assert.equal(input.edit(2, "confirmed"), undefined)
    input.close()
    assert.deepEqual(events, ["release"])
  }
})

test("转交中重入、失联或缺少原消费证明，不开放第二次取用", async () => {
  for (const cause of ["throw", "abort", "missing"]) {
    let nested, count = 0
    const { input, events, end } = setup({
      transfer(point) {
        count++
        nested = input.take(point)
        if (cause === "throw") throw Error()
        if (cause === "abort") end.abort()
      },
      consumed: () => false
    })
    const point = input.edit(1, "confirmed")
    assert.equal(await input.take(point), "unknown")
    assert.equal(await nested, "spent")
    assert.equal(await input.take(point), "spent")
    assert.equal(input.edit(2, "confirmed"), undefined)
    assert.equal(count, 1)
    assert.deepEqual(events, ["release"])
  }
})

test("确认失败时不转交，释放未确认时也不复用原绑定", async () => {
  const { input, window, page, host, events } = setup({
    confirm: point => point.revision > 1,
    release: () => false
  })
  assert.throws(() => protectedInput(window, page, host))
  assert.equal(await input.take(input.edit(1, "confirmed")), "unconfirmed")
  assert.deepEqual(events, [])
  assert.equal(await input.take(input.edit(2, "confirmed")), "unknown")
  assert.deepEqual(events, ["transfer"])
  assert.throws(() => protectedInput(window, page, host))
})

test("转交时立即释放，撤回后不等迟到回音，也不能重交", async () => {
  const started = Promise.withResolvers(), reply = Promise.withResolvers()
  let proofs = 0
  const { input, events, end } = setup({
    transfer() { started.resolve(); return reply.promise },
    consumed() { proofs++; return true }
  })
  const point = input.edit(1, "confirmed")
  const pending = input.take(point)
  await started.promise
  assert.deepEqual(events, ["release"])
  end.abort()
  assert.equal(await pending, "unknown")
  reply.resolve()
  assert.equal(await input.take(point), "spent")
  assert.equal(proofs, 0)
  assert.deepEqual(events, ["release"])
})
