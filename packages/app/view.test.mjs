import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "../ui/pages.mjs"
import { rowWindow } from "../ui/rows.mjs"
import { viewQueue } from "./view.mjs"
import "./rows-host.test.mjs"
import "./show-drain.test.mjs"

const text = '中🌿"\n'
const bytes = patch => Buffer.byteLength(JSON.stringify(patch))
const limit = bytes({ "rows[0].text": text })

async function setup(budget = limit) {
  const pages = pageWindow(assert.fail)
  const page = pages.mount({})
  pages.show(pages.current(), page)
  const rows = rowWindow(3)
  const order = (...keys) => assert(rows.begin()(keys.map(key => ({ key, revision: 1n }))))
  const find = key => rows.bindings().find(b => b.identity.key === key)
  const edit = (key, text, checked = false) => assert(rows.update(find(key), { text, checked }))
  order("A", "B", "C")
  for (const key of ["A", "B", "C"]) edit(key, key)
  const view = {}, sent = []
  const apply = ticket => {
    Object.assign(view, ticket.patch)
    return ticket
  }
  const host = {
    send(ticket) {
      sent.push(ticket)
      return host.write(ticket)
    },
    write: apply, fence: assert.fail, bind: frame => frame
  }
  const queue = viewQueue(page, pages.current, rows, budget, host, "text+checked")
  const scope = pages.current()
  await queue.sync(scope).done
  assert.equal(queue.confirmed(), 1)
  sent.length = 0
  return { queue, pages, scope, rows, find, edit, order, view, sent, apply, host }
}

test("同段合并后才按原行换序定位，转义和多字节计入整块预算", async () => {
  const pair = { "rows[1].text": text, "rows[1].checked": true }
  for (const budget of [bytes(pair), bytes(pair) - 1]) {
    const { queue, scope, edit, order, sent, find } = await setup(budget)
    edit("A", "临时")
    const first = queue.sync(scope)
    edit("A", text, true)
    edit("B", "第二行")
    order("B", "A", "C")
    const second = queue.sync(scope)
    assert.equal(await first.done, "cancelled")
    await second.done
    assert.equal(sent.length, budget === bytes(pair) ? 2 : 3)
    assert.deepEqual(Object.assign({}, ...sent.map(t => t.patch)), { "rows[0].text": "第二行", ...pair })
    const { frame } = sent[0]
    assert.deepEqual([frame.base, frame.revision], [1, 3])
    assert.equal(frame.list[1], find("A"))
    assert(sent.every(t => t.frame === frame && bytes(t.patch) <= budget))
    assert.equal(queue.confirmed(), 3)
  }
  const { queue, scope, edit, sent } = await setup()
  edit("A", "变")
  edit("B", text + "!")
  await assert.rejects(queue.sync(scope).done, RangeError)
  assert.equal(sent.length, 0)
})

test("受影响行与依赖它的外部动作等全部块和绑定确认，其他行仍可用", async () => {
  const { queue, scope, edit, host, find } = await setup()
  edit("A", text, true)
  const a = find("A"), c = find("C")
  const check = () => {
    assert(!queue.interactive(scope, [a]))
    assert(!queue.interactive(scope, [a, c]))
    assert(queue.interactive(scope, [c]))
  }
  host.bind = frame => {
    check()
    return { ...frame }
  }
  await queue.sync(scope).done
  check()
  assert.equal(queue.confirmed(), 1)
  host.bind = frame => frame
  await queue.sync(scope).done
  assert(queue.interactive(scope, [a, c]))
})

test("换代后停发旧块，等旧写确实排空才按当前快照恢复原值", async () => {
  const { queue, scope, pages, edit, host, sent, apply, view } = await setup()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  edit("A", text, true)
  host.write = ticket => {
    entered.resolve()
    return release.promise.then(() => apply(ticket))
  }
  const old = queue.sync(scope)
  await entered.promise
  pages.rebind(scope)
  assert.equal(await old.done, "cancelled")
  assert.equal(queue.sync(scope), undefined)
  edit("A", "A")
  host.write = apply
  host.fence = ticket => ({ ...ticket })
  await queue.sync(pages.current()).done
  assert.equal(sent.length, 1)
  host.fence = async ticket => {
    release.resolve()
    await old.drained
    assert.equal(view["rows[0].text"], text)
    return ticket
  }
  await queue.sync(pages.current()).done
  assert.equal(sent.length, 2)
  assert.equal(sent[1].frame.base, 1)
  assert.deepEqual(sent[1].patch, { "rows[0].text": "A" })
  assert.equal(view["rows[0].text"], "A")
  assert.equal(queue.confirmed(), 4)
})

test("同键同版本重插或未知回调不能推进原修订", async () => {
  const { queue, scope, rows, order, find, edit, host, sent, apply } = await setup()
  edit("A", text, true)
  const old = find("A")
  host.write = ticket => {
    assert(rows.remove(old.identity)())
    order("A", "B", "C")
    edit("A", "新")
    return apply(ticket)
  }
  await queue.sync(scope).done
  assert.notEqual(old.identity, find("A").identity)
  assert.equal(sent.length, 1)
  host.fence = ticket => ticket
  host.write = () => undefined
  await queue.sync(scope).done
  assert.equal(queue.confirmed(), 1)
  assert(!queue.interactive(scope, [old]))
})

test("窗口明确选用纯文本，缺项、换型或混入控件字段整轮拒绝", async () => {
  const pages = pageWindow(assert.fail)
  const page = pages.mount({})
  pages.show(pages.current(), page)
  const rows = rowWindow(2), sent = []
  rows.begin()([{ key: "a", revision: 1n }, { key: "b", revision: 1n }])
  function edit(i, state) { assert(rows.update(rows.bindings()[i], Object.freeze(state))) }
  const host = { send(ticket) { sent.push(ticket.patch); return ticket }, bind: frame => frame }
  const create = projection => viewQueue(page, pages.current, rows, limit, host, projection)
  assert.throws(() => create(), TypeError)
  const queue = create("text")
  edit(0, { text })
  edit(1, { text: "" })
  await queue.sync(pages.current()).done
  assert.deepEqual(sent, [{ "rows[0].text": text }, { "rows[1].text": "" }])
  sent.length = 0
  edit(0, { text: "" })
  for (const invalid of [{}, { text: false }, { text, checked: false }]) {
    edit(1, invalid)
    await assert.rejects(queue.sync(pages.current()).done, TypeError)
  }
  await assert.rejects(create("text+checked").sync(pages.current()).done, TypeError)
  assert.equal(sent.length, 0)
  assert.equal(queue.confirmed(), 1)
})
