import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { sessionReads } from "./session-reads.mjs"
import { withDrain } from "./show-drain.mjs"

const ticket = () => Object.freeze({})

test("任职终止同步遮蔽，原写迟到只能排空，下一展示另取任职", async () => {
  const session = Object.freeze({ signal: new AbortController().signal })
  const reads = sessionReads(new AbortController().signal, session, () => session)
  const query = Object.freeze({ kind: "query", operation: Object.freeze({}), body: "{}", project: x => x })
  const page = {}, drain = Promise.withResolvers(), events = []
  function mount(appointment) {
    const end = new AbortController()
    const origin = Object.freeze({
      session, application: "app", domain: "domain", account: "account", appointment, signal: end.signal
    })
    const role = reads.appointment(origin, () => origin)
    const display = role.display(new AbortController().signal)
    assert.equal(display.initialRead, undefined)
    const host = {
      query, approved: owner => owner === page, report: () => {}, drained: () => drain.promise,
      capture: (_, window, page) => Object.freeze({
        origin, window, page, query, signal: page.record, current: () => true, request: async () => "text"
      }),
      confirm: (_, t) => t, cover: (_, t) => t,
      mask(_, t) { events.push("mask"); return t },
      adopt(_, t) { events.push(appointment); return t }
    }
    const attach = withDrain(display.showHost("build", query, host), host)
    const slot = attach("build", page, (value, confirm) => {
      if (confirm) page.confirm = confirm
      else events.push(value)
      return true
    })
    assert(slot.show())
    return { end, slot }
  }
  const a = mount("a"), write = ticket()
  await turn()
  const late = page.confirm
  const pending = a.slot.uncertain(write, original => events.push(original))
  a.end.abort()
  assert.deepEqual(events, ["mask", ""])
  assert(!a.slot.show())
  drain.resolve(write)
  await pending
  a.slot.dispose()
  const b = mount("b")
  await turn()
  late()
  page.confirm()
  await turn()
  assert.deepEqual(events, ["mask", "", write, "b"])
  b.slot.dispose()
})

test("只认原挂载的排空证据，错票、缺证及核验失联均不释放", async () => {
  const page = {}, writes = [], reports = []
  const attach = withDrain((_, owner) => owner === page && { dispose() {} }, {
    report: step => reports.push(step),
    drained(owner, t) {
      writes.push([owner, t])
      if (writes.length === 2) return ticket()
      if (writes.length === 3) throw new Error()
      if (writes.length === 4) return Promise.reject(new Error())
    }
  })
  assert(!attach("build", {}))
  const slot = attach("build", page)
  const first = ticket()
  const released = []
  for (const t of [first, first, {}, Object.freeze({ value: 1 }), ticket(), ticket(), ticket()]) {
    await slot.uncertain(t, proof => released.push(proof))
  }
  assert.deepEqual(reports, Array(4).fill("setData"))
  assert.equal(writes[0][0], page)
  assert.equal(writes[0][1], first)
  assert.deepEqual(released, [])
})

test("原回调先到后下一写重入，迟到排空和卸载均不释放新写", async () => {
  const first = ticket(), second = ticket(), third = ticket()
  const old = Promise.withResolvers(), late = Promise.withResolvers()
  const released = []
  let disposed = 0
  const mount = withDrain(() => ({ dispose() { disposed++ } }), {
    report() {},
    drained: (_, t) => t === first ? old.promise : t === second ? t : late.promise
  })
  const slot = mount("build", {})
  const pending = slot.uncertain(first, proof => released.push(proof))
  slot.uncertain(second, proof => released.push(proof))
  assert.equal(released[0], second)
  old.resolve(first)
  await pending
  const gone = slot.uncertain(third, proof => released.push(proof))
  slot.dispose()
  late.resolve(third)
  await gone
  assert.equal(disposed, 1)
  assert.equal(released.length, 1)
})

test("原票稍后证实也只释放一次，不凭排空产生新展示", async () => {
  const t = ticket(), calls = []
  const slot = withDrain(() => ({ show: () => calls.push("show"), dispose() {} }), {
    report() {},
    drained: async (_, original) => original
  })("build", {})
  const pending = slot.uncertain(t, proof => calls.push(proof))
  assert.equal(calls.length, 0)
  await pending
  await slot.uncertain(t, proof => calls.push(proof))
  assert.equal(calls.length, 1)
  assert.equal(calls[0], t)
})

test("报告可同步触发原回调，核验必须先绑定当时的写入", async () => {
  const original = ticket(), next = ticket()
  let physical = original, observed
  const slot = withDrain(() => ({}), {
    drained() { observed = physical },
    report() { physical = next }
  })("build", {})
  await slot.uncertain(original, assert.fail)
  assert.equal(observed, original)
})

test("换挂载时正文和清空分别核销，同步释放可重入，不报告或代确认", async () => {
  const value = ticket(), clear = ticket(), page = {}, checked = [], events = []
  const proof = Promise.withResolvers()
  const slot = withDrain(() => ({ show: () => events.push("show"), dispose() {} }), {
    report: kind => events.push(kind),
    drained(owner, t) {
      checked.push([owner, t])
      return t === value ? t : proof.promise
    }
  })("build", page)
  const release = t => events.push(t)
  let pending
  slot.handoff(value, t => {
    release(t)
    pending = slot.handoff(clear, release)
  })
  assert.equal(events[0], value)
  await slot.handoff(value, release)
  await slot.handoff(clear, release)
  assert.equal(events.length, 1)
  proof.resolve(clear)
  await pending
  assert.equal(checked.length, 2)
  assert(checked.every(([owner]) => owner === page))
  assert.equal(checked[0][1], value)
  assert.equal(checked[1][1], clear)
  assert.equal(events.length, 2)
  assert.equal(events[1], clear)
})

test("静默询证与抛错共用原票和待核写入，迟到、错票和卸载均不释放", async () => {
  const value = ticket(), clear = ticket(), wrong = ticket(), last = ticket()
  const old = Promise.withResolvers(), late = Promise.withResolvers()
  const reports = [], released = [], checked = []
  const mount = withDrain(() => ({ dispose() {} }), {
    report: kind => reports.push(kind),
    drained(_, t) {
      checked.push(t)
      if (t === value) return old.promise
      if (t === clear) return t
      if (t === last) return late.promise
      return ticket()
    }
  })
  const slot = mount("build", {}), release = t => released.push(t)
  const pending = slot.handoff(value, release)
  await slot.uncertain(clear, release)
  old.resolve(value)
  await pending
  await slot.handoff(clear, release)
  await slot.handoff({}, release)
  await slot.handoff(Object.freeze({ value: 1 }), release)
  await slot.handoff(wrong, release)
  const gone = slot.handoff(last, release)
  slot.dispose()
  await mount("build", {}).handoff(last, release)
  late.resolve(last)
  await gone
  assert.equal(checked.length, 4)
  assert.deepEqual(reports, ["setData"])
  assert.equal(released.length, 1)
  assert.equal(released[0], clear)
})
