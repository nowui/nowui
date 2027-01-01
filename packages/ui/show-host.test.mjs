import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { showHost } from "./show-host.mjs"

function sample(value = null) {
  const operation = Object.freeze({})
  const query = Object.freeze({ kind: "query", operation, body: "{}", project: result => result.value })
  const life = new AbortController()
  const calls = [], writes = []
  const host = {
    query, report: assert.fail, approved: () => true,
    capture: (_, window, page) => Object.freeze({
      query, window, page, signal: life.signal, current: () => true,
      request(handle, body) {
        assert.equal(handle, operation)
        assert.equal(body, "{}")
        calls.push("read")
        return { value }
      }
    }),
    confirm(_, token) { calls.push("confirm"); return token },
    cover(_, token) { calls.push("cover"); return token },
    mask(_, token) { calls.push("mask"); return token },
    adopt(_, token, text, kind) { calls.push([text, kind]); return token }
  }
  function paint(text, confirm, live) {
    if (confirm) writes.push({ confirm, live })
    else calls.push("clear")
    return true
  }
  const attach = showHost("build", query, host)
  return { calls, writes, host, attach: owner => attach("build", owner, paint), stop: () => life.abort() }
}

test("展示挂载拒绝错查询、缺资格及缺少确认或同步遮蔽能力", () => {
  for (const key of ["query", "confirm", "cover", "mask", "adopt", "approved"]) {
    const s = sample()
    s.host[key] = key === "query" ? Object.freeze({ kind: "query" }) : undefined
    assert.equal(s.attach({}), undefined)
  }
  const s = sample()
  s.host.approved = () => false
  assert.equal(s.attach({}), undefined)
})

test("未确认覆盖时零写入，未确认采纳时只清原帧且不重发", async () => {
  for (const denied of ["cover", "adopt"]) {
    const s = sample()
    s.host[denied] = () => undefined
    const slot = s.attach({})
    slot.show()
    await turn()
    if (denied === "adopt") {
      s.writes[0].confirm()
      await turn()
      assert.equal(s.writes[0].live(), false)
      assert.deepEqual(s.calls.slice(-2), ["mask", "clear"])
    } else {
      assert.equal(s.writes.length, 0)
      assert.deepEqual(s.calls, ["read", "confirm", "mask"])
    }
    assert.equal(slot.show(), false)
  }
})

test("本地确认后仍等视图核准，重复确认与撤权后的回调均无效", async () => {
  const s = sample(), slot = s.attach({})
  assert.deepEqual(s.calls, [])
  slot.show()
  slot.show()
  await turn()
  assert.deepEqual(s.calls, ["read", "confirm", "cover"])
  s.writes[0].confirm()
  s.writes[0].confirm()
  await turn()
  assert.deepEqual(s.calls.slice(3), [["", "empty"]])
  slot.hide()
  slot.show()
  await turn()
  s.writes[1].confirm()
  s.stop()
  assert.deepEqual(s.calls.slice(-2), ["mask", "clear"])
  await turn()
  assert.equal(s.writes[1].live(), false)
  assert.equal(s.calls.filter(Array.isArray).length, 1)
})

test("换宿主先同步遮蔽，旧挂载与迟到确认不能移除新帧", async () => {
  const node = {}, a = sample(), b = sample()
  const first = a.attach(node)
  first.show()
  await turn()
  assert.equal(b.attach(node), undefined)
  first.dispose()
  assert.equal(a.calls.at(-1), "mask")
  const second = b.attach(node)
  second.show()
  await turn()
  a.writes[0].confirm()
  first.dispose()
  assert.equal(first.show(), false)
  assert.equal(a.attach(node), undefined)
  second.dispose()
  const third = a.attach(node)
  third.show()
  await turn()
  assert.equal(a.writes.length, 2)
  assert.equal(a.calls.some(Array.isArray), false)
  third.dispose()
  assert.ok(b.attach(node))
})

test("遮蔽失联仍尝试清空，清空失败或重入都不能移交节点", async () => {
  for (const failure of ["missing", "throw", "clear", "refuse"]) {
    const node = {}, s = sample("v"), other = sample()
    if (failure === "missing") s.host.mask = () => undefined
    if (failure === "throw") s.host.mask = () => { throw new Error() }
    const failures = []
    s.host.report = name => failures.push(name)
    let text, nested, clears = 0
    const attach = showHost("build", s.host.query, s.host)
    const slot = attach("build", node, (value, confirm) => {
      if (confirm) {
        text = value
        confirm()
        return true
      }
      clears++
      slot.dispose()
      nested = other.attach(node)
      if (failure === "clear") throw new Error()
      if (failure === "refuse") return false
      text = value
    })
    slot.show()
    await turn()
    assert.equal(text, "v")
    assert.deepEqual(s.calls.at(-1), ["v", "value"])
    s.stop()
    assert.equal(clears, 1)
    assert.equal(nested, undefined)
    if (failure === "missing" || failure === "throw") assert.equal(text, "")
    assert.deepEqual(failures, ["mask"])
    assert.equal(other.attach(node), undefined)
  }
})
