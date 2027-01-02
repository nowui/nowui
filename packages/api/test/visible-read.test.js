import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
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

// 两个窗口使用同一安装。每次调用都重新登记页面和票据，传输由测试按指定顺序归还。
const installed = Object.freeze({ ...context, providerApplicationId: "api", consumerProjectId: "ui", candidateId: "contract" })
const generation = () => Object.freeze({ signal: new AbortController().signal })
const A = "60000000-0000-4000-8000-000000000006"
const B = "60000000-0000-4000-8000-000000000015"

function windows() {
  const calls = [], owners = new WeakMap(), client = createClient()
  const state = { session: generation(), permission: generation() }
  const proof = Object.freeze({ allowed: true, scope: Object.freeze({}), organization: "org", freshness: generation() })
  let issuing
  const host = visibleRead(installed, {
    owner(ticket) {
      if (!owners.has(ticket)) owners.set(ticket, issuing)
      return owners.get(ticket).source
    },
    confirmedSession: () => state.session,
    authorize(ticket) {
      const task = owners.get(ticket)
      task.ticket = ticket
      return { ticket, owner: task.source, kind: "query", requiresSession: true, sharing: task.sharing,
        signal: task.stop.signal, current: () => task.valid() }
    },
    send(ticket, body, owner, signal) {
      const pending = Promise.withResolvers()
      calls.push({ ...pending, ticket, body, owner, signal })
      return pending.promise
    }
  })
  const read = queries(installed, host)
  const operations = ["read", "other"].map(operationId =>
    client.operation(read({ ...query, operationId, input: { kind: "uuid", name: "id" } })))
  function start(id = A, sharing = proof, index = 0) {
    const stop = new AbortController()
    const page = Object.freeze({ instance: generation().signal, display: generation().signal, record: stop.signal })
    const source = Object.freeze({ ...state, context: installed, operationId: index ? "other" : "read",
      page, window: Object.freeze({ current: () => page }) })
    const task = { source, sharing, stop, valid: () => true }
    issuing = task
    task.result = client.request(operations[index], { id })
    issuing = undefined
    return task
  }
  return { calls, host, start, proof, state }
}

test("甲 A 到 B 再到 A，乙留在 A，逐票核验且每人取得独立结果", async () => {
  const { calls, host, start } = windows()
  const first = start(), peer = start()
  first.stop.abort()
  const middle = start(B)
  middle.stop.abort()
  const last = start()
  assert.deepEqual(calls.map(c => JSON.parse(c.body).id), [A, B])
  assert.deepEqual(calls.map(c => c.signal.aborted), [false, true])
  assert.equal(new Set([first, peer, middle, last].map(t => t.ticket)).size, 4)
  assert.throws(() => host.send(peer.ticket, calls[0].body))
  calls[1].reject(new Error("迟到"))
  calls[0].resolve(ok())
  await Promise.all([first, middle].map(t => assert.rejects(t.result, { code: "FORBIDDEN" })))
  const [a, b] = await Promise.all([last.result, peer.result])
  assert.deepEqual(a, { rows: [] })
  assert.deepEqual(a, b)
  assert.notEqual(a.rows, b.rows)
  assert.ok(Object.isFrozen(a.rows) && Object.isFrozen(b.rows))
  const next = start()
  assert.equal(calls.length, 3)
  calls[2].resolve(ok())
  await next.result
})

test("缺少稳定依据、换范围、组织、操作、权限、会话或新鲜度均不借原传输", async () => {
  for (const change of ["missing", "denied", "getter", "scope", "organization", "freshness", "permission", "session", "operation"]) {
    const { proof, calls, start, state } = windows()
    const first = start()
    if (change === "permission" || change === "session") state[change] = generation()
    const other = { ...proof }
    if (change === "missing") delete other.scope
    if (change === "denied") other.allowed = false
    if (change === "getter") Object.defineProperty(other, "scope", { get: () => proof.scope })
    if (change === "scope") other.scope = Object.freeze({})
    if (change === "organization") other.organization = "other"
    if (change === "freshness") other.freshness = generation()
    const second = start(A, Object.freeze(other), change === "operation" ? 1 : 0)
    assert.equal(calls.length, 2, change)
    calls.forEach(c => c.resolve(ok()))
    if (change === "session") await assert.rejects(first.result, { code: "FORBIDDEN" })
    else await first.result
    await second.result
  }
})

