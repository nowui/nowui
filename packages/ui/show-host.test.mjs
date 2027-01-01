import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { showHost } from "./show-host.mjs"

function sample(value = null, list) {
  const operation = Object.freeze({})
  const query = Object.freeze(list
    ? { kind: "query", operation, body: "{}", list }
    : { kind: "query", operation, body: "{}", project: result => result.value })
  const life = new AbortController()
  const calls = [], writes = [], paints = []
  const host = {
    query, report: assert.fail, approved: () => true,
    capture: (_, window, page) => Object.freeze({
      query, window, page, signal: life.signal, current: () => true,
      request(handle, body) {
        assert.equal(handle, operation)
        assert.equal(body, "{}")
        calls.push("read")
        return list ? value : { value }
      }
    }),
    confirm(_, token, empty) { calls.push(list ? empty : "confirm"); return token },
    cover(_, token) { calls.push("cover"); return token },
    mask(_, token) { calls.push("mask"); return token },
    adopt(_, token, text, kind) { calls.push([text, kind]); return token }
  }
  function paint(value, confirm, live) {
    paints.push({ value, confirm, live })
    if (confirm) writes.push({ confirm, live })
    else calls.push("clear")
    return true
  }
  const attach = showHost("build", query, host)
  return { calls, writes, paints, host, attach: owner => attach("build", owner, paint), stop: () => life.abort() }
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

const list = Object.freeze({ key: "id", text: "label", defaultPageSize: 2, maxItems: 2, maxLength: 4096 })
const entry = Object.freeze({ id: "00000000-0000-4000-8000-000000000001", label: "" })

function listing(rows) {
  const s = sample(Object.freeze({ list: Object.freeze(rows), total: BigInt(rows.length) }), list)
  return { ...s, slot: s.attach({}) }
}

test("模板只收到冻结正文，空串行与空页分别等待绘制确认", async () => {
  const last = Object.freeze({ id: "00000000-0000-4000-8000-000000000002", label: "𠮷".repeat(4096) })
  for (const rows of [[entry, last], [entry], []]) {
    const { slot, calls, paints, stop } = listing(rows)
    slot.show()
    await turn()
    assert.deepEqual(calls, ["read", !rows.length, "cover"])
    assert.deepEqual(paints[0].value, rows.map(r => r.label))
    assert(Object.isFrozen(paints[0].value))
    paints[0].confirm()
    await turn()
    const [page, kind] = calls.at(-1)
    assert.equal(kind, rows.length ? "value" : "empty")
    assert.deepEqual(page, rows.map(r => ({ key: r.id, text: r.label })))
    stop()
    assert.equal(paints[0].live(), false)
    assert.deepEqual(paints[1].value, [])
    assert(Object.isFrozen(paints[1].value))
    assert.equal(paints[1].confirm, undefined)
  }
})

test("列表拒绝混入单值投影，重显后不采纳旧页，未确认的采纳清空整页", async () => {
  const { host, slot, paints, calls } = listing([entry])
  for (const change of [{ project: () => "" }, { body: "{ }" }, { list: undefined }]) {
    const query = Object.freeze({ ...host.query, ...change })
    assert.equal(showHost("build", query, { ...host, query })("build", {}, assert.fail), undefined)
  }
  assert.deepEqual(calls, [])
  slot.show()
  await turn()
  slot.hide()
  slot.show()
  await turn()
  paints[0].confirm()
  await turn()
  assert.equal(calls.filter(Array.isArray).length, 0)
  assert(paints[2].live())
  host.adopt = () => undefined
  paints[2].confirm()
  await turn()
  assert.equal(paints[2].live(), false)
  assert.deepEqual(paints[3].value, [])
  assert.equal(paints[3].confirm, undefined)
})
