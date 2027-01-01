import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "./pages.mjs"
import { showList, showRead } from "./show-read.mjs"

function sample(value, capture = scope => scope, list) {
  const window = pageWindow((_, error) => { throw error })
  const instance = window.mount({})
  const query = Object.freeze(list
    ? { kind: "query", operation: Object.freeze({}), body: "{}", list }
    : { kind: "query" })
  const life = new AbortController()
  const calls = []
  let done, valid = true, effect = () => true, painted, confirm = token => token
  const read = (list ? showList : showRead)(window, instance, query, {
    query,
    capture: (origin, page) => Object.freeze(capture({
      window: origin, page, query, signal: life.signal, current: () => valid,
      read() { calls.push("read"); return value }
    })),
    confirm(token, empty) { calls.push("confirm"); return confirm(token, empty) },
    mask(token) {
      calls.push("mask")
      if (painted === token) painted = undefined
    }
  })
  function render() {
    window.commit(instance, { onShow() {
      done = read.onShow((value, token, current) => {
        calls.push("apply")
        painted = token
        return effect(value, current)
      })
    } })
  }
  render()
  return {
    calls, render, read, window, confirm(fn) { confirm = fn }, done: () => done, painted: () => painted,
    show: () => window.show(window.current(), instance),
    hide: () => window.show(window.current(), undefined),
    revoke: () => life.abort(), invalidate() { valid = false }, apply(fn) { effect = fn }
  }
}

test("同一展示期提交新回调不重发，空对象和空字符串分开确认", async () => {
  for (const [value, kind] of [[null, "empty"], ["", "value"]]) {
    const s = sample(value)
    assert.deepEqual(s.calls, [])
    s.show()
    s.render()
    s.show()
    await s.done()
    assert.equal(s.read.visible(), kind)
    s.revoke()
    assert.equal(s.read.visible(), undefined)
    assert.deepEqual(s.calls, ["read", "confirm", "apply", "mask"])
  }
  const s = sample(undefined)
  s.show()
  await assert.rejects(s.done(), TypeError)
  assert.deepEqual(s.calls, ["read"])
})

test("应用中撤权、隐藏、失效、拒绝或抛错均遮住本次部分写入", async () => {
  for (const reason of ["revoke", "hide", "invalidate", "refuse", "throw"]) {
    const s = sample("X")
    s.apply(() => {
      assert.equal(s.read.visible(), undefined)
      if (reason === "throw") throw Error("未完成")
      if (reason === "refuse") return false
      s[reason]()
      return true
    })
    s.show()
    if (reason === "throw") await assert.rejects(s.done(), /未完成/)
    else await s.done()
    assert.equal(s.read.visible(), undefined)
    assert.equal(s.painted(), undefined)
    assert.deepEqual(s.calls, ["read", "confirm", "apply", "mask"], reason)
  }
})

test("应用中离开后立即重显，旧动作的清理不遮盖新帧", async () => {
  const s = sample("X")
  s.apply(() => {
    s.hide()
    s.apply(() => true)
    s.show()
    return false
  })
  s.show()
  const first = s.done()
  await first
  assert.notEqual(s.done(), first)
  await s.done()
  assert.deepEqual(s.calls, ["read", "confirm", "apply", "mask", "read", "confirm", "apply"])
  assert.equal(s.read.visible(), "value")
  assert.ok(s.painted())
})

test("捕获期间换记录或资格已失效时零读取", async () => {
  for (const capture of [
    scope => { scope.window.rebind(scope.page); return scope },
    scope => ({ ...scope, signal: AbortSignal.abort() }),
    scope => ({ ...scope, current: () => false })
  ]) {
    const s = sample("X", capture)
    s.show()
    await s.done()
    assert.deepEqual(s.calls, [])
  }
})