test("单票复核抛错不牵连另一人，末人离开才取消，旧传输结束不清同键新登记", async () => {
  const { calls, start } = windows()
  const x = start(), y = start()
  x.stop.abort()
  assert(!calls[0].signal.aborted)
  y.stop.abort()
  assert(calls[0].signal.aborted)
  const again = start()
  calls[0].resolve(ok())
  await Promise.all([x, y].map(t => assert.rejects(t.result, { code: "FORBIDDEN" })))
  await turn()
  const peer = start()
  assert.equal(calls.length, 2)
  again.valid = () => { throw new Error("资格已失效") }
  calls[1].resolve(ok())
  await assert.rejects(again.result, { code: "FORBIDDEN" })
  assert.deepEqual(await peer.result, { rows: [] })
})

test("读体途中撤一票仍可交付另一票，新鲜度失效则原批全退", async () => {
  for (const invalidate of [false, true]) {
    const { start, calls, proof } = windows()
    const revision = new AbortController()
    const shared = Object.freeze({ ...proof, freshness: Object.freeze({ signal: revision.signal }) })
    const first = start(A, shared), peer = start(A, shared)
    const reading = Promise.withResolvers()
    calls[0].resolve(new Response(new ReadableStream({
      pull(controller) { reading.resolve(controller) }
    }, { highWaterMark: 0 })))
    const stream = await reading.promise
    first.stop.abort()
    assert(!calls[0].signal.aborted)
    if (invalidate) {
      revision.abort()
      assert(calls[0].signal.aborted)
      await assert.rejects(peer.result, { code: "FORBIDDEN" })
    } else {
      stream.enqueue(new TextEncoder().encode('{"rows":[]}'))
      stream.close()
      assert.deepEqual(await peer.result, { rows: [] })
    }
    await assert.rejects(first.result, { code: "FORBIDDEN" })
  }
})

test("在途数及使用者有界，未返回的发送和未归还的取消流都占用原名额", async () => {
  const { start, calls } = windows()
  const readers = Array.from({ length: 8 }, () => start())
  await assert.rejects(start().result, { code: "EXECUTION_FAILED" })
  assert.equal(calls.length, 1)
  const draining = Promise.withResolvers(), reading = Promise.withResolvers()
  let pulls = 0, cancels = 0
  calls[0].resolve(new Response(new ReadableStream({
    pull(c) {
      if (++pulls === 1) setTimeout(reading.resolve, 0)
      if (pulls <= 64) c.enqueue(new Uint8Array())
    },
    cancel() { cancels++; return draining.promise }
  }, { highWaterMark: 0 })))
  await reading.promise
  assert(pulls < 64)
  for (const r of readers) r.stop.abort()
  await Promise.all(readers.map(r => assert.rejects(r.result, { code: "FORBIDDEN" })))
  assert.equal(cancels, 1)
  for (let i = 1; i < 8; i++) {
    const task = start()
    task.stop.abort()
    await assert.rejects(task.result, { code: "FORBIDDEN" })
  }
  await assert.rejects(start().result, { code: "EXECUTION_FAILED" })
  assert.equal(calls.length, 8)
  draining.resolve()
  await turn()
  const next = start()
  assert.equal(calls.length, 9)
  for (const call of calls.slice(1)) call.resolve(ok())
  await next.result
})

test("共用原文仍拒绝重复键、坏编码和超长正文，保留原错误合同", async () => {
  for (const response of [
    new Response('{"rows":[],"\\u0072ows":[]}'),
    new Response(Uint8Array.of(255)), new Response(" ".repeat(256 * 1024) + '{"rows":[]}'),
    new Response('{"code":"FORBIDDEN"}', { status: 403 })
  ]) {
    const { calls, start } = windows()
    const pair = [start(), start()]
    assert.equal(calls.length, 1)
    calls[0].resolve(response)
    const code = response.status === 403 ? "FORBIDDEN" : "EXECUTION_FAILED"
    const errors = await Promise.all(pair.map(t => t.result.catch(error => error)))
    assert.deepEqual(errors.map(e => e.code), [code, code])
    assert.notEqual(errors[0], errors[1])
  }
})
