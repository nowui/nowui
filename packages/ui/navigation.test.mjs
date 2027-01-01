import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "./pages.mjs"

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
