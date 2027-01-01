import assert from "node:assert/strict"
import test from "node:test"
import { createClient } from "../dist/client.js"
import { authenticationCalls } from "../dist/takeover.js"

const context = Object.freeze({ providerApplicationId: "app", consumerProjectId: "client", target: "web", buildId: "build" })
const action = Object.freeze({
  domain: "domain", environment: "test", assembly: "assembly", approvalRevision: "revision",
  actionId: "action", deviceGeneration: "generation"
})
const locator = "00000000-0000-4000-8000-000000000001"
const reply = attempt => Object.freeze({ attempt, state: "committed" })

function setup(overrides = {}) {
  const client = createClient()
  const attempts = []
  const sent = []
  const checked = []
  const adopted = []
  const generation = new AbortController()
  const authorize = ticket => ({ ticket, signal: generation.signal, current: () => true })
  const calls = authenticationCalls(context, (context, root) => {
    const common = { context, root, authorize, action: () => action, current: () => true }
    if (root.intent === "sendLoginCode") return {
      ...common,
      async apply(ticket, attempt) {
        sent.push(attempt)
        return { attempt, body: JSON.stringify({ verificationId: locator }) }
      },
      ...overrides
    }
    return {
      ...common,
      async register(ticket, attempt) {
        attempts.push(attempt)
        return attempt
      },
      async send(ticket, attempt) {
        sent.push(attempt)
        return reply(attempt)
      },
      authorizeCheck: (_, ticket) => authorize(ticket),
      async lookup(ticket, attempt) {
        checked.push(attempt)
        return reply(attempt)
      },
      verified: (attempt, decision) => attempt === decision.attempt,
      async adopt(attempt) { adopted.push(attempt); return true },
      applies: attempt => adopted.at(-1) === attempt,
      ...overrides
    }
  })
  const request = intent => {
    const handle = client.operation(calls({ operationId: "root-" + intent, intent }))
    return () => client.request(handle, Object.freeze({}))
  }
  return { attempts, sent, checked, adopted, generation, request }
}

test("每次登录先确认动作登记，只传最小绑定，接管完成才返回空确认", async () => {
  for (const intent of ["loginWithPassword", "loginWithSms"]) {
    const s = setup()
    assert.equal(await s.request(intent)(), undefined)
    const [attempt] = s.attempts
    assert.ok(Object.isFrozen(attempt))
    assert.deepEqual(attempt, { ...context, ...action, intent, operationId: "root-" + intent, attemptId: attempt.attemptId })
    assert.match(attempt.attemptId, /^[0-9a-f-]{36}$/)
    assert.deepEqual(s.sent, [attempt])
    assert.deepEqual(s.adopted, [attempt])
    assert.deepEqual(s.checked, [])
  }
})

test("缺少独立核对、伪造登记或原动作已登记，均不得发送", async () => {
  assert.throws(() => setup({ lookup: undefined }).request("loginWithSms"))
  assert.throws(() => setup().request("other"))
  const failed = setup({ register: async (_, attempt) => ({ ...attempt }) })
  await assert.rejects(failed.request("loginWithPassword")(), { code: "EXECUTION_FAILED" })
  assert.equal(failed.sent.length, 0)
  let registered = false
  const s = setup({ async register(_, attempt) {
    if (registered) throw Error()
    registered = true
    return attempt
  } })
  const login = s.request("loginWithSms")
  const both = await Promise.allSettled([login(), login()])
  assert.ok(both.every(result => result.status === "rejected"))
  assert.ok(s.sent.length <= 1)
  assert.equal(s.adopted.length, 0)
})

test("断流后只读核对原尝试，独立授权或证明缺失不能接管", async () => {
  for (const mode of ["confirmed", "missing", "denied", "mismatch", "invalid"]) {
    let sends = 0
    const s = setup({
      async send() { sends++; throw Error() },
      ...(mode === "denied" && { authorizeCheck: () => undefined }),
      ...(mode === "missing" && { lookup: async () => undefined }),
      ...(mode === "mismatch" && { lookup: async (_, attempt) => reply({ ...attempt }) }),
      ...(mode === "invalid" && { verified: () => false })
    })
    const result = s.request("loginWithSms")()
    if (mode === "confirmed") {
      assert.equal(await result, undefined)
      assert.equal(s.checked[0], s.attempts[0])
    } else await assert.rejects(result, { code: "COMMIT_UNKNOWN" })
    assert.equal(sends, 1)
    assert.equal(s.adopted.length, mode === "confirmed" ? 1 : 0)
  }
})

test("被拒绝的尝试不查询也不重发", async () => {
  let sends = 0
  const s = setup({ async send(_, attempt) { sends++; return { attempt, state: "rejected" } } })
  await assert.rejects(s.request("loginWithPassword")(), { code: "FORBIDDEN" })
  assert.equal(sends, 1)
  assert.equal(s.checked.length + s.adopted.length, 0)
})

test("较新登录先接管后，较早的已提交响应不得覆盖", async () => {
  const late = Promise.withResolvers(), started = Promise.withResolvers()
  const s = setup({ async send(_, attempt) {
    if (attempt.intent === "loginWithPassword") { started.resolve(); await late.promise }
    return reply(attempt)
  } })
  const old = s.request("loginWithPassword")()
  await started.promise
  await s.request("loginWithSms")()
  late.resolve()
  await assert.rejects(old, { code: "EXECUTION_FAILED", outcome: "committed" })
  assert.deepEqual(s.adopted, [s.attempts[1]])
})

