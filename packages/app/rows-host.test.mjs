import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { rowWindow } from "../ui/rows.mjs"
import { mountRows } from "./rows-host.mjs"

function sample() {
  const writes = [], errors = []
  const target = { setData(patch, ack) { writes.push({ patch, ack }) } }
  function attach(text, ready) {
    const rows = rowWindow(1), stop = new AbortController()
    assert(rows.begin()([{ key: "a", revision: 1n }]))
    assert(rows.update(rows.bindings()[0], Object.freeze(ready ? { text } : { text, checked: false })))
    const host = {
      ready, ack: ticket => ticket, drained: () => undefined, bind: frame => frame,
      cover: page => page, report: kind => errors.push(kind)
    }
    const slot = mountRows(target, rows, 30, stop.signal, host, ready ? "text" : "text+checked")
    return slot && { ...slot, host, row: rows.bindings()[0], abort: () => stop.abort() }
  }
  return { attach, writes, errors }
}

test("固定窗口按原页就绪与原写排空恢复，任一先到均不能提前写入", async () => {
  for (const readyFirst of [true, false]) {
    const { attach, writes } = sample()
    const first = attach("a", page => page), old = first.sync()
    await turn()
    first.close()
    assert.equal(await old.done, "cancelled")
    let ready = false
    const next = attach("b", page => ready ? page : {})
    assert.equal(next.retire(), false)
    const task = next.sync()
    await turn()
    assert.equal(writes.length, 1)
    if (readyFirst) {
      ready = true
      next.ready()
      await turn()
      assert.equal(writes.length, 1)
      writes[0].ack()
    } else {
      first.host.drained = ticket => ticket
      assert(next.retire())
      await turn()
      assert.equal(writes.length, 1)
      ready = true
      next.ready()
    }
    await old.drained
    await turn()
    assert.equal(writes.length, 2)
    writes[0].ack()
    next.ready()
    assert.equal(next.revision(), 0)
    assert(!next.action(next.row)())
    writes[1].ack()
    assert.equal(await task.done, "completed")
    assert.equal(next.revision(), 1)
    assert(next.action(next.row)())
    assert(!next.action(first.row)())
  }
})

test("等不到证明时只结束当前等待，不释放未决原写，也不影响另一页", async () => {
  const { attach, writes } = sample(), other = sample()
  const first = attach("a", page => page), old = first.sync()
  let released = false
  old.drained.then(() => { released = true })
  await turn()
  first.abort()
  assert.equal(await old.done, "cancelled")
  first.host.drained = ticket => ({ ...ticket })
  const second = attach("b", page => page), waiting = second.sync()
  await turn()
  second.abort()
  assert.equal(await waiting.done, "cancelled")
  await waiting.drained
  const third = attach("c", page => page), latest = third.sync()
  const independent = other.attach("d", page => page).sync()
  await turn()
  other.writes[0].ack()
  assert.equal(await independent.done, "completed")
  assert(!third.retire())
  third.close()
  assert.equal(await latest.done, "cancelled")
  await latest.drained
  assert(!released)
  writes[0].ack()
  await old.drained
  assert.equal(writes.length, 1)
})

test("就绪核验可重入，撤销后返回原挂载也不能恢复旧窗口", async () => {
  const { attach, writes } = sample()
  let nested
  const slot = attach("a", page => {
    slot.ready()
    nested = slot.sync()
    slot.abort()
    return page
  })
  const task = slot.sync()
  assert.equal(await task.done, "cancelled")
  await task.drained
  assert.equal(nested, undefined)
  assert.equal(writes.length, 0)
})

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

test("同文换位不重写正文，行点击与整组提交仍须等新绑定确认", async () => {
  const rows = rowWindow(2), writes = []
  const order = (...keys) => assert(rows.begin()(keys.map(key => ({ key, revision: 1n }))))
  order("a", "b")
  for (const row of rows.bindings()) assert(rows.update(row, Object.freeze({ text: "同文" })))
  const target = { setData(patch, ack) { writes.push(patch); ack() } }
  const slot = mountRows(target, rows, 64, new AbortController().signal, {
    ready: page => page, cover: page => page, ack: ticket => ticket,
    bind: frame => frame, drained: assert.fail, report: assert.fail
  }, "text")
  await slot.sync().done
  const [a, b] = rows.bindings()
  const click = slot.action(a), submit = slot.action(a, b)
  assert(click() && submit())
  order("b", "a")
  const [nextB, nextA] = rows.bindings()
  const early = slot.action(nextB, nextA)
  assert(!click() && !submit() && !early())
  await slot.sync().done
  assert.equal(slot.revision(), 2)
  assert.deepEqual(writes, [{ "rows[0].text": "同文", "rows[1].text": "同文" }])
  assert.equal(nextB.identity, b.identity)
  assert.equal(nextA.identity, a.identity)
  assert(!click() && !submit() && !early() && !slot.action(a, nextB)())
  assert(slot.action(nextB)() && slot.action(nextB, nextA)())
  slot.close()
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
