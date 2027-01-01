import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "./pages.mjs"
import { showRead } from "./show-read.mjs"

function sample(value, capture = scope => scope) {
  const window = pageWindow((_, error) => { throw error })
  const instance = window.mount({})
  const query = Object.freeze({ kind: "query" })
  const life = new AbortController()
  const calls = []
  let done, valid = true, effect = () => true, painted
  const read = showRead(window, instance, query, {
    query,
    capture: (origin, page) => Object.freeze(capture({
      window: origin, page, query, signal: life.signal, current: () => valid,
      read() { calls.push("read"); return value }
    })),
    confirm(token) { calls.push("confirm"); return token },
    mask(token) {
      calls.push("mask")
      if (painted === token) painted = undefined
    }
  })
  function render() {
    window.commit(instance, { onShow() {
      done = read.onShow((text, token) => {
        calls.push("apply")
        painted = token
        return effect(text)
      })
    } })
  }
  render()
  return {
    calls, render, read, window, done: () => done, painted: () => painted,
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