test("退出、换代、存储失败或当前会话归属不符，不能抹去已确认的提交", async () => {
  for (const mode of ["logout", "switch", "storage", "other", "proof"]) {
    let current = true, proof = true
    const s = setup({
      current: () => current,
      verified: () => proof,
      async adopt() {
        if (mode === "logout") s.generation.abort()
        if (mode === "switch") current = false
        if (mode === "proof") proof = false
        return mode !== "storage"
      },
      applies: () => mode !== "other"
    })
    await assert.rejects(s.request("loginWithSms")(), { code: "EXECUTION_FAILED", outcome: "committed" })
    assert.equal(s.sent.length, 1)
  }
})

test("发码只交付当前申请的独立定位，迟到、额外字段和修订改变均不交付", async () => {
  const s = setup()
  const value = await s.request("sendLoginCode")()
  assert.deepEqual(Object.keys(value), ["verificationId"])
  assert.equal(value.verificationId, locator)
  assert.ok(Object.isFrozen(value))
  assert.equal(s.attempts.length + s.adopted.length, 0)
  for (const mode of ["late", "revision", "extra", "failed"]) {
    let current = true, calls = 0
    const gate = Promise.withResolvers()
    const app = setup({ current: () => current, async apply(_, attempt) {
      calls++
      if (mode === "failed") throw Error()
      if (mode === "late" && calls === 1) await gate.promise
      if (mode === "revision") current = false
      return { attempt, body: JSON.stringify({ verificationId: locator, ...(mode === "extra" && { extra: true }) }) }
    } })
    const apply = app.request("sendLoginCode")
    const first = apply()
    if (mode === "late") { await apply(); gate.resolve() }
    await assert.rejects(first)
    assert.equal(calls, mode === "late" ? 2 : 1)
  }
})

test("原尝试查证后独立核对权失效，已提交也不能继续接管", async () => {
  const check = new AbortController()
  const entering = Promise.withResolvers()
  const s = setup({
    async send(_, attempt) { return { attempt, state: "unknown" } },
    authorizeCheck: (_, ticket) => ({ ticket, signal: check.signal, current: () => true }),
    async adopt() { entering.resolve(); return new Promise(() => {}) },
    applies: () => true
  })
  const work = s.request("loginWithPassword")()
  await entering.promise
  check.abort()
  await assert.rejects(work, { code: "EXECUTION_FAILED", outcome: "committed" })
  assert.deepEqual(s.checked, s.attempts)
})

function restart() {
  const root = Object.freeze({ operationId: "root", intent: "loginWithSms" })
  const record = Object.freeze({ ...context, ...root, ...action, attemptId: locator })
  const calls = authenticationCalls(context, () => { throw new Error() })
  const generation = new AbortController()
  let lookups = 0
  const host = {
    context, root, action,
    current: () => true, hasProof: () => true,
    authorizeCheck: (_, ticket) => ({ ticket, signal: generation.signal, current: () => true }),
    async lookup(ticket, attempt) {
      lookups++
      assert.equal(ticket.operationId, root.operationId)
      return reply(attempt)
    },
    verified: (attempt, result) => result.attempt === attempt,
    applies: attempt => attempt === record
  }
  return {
    check: (overrides, attempt = record) => calls.check({ ...host, ...overrides }, attempt),
    record, lookups: () => lookups, generation
  }
}

test("重启核对只接受原登记、原证明与本次核对资格", async () => {
  const { check, record, lookups } = restart()
  assert.equal(await check({ hasProof: () => false }), "reauthenticate")
  assert.equal(await check({ current: () => false }), "stale")
  assert.equal(await check({ context: { ...context } }), "denied")
  assert.equal(await check({ authorizeCheck: (_, ticket) => ({
    ticket: { ...ticket }, signal: new AbortController().signal, current: () => true
  }) }), "denied")
  for (const name of Object.keys(record)) {
    assert.equal(await check({}, Object.freeze({ ...record, [name]: "other" })), "denied")
  }
  assert.equal(await check({}, Object.freeze({ ...record, extra: true })), "denied")
  assert.equal(lookups(), 0)
})

test("重启核对分别保留受理、拒绝、已提交与本机已生效的事实", async () => {
  const { check, record } = restart()
  for (const state of ["accepted", "rejected", "unknown"]) {
    assert.equal(await check({ lookup: async () => ({ attempt: record, state }) }), state)
  }
  assert.equal(await check({ lookup: async () => reply({ ...record }) }), "unknown")
  assert.equal(await check({ verified: () => false }), "unknown")
  assert.equal(await check({ applies: () => false }), "committed")
  assert.equal(await check({ applies: () => { throw new Error() } }), "committed")
  assert.equal(await check({}), "adopted")
})

test("重启核对等待时撤权或接管确认期间失去原证明，均不交付成功", async () => {
  const { check, generation } = restart()
  const pending = check({ lookup: () => new Promise(() => {}) })
  generation.abort()
  assert.equal(await pending, "denied")
  let proof = true
  const next = restart()
  assert.equal(await next.check({
    hasProof: () => proof, applies: () => { proof = false; return true }
  }), "reauthenticate")
})
