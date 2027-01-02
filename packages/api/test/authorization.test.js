import assert from "node:assert/strict"
import test from "node:test"
import { createClient, queries } from "../dist/client.js"
import { commands } from "../dist/submit.js"

const context = Object.freeze({ target: "web", buildId: "build" })
const query = { operationId: "read", input: { kind: "none" }, output: { kind: "list", name: "rows", maxItems: 1, fields: [] } }
const command = {
  operationId: "remove", output: { kind: "void" },
  input: { kind: "batchDelete", name: "items", minItems: 1, maxItems: 1, fields: [{ name: "id" }, { name: "version" }] }
}
const input = { items: [{ id: "00000000-0000-4000-8000-000000000001", version: 1n }] }

function grant(ticket, signal) {
  assert.ok(Object.isFrozen(ticket))
  return { ticket, signal, current: () => true }
}

test("更新只定位本次原项与获准字段，互斥分支不串列，撤权不带位置", async () => {
  const client = createClient()
  const controller = new AbortController()
  let sent = 0
  const bind = commands(context, {
    authorize: ticket => grant(ticket, controller.signal),
    submit() { sent++ }
  })
  const batch = (name, optional) => ({
    ...command.input, kind: "batchUpdate", maxItems: 100,
    fields: [...command.input.fields, { name, kind: "boolean", optional }]
  })
  const update = client.operation(bind({ ...command, input: batch("flag", true) }))
  const variant = client.operation(bind({ ...command, input: {
    kind: "variantUpdate", name: "edit", tag: "kind",
    branches: ["flag", "other"].map(name => ({ name, input: batch(name, false) }))
  } }))
  const row = input.items[0]
  const next = { ...row, id: row.id.slice(0, -1) + "2" }
  async function check(op, value, expected, code = "INVALID_INPUT") {
    await assert.rejects(client.request(op, value), error => {
      assert(client.isApiError(op, error))
      assert(Object.isFrozen(error))
      assert.equal(error.message, code)
      assert.deepEqual({ ...error }, { code, ...expected })
      return true
    })
  }
  const first = { ...row, flag: false }
  await check(client.operation(bind(command)), { items: [{ ...row, version: 0n }] },
    { inputIndex: 0, fieldPath: "items.version" })
  await check(update, { items: Array(1) }, { inputIndex: 0 })
  await check(update, { items: [first, next] }, { inputIndex: 1 })
  await check(update, { items: [{ ...first, extra: 1 }] }, { inputIndex: 0 })
  await check(update, { items: [first, { ...next, flag: undefined }] }, { inputIndex: 1, fieldPath: "items.flag" })
  await check(variant, { edit: { kind: "other", items: [first] } }, { inputIndex: 0, fieldPath: "edit.items.other" })
  const broken = new Proxy(row, { getPrototypeOf() { throw new TypeError("private") } })
  await check(update, { items: [broken] }, {})
  await check(update, { items: [new Proxy(first, {
    getOwnPropertyDescriptor() { controller.abort(); return undefined }
  })] }, {}, "FORBIDDEN")
  assert.equal(sent, 0)
})

test("缺资格或借用其他调用的票据，在读取输入前拒绝", async () => {
  const client = createClient()
  const signal = new AbortController().signal
  let prior
  let touched = false
  const read = client.operation(queries(context, {
    authorize(ticket) {
      const previous = prior
      prior = grant(ticket, signal)
      return previous
    },
    send() { touched = true }
  })(query))
  const value = new Proxy({}, { getPrototypeOf() { touched = true } })
  for (let i = 0; i < 2; i++) {
    await assert.rejects(client.request(read, value), { code: "FORBIDDEN" })
  }
  assert.equal(touched, false)
})

test("编码期间资格失效不发送，重授不接收旧代次的迟到响应", async () => {
  const client = createClient()
  let controller = new AbortController()
  let sends = 0
  const pending = Promise.withResolvers()
  const read = client.operation(queries(context, {
    authorize: ticket => grant(ticket, controller.signal),
    send: () => ++sends === 1 ? pending.promise : Promise.resolve(new Response('{"rows":[]}'))
  })(query))
  const revoke = () => {
    controller.abort()
    controller = new AbortController()
  }
  await assert.rejects(client.request(read, new Proxy({}, { ownKeys() { revoke(); return [] } })), { code: "FORBIDDEN" })
  assert.equal(sends, 0)
  const first = client.request(read, {})
  revoke()
  await assert.rejects(first, { code: "FORBIDDEN" })
  pending.resolve(new Response('{"rows":[]}'))
  assert.deepEqual(await client.request(read, {}), { rows: [] })
  assert.equal(sends, 2)
})

test("撤权取消响应流，已确认的提交与未确认的提交分开处理", async () => {
  for (const stage of ["query", "pending", "committed"]) {
    const client = createClient()
    const controller = new AbortController()
    const authorize = ticket => grant(ticket, controller.signal)
    const waiting = Promise.withResolvers()
    let cancelled = false
    let submissions = 0
    const response = new Response(new ReadableStream({
      pull() { waiting.resolve() },
      cancel() { cancelled = true }
    }, { highWaterMark: 0 }))
    const call = stage === "query" ? queries(context, { authorize, send: async () => response })(query)
      : commands(context, {
        authorize,
        async submit(ticket, { operationId, buildId, intentId }) {
          submissions++
          assert.equal(ticket.operationId, operationId)
          if (stage === "pending") {
            waiting.resolve()
            return new Promise(() => {})
          }
          return { operationId, buildId, intentId, outcome: "committed", response }
        }
      })(command)
    const op = client.operation(call)
    const result = client.request(op, stage === "query" ? {} : input)
    await waiting.promise
    controller.abort()
    await assert.rejects(result, error => {
      assert.ok(client.isApiError(op, error))
      assert.equal(error.code, { query: "FORBIDDEN", pending: "COMMIT_UNKNOWN", committed: "EXECUTION_FAILED" }[stage])
      assert.equal(error.outcome, stage === "committed" ? "committed" : undefined)
      return true
    })
    assert.equal(cancelled, stage !== "pending")
    assert.equal(submissions, stage === "query" ? 0 : 1)
  }
})
