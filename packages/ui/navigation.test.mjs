import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "./pages.mjs"
import { taskSlot } from "./tasks.mjs"

function fixture() {
  const grant = new AbortController()
  const source = {}, action = {}, destination = {}
  const calls = [], events = []
  let allowed = true
  const window = pageWindow(assert.fail, {
    signal: grant.signal,
    authorized: t => allowed && t.source === source && t.action === action && t.destination === destination,
    displayed: (t, instance) => t.destination === destination && instance === target,
    open(ticket, observe) {
      const gate = Promise.withResolvers()
      calls.push({ ...gate, observe, proof: outcome => ({ ticket, destination, outcome, instance: target }) })
      assert(!begin())
      return gate.promise
    }
  })
  const home = window.mount({ onHide: () => events.push("hide") })
  const target = window.mount({ onShow: () => events.push("show") })
  window.show(window.current(), home)
  const origin = window.current()
  const begin = () => window.beginNavigation(origin, source, action, destination)
  return { window, calls, begin, home, origin, events, grant, deny() { allowed = false } }
}

test("受理和失联不转页也不释放原动作，跨窗或错目标不能确认", async () => {
  const a = fixture(), b = fixture()
  assert(a.begin() && b.begin())
  const [one] = a.calls, [two] = b.calls
  one.resolve(one.proof("displayed"))
  two.reject(new Error("unknown"))
  await Promise.allSettled([one.promise, two.promise])
  assert(!a.begin() && !b.begin())
  assert(!one.observe(one.proof("accepted")))
  assert(!two.observe(two.proof("unknown")))
  assert.deepEqual(a.events, [])
  assert.deepEqual(b.events, [])
  const proof = one.proof("displayed")
  assert(!two.observe(proof))
  assert(!one.observe({ ...proof, destination: {} }))
  assert(!one.observe({ ...proof, instance: b.home }))
  assert(one.observe(proof))
  assert(!one.observe(proof))
  assert.deepEqual(a.events, ["hide", "show"])
  assert(two.observe(two.proof("displayed")))
  assert.equal(b.calls.length, 1)
  assert(a.window.show(a.window.current(), a.home))
  assert(!a.begin())
})

test("取消和拒绝允许重新激活，旧确认不接管新动作", () => {
  const f = fixture()
  for (const result of ["cancelled", "rejected"]) {
    assert(f.begin())
    const call = f.calls.at(-1)
    assert(call.observe(call.proof(result)))
    assert(!call.observe(call.proof("displayed")))
  }
  assert(f.begin())
  const [first, , last] = f.calls
  assert(!first.observe(first.proof("rejected")))
  assert(!f.begin())
  assert.deepEqual(f.events, [])
  assert(last.observe(last.proof("displayed")))
})

test("原记录换绑、撤权、销毁和关窗阻断迟到转页", () => {
  for (const stop of [
    f => { f.window.rebind(f.origin); f.window.rebind(f.window.current()) },
    f => f.grant.abort(), f => f.deny(), f => f.window.dispose(f.home), f => f.window.stop()
  ]) {
    const f = fixture()
    assert(f.begin())
    stop(f)
    const [old] = f.calls
    assert(!old.observe(old.proof("displayed")))
    assert(!f.begin())
    assert(!f.events.includes("show"))
  }
})

function selection() {
  const action = {}, route = {}, results = []
  const popped = new WeakSet()
  let call
  const window = pageWindow(assert.fail, {
    signal: new AbortController().signal,
    authorized: t => t.action === action && t.destination === route,
    displayed: (t, instance) => t === call.ticket && instance === call.target,
    open(ticket, observe, back) { call = { ticket, observe, back } },
    returned: (ticket, proof) => popped.has(proof) && proof.ticket === ticket
  })
  const home = window.mount({})
  window.show(window.current(), home)

  function choose(open = true) {
    const origin = window.current()
    const source = origin.instance
    const job = taskSlot(source)(async ({ wait, publish }) => {
      const take = await wait(signal => window.waitNavigation(origin, source, action, route, signal))
      const result = take?.()
      if (result) publish(() => results.push(result))
      assert.equal(take?.(), undefined)
    })
    const { ticket, observe, back } = call
    const instance = window.mount({})
    call.target = instance
    assert(observe({ ticket, destination: route, instance, outcome: open ? "displayed" : "rejected" }))
    function finish(outcome, value) {
      const proof = Object.freeze({ ticket, source, instance, outcome, value })
      if (outcome !== "preview" && window.current().instance === instance) popped.add(proof)
      return back(proof)
    }
    return { job, instance, finish }
  }
  return { window, home, results, choose }
}

test("同一动作嵌套打开同名条目，取消预览不结算，确认退栈各自恢复一次", async () => {
  const { window, home, results, choose } = selection()
  const outer = choose(), inner = choose()
  assert(!outer.finish("confirmed", "early"))
  assert(!inner.finish("preview"))
  assert.equal(window.current().instance, inner.instance)
  assert(inner.finish("cancelled", "ignored"))
  await inner.job.drained
  assert.equal(window.current().instance, outer.instance)
  assert(outer.finish("confirmed", "chosen"))
  assert(!outer.finish("confirmed", "again"))
  await outer.job.drained
  assert.equal(window.current().instance, home)
  assert.deepEqual(results, [{ outcome: "cancelled" }, { outcome: "confirmed", value: "chosen" }])
  window.stop()
})

test("打开失败单独报告，切换目标记录、来源销毁与恢复时失效均不交付", async () => {
  const { window, choose, results } = selection()
  await choose(false).job.drained
  assert.deepEqual(results, [{ outcome: "failed" }])
  window.stop()
  for (const mode of ["target", "disposed", "rebound", "later"]) {
    const f = selection()
    const call = f.choose()
    if (mode === "target") f.window.rebind(f.window.current())
    if (mode === "disposed") f.window.dispose(f.home)
    f.window.commit(f.home, { onShow() {
      if (mode === "later") queueMicrotask(() => f.window.show(f.window.current(), call.instance))
      else f.window.rebind(f.window.current())
    } })
    call.finish("confirmed", "old")
    await call.job.drained
    assert.deepEqual(f.results, [])
    f.window.stop()
  }
})
