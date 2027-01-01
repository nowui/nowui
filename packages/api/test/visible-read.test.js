import assert from "node:assert/strict"
import test from "node:test"
import { createClient, queries } from "../dist/client.js"
import { visibleRead } from "../dist/visible-read.js"

const context = Object.freeze({ target: "web", buildId: "build" })
const query = { operationId: "read", input: { kind: "none" }, output: { kind: "list", name: "rows", maxItems: 1, fields: [] } }
const ok = () => new Response('{"rows":[]}')

function fixture() {
  const controls = Object.fromEntries(["grant", "session", "permission", "instance", "display", "record"]
    .map(name => [name, new AbortController()]))
  const session = Object.freeze({ signal: controls.session.signal })
  const permission = Object.freeze({ signal: controls.permission.signal })
  const page = Object.freeze({ instance: controls.instance.signal, display: controls.display.signal, record: controls.record.signal })
  const window = Object.freeze({ current: () => state.page })
  const source = Object.freeze({ context, operationId: query.operationId, session, permission, window, page })
  const client = createClient()
  const calls = []
  const state = { owner: source, caller: source, confirmed: session, page, allowed: true,
    purpose: { kind: "query", requiresSession: true } }
  const host = visibleRead(context, {
    authorize: ticket => ({ ticket, owner: state.caller, ...state.purpose, signal: controls.grant.signal, current: () => state.allowed }),
    owner: () => state.owner,
    confirmedSession: () => state.confirmed,
    send(ticket, body, original, signal) {
      assert.equal(body, "{}")
      assert.equal(original, source)
      const pending = Promise.withResolvers()
      calls.push({ ticket, signal, ...pending })
      return pending.promise
    }
  })
  const read = client.operation(queries(context, host)(query))
  return { controls, state, source, calls, host, request: (input = {}) => client.request(read, input) }
}

test("未确认接管、错作用域及普通批准失效均在读取输入前拒绝", async () => {
  const { state, source, calls, request } = fixture()
  let touched = false
  const blocked = () => assert.rejects(request(new Proxy({}, { getPrototypeOf() { touched = true } })), { code: "FORBIDDEN" })
  state.confirmed = undefined
  await blocked()
  state.confirmed = Object.freeze({ ...source.session })
  await blocked()
  state.confirmed = source.session
  const original = state.purpose
  for (const purpose of [{}, { kind: "command", requiresSession: true }, { kind: "query", requiresSession: false }]) {
    state.purpose = purpose
    await blocked()
  }
  state.purpose = original
  for (const patch of [{ context: { ...context } }, { operationId: "other" }, { permission: undefined }, { page: { ...source.page } }]) {
    state.owner = Object.freeze({ ...source, ...patch })
    await blocked()
  }
  state.owner = source
  state.caller = Object.freeze({ ...source })
  await blocked()
  state.caller = source
  state.allowed = false
  await blocked()
  assert.equal(touched, false)
  assert.equal(calls.length, 0)
})

test("原窗口离开后拒绝旧动作，恢复原引用也不能重新签发或使用旧票", async () => {
  const { host, state, source, calls, request } = fixture()
  const ticket = Object.freeze({ context, operationId: query.operationId })
  const grant = host.authorize(ticket)
  assert.equal(grant.current(), true)
  state.page = Object.freeze({ ...source.page })
  assert.equal(grant.current(), false)
  await assert.rejects(request(), { code: "FORBIDDEN" })
  state.page = source.page
  assert.equal(grant.current(), false)
  assert.throws(() => host.send(ticket, "{}"))
  assert.throws(() => host.authorize(ticket))
  assert.equal(calls.length, 0)
})

test("每层中止都结束等待，迟到响应和旧票不能借新资格交付", async () => {
  for (const layer of ["grant", "session", "permission", "instance", "display", "record"]) {
    const { controls, calls, host, request } = fixture()
    const pending = request()
    controls[layer].abort()
    await assert.rejects(pending, { code: "FORBIDDEN" })
    assert.ok(calls[0].signal.aborted)
    calls[0].resolve(ok())
    assert.throws(() => host.send(calls[0].ticket, "{}"))
    await assert.rejects(request(), { code: "FORBIDDEN" })
    assert.equal(calls.length, 1)
  }
})

test("传输期间换任职、换展示或续期未决拒交，其他窗口独立", async () => {
  for (const layer of ["permission", "page", "session"]) {
    const a = fixture(), b = fixture()
    const first = a.request(), second = b.request()
    if (layer === "session") a.state.confirmed = undefined
    else if (layer === "page") a.state.page = Object.freeze({ ...a.source.page })
    else a.state.owner = Object.freeze({ ...a.source, permission: Object.freeze({ ...a.source.permission }) })
    a.calls[0].resolve(ok())
    b.calls[0].resolve(ok())
    await assert.rejects(first, { code: "FORBIDDEN" })
    assert.deepEqual(await second, { rows: [] })
  }
})
