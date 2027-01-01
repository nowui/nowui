import assert from "node:assert/strict"
import test from "node:test"
import { withDrain } from "./show-drain.mjs"

const ticket = () => Object.freeze({})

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
