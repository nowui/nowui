import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { rowWindow } from "../ui/rows.mjs"
import { mountRows } from "./rows-host.mjs"

function sample() {
  const writes = [], errors = []
  const target = { setData(patch, ack) { writes.push({ patch, ack }) } }
  function attach(text) {
    const rows = rowWindow(1), stop = new AbortController()
    assert(rows.begin()([{ key: "a", revision: 1n }]))
    assert(rows.update(rows.bindings()[0], Object.freeze({ text, checked: false })))
    const host = {
      ack: ticket => ticket, drained: () => undefined, bind: frame => frame,
      cover: page => page, report: kind => errors.push(kind)
    }
    const slot = mountRows(target, rows, 30, stop.signal, host, "text+checked")
    return slot && { ...slot, host, row: rows.bindings()[0], abort: () => stop.abort() }
  }
  return { attach, writes, errors }
}

test("跨挂载等原票排空，迟到回调不能确认新块，整版重同步后才恢复动作", async () => {
  const { attach, writes } = sample()
  const first = attach("a"), old = first.sync()
  await turn()
  first.abort()
  assert.equal(await old.done, "cancelled")
  const next = attach("b")
  assert.equal(next.sync(), undefined)
  next.host.drained = assert.fail
  first.host.drained = ticket => ({ ...ticket })
  assert.equal(next.retire(), false)
  first.host.drained = ticket => ticket
  assert(next.retire())
  await old.drained
  assert.equal(first.revision(), 0)
  assert.equal(next.revision(), 0)
  const task = next.sync()
  await turn()
  writes[0].ack()
  await turn()
  assert.equal(writes.length, 2)
  writes[1].ack()
  await turn()
  assert(!next.action(next.row)())
  writes[2].ack()
  await task.done
  assert.deepEqual(writes.map(w => w.patch),
    [{ "rows[0].text": "a" }, { "rows[0].text": "b" }, { "rows[0].checked": false }])
  assert.equal(next.revision(), 1)
  assert(next.action(next.row)())
  assert(!next.action(first.row)())
})

test("回调缺原票时停写，遮蔽未确认不能转交相同物理目标", async () => {
  const { attach, writes, errors } = sample()
  const first = attach("a")
  first.host.ack = ticket => ({ ...ticket })
  const task = first.sync()
  await turn()
  writes[0].ack()
  await turn()
  assert.equal(writes.length, 1)
  first.host.cover = () => undefined
  first.close()
  assert.equal(await task.done, "cancelled")
  assert.equal(first.revision(), 0)
  assert.deepEqual(errors, ["cover"])
  assert.equal(attach("b"), undefined)
})

test("动作核对中同步撤权，返回后重新遮蔽，重入不能抢占", async () => {
  const { attach, writes } = sample()
  const s = attach("a")
  let nested, covered
  s.host.cover = page => { covered = true; return page }
  s.host.bind = frame => {
    s.abort()
    nested = attach("b")
    covered = false
    return frame
  }
  const task = s.sync()
  await turn()
  writes[0].ack()
  await turn()
  writes[1].ack()
  await task.drained
  assert.equal(nested, undefined)
  assert.equal(covered, true)
  assert.equal(s.revision(), 0)
  assert(!s.action(s.row)())
  assert(attach("c"))
})