test("未核用途、其他查询或错窗口不得调用", () => {
  const props = { capture: assert.fail, confirm: assert.fail, mask: assert.fail }
  for (const kind of ["command", undefined]) {
    const query = Object.freeze({ kind })
    assert.throws(() => showRead(null, null, query, { ...props, query }), TypeError)
  }
  for (const change of [scope => ({ ...scope, query: { ...scope.query } }), scope => ({ ...scope, window: {} })]) {
    const s = sample("X", change)
    assert.throws(s.show, /作用域无效/)
    assert.deepEqual(s.calls, [])
  }
})

const list = Object.freeze({ key: "id", text: "label", defaultPageSize: 2, maxItems: 3, maxLength: 1 })
const first = Object.freeze({ id: "00000000-0000-4000-8000-000000000001", label: "𠮷" })
const second = Object.freeze({ ...first, id: "00000000-0000-4000-8000-000000000002" })
const page = (rows, total = BigInt(rows.length)) => Object.freeze({ list: Object.freeze(rows), total })

test("首屏同文不同键，确认整页后才交付，撤权同步清空", async () => {
  for (const result of [page([first, second], 5n), page([])]) {
    const s = sample(result, undefined, list)
    let empty, received
    s.confirm((token, blank) => { empty = blank; return token })
    s.apply(rows => {
      received = rows
      assert.equal(s.read.onShow(assert.fail), undefined)
      return true
    })
    s.show()
    await s.done()
    assert.equal(empty, !result.list.length)
    assert.equal(s.read.visible(), empty ? "empty" : "value")
    assert.deepEqual(received, result.list.map(row => ({ key: row.id, text: row.label })))
    assert(Object.isFrozen(received) && received.every(Object.isFrozen))
    s.revoke()
    assert.equal(s.painted(), undefined)
    assert.deepEqual(s.calls, ["read", "confirm", "apply", "mask"])
  }
})

test("错序、重复、超限或列与总数不符均拒绝整页，不确认空结果", async () => {
  for (const result of [
    page([second, first]), page([first, first]), page([first], 2n), page([], -1n), page([], 0),
    page([first, second], 1n << 63n),
    page([first, second, Object.freeze({ ...first, id: "00000000-0000-4000-8000-000000000003" })]),
    ...[{ id: "bad" }, { label: null }, { label: "ab" }, { extra: 1n }]
      .map(change => page([first, Object.freeze({ ...second, ...change })]))
  ]) {
    const s = sample(result, undefined, list)
    s.show()
    await assert.rejects(s.done(), TypeError)
    assert.deepEqual(s.calls, ["read"])
    assert.equal(s.read.visible(), undefined)
  }
})

test("列表声明及交付资格不能在本次应用期间替换", async () => {
  for (const change of [{ text: list.key }, { defaultPageSize: 4 }, { maxItems: 101 }, { maxLength: 0 }, { maxLength: 4097 }]) {
    assert.throws(() => sample(null, undefined, Object.freeze({ ...list, ...change })), TypeError)
  }
  let valid = true
  const s = sample(page([first]), scope => ({ ...scope, current: () => valid }), list)
  s.apply((_, current) => {
    valid = false
    assert.equal(current(), false)
    valid = true
    return true
  })
  s.show()
  await s.done()
  assert.equal(s.painted(), undefined)
  assert.equal(s.read.visible(), undefined)
})

test("重新展示后旧确认不能替换新页或跨窗清空", async () => {
  const a = sample(page([first]), undefined, list), b = sample(page([second]), undefined, list)
  const held = Promise.withResolvers(), started = Promise.withResolvers()
  a.confirm(token => { started.resolve(token); return held.promise })
  a.show()
  const old = a.done(), token = await started.promise
  a.hide()
  a.confirm(next => next)
  a.show()
  b.show()
  await Promise.all([a.done(), b.done()])
  const latest = a.painted()
  held.resolve(token)
  assert.equal(await old, "cancelled")
  assert.ok(latest && latest !== token && latest === a.painted())
  a.revoke()
  assert.equal(a.read.visible(), undefined)
  assert.equal(b.read.visible(), "value")
})
