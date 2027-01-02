import assert from "node:assert/strict"
import test from "node:test"
import { createClient } from "../dist/client.js"
import { authenticationCalls } from "../dist/takeover.js"

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0")
const context = Object.freeze({ providerApplicationId: id(1), consumerProjectId: id(2), target: "web", buildId: "a".repeat(64) })
const source = { moduleId: id(3), modelId: id(4), accountFieldId: id(5), phoneFieldId: id(6) }
const roots = ["loginWithPassword", "sendLoginCode", "loginWithSms"].map((intent, i) => ({ operationId: id(i+7), intent }))
const selection = { context, source, roots }
const action = Object.freeze({
  domain: "domain", environment: "test", assembly: "assembly", approvalRevision: "revision",
  actionId: "action", deviceGeneration: "generation"
})
const locator = "00000000-0000-4000-8000-000000000001"
const reply = attempt => Object.freeze({ attempt, state: "committed" })
const inputs = {
  loginWithPassword: { userAccount: "fixture", password: " placeholder " },
  sendLoginCode: { phone: "fixture" },
  loginWithSms: { verificationId: locator, code: "000015" }
}

function setup(overrides = {}, installation = {}, selected = selection) {
  const client = createClient()
  const attempts = []
  const sent = []
  const checked = []
  const adopted = []
  const generation = new AbortController()
  const authorize = ticket => ({ ticket, signal: generation.signal, current: () => true })
  const bound = []
  function bind(context, root) {
    bound.push(root.operationId)
    const common = { context, root, generation: installation.generation ?? "one", authorize, action: () => action, current: () => true }
    if (root.intent === "sendLoginCode") return {
      ...common,
      async apply(ticket, attempt) {
        sent.push(attempt)
        return { attempt, body: JSON.stringify({ verificationId: locator }) }
      },
      ...overrides
    }
    const { apply, ...login } = overrides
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
      retained: () => action, hasProof: () => true,
      ...login
    }
  }
  const host = {
    domain: action.domain, environment: action.environment, assembly: action.assembly,
    approvalRevision: action.approvalRevision, approved: structuredClone(selection), generation: "one",
    signal: new AbortController().signal, current: () => true, bind,
    currentSession: () => undefined, successor: () => false,
    async session() { return false }, async renew() { throw Error() }, async logout() { return false },
    ...installation
  }
  const calls = authenticationCalls(selected, host)
  const request = intent => {
    const handle = client.operation(calls(roots.find(r => r.intent === intent)))
    return () => client.request(handle, { ...inputs[intent] })
  }
  return { attempts, sent, checked, adopted, generation, request, calls, host, bound }
}

test("每次登录先确认动作登记，只传最小绑定，接管完成才返回空确认", async () => {
  for (const intent of ["loginWithPassword", "loginWithSms"]) {
    const s = setup()
    assert.equal(await s.request(intent)(), undefined)
    const [attempt] = s.attempts
    assert.ok(Object.isFrozen(attempt))
    assert.deepEqual(attempt, { ...context, ...action, intent, operationId: roots.find(r => r.intent === intent).operationId, attemptId: attempt.attemptId })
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

test("新登录获准后不再等待旧登记，旧登记迟到也不发送", async () => {
  const gate = Promise.withResolvers()
  const s = setup({ async register(_, attempt) {
    if (attempt.intent === "loginWithPassword") await gate.promise
    return attempt
  } })
  const old = assert.rejects(s.request("loginWithPassword")(), { code: "FORBIDDEN" })
  await s.request("loginWithSms")()
  await old
  gate.resolve()
  assert.deepEqual(s.sent.map(a => a.intent), ["loginWithSms"])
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

test("同一装配核准新动作后，旧登录不能抢回次序或交付成功", async () => {
  for (const stage of ["installation", "authorize", "action", "register", "send", "adopt", "deliver"]) {
    let next, step = "register", armed = false
    function replace(at) {
      if (armed && stage === at) {
        armed = false
        next = start()
      }
    }
    const s = setup({
      authorize(ticket) {
        if (ticket.operationId === roots[0].operationId) replace("authorize")
        return { ticket, signal: s.generation.signal, current: () => true }
      },
      action(ticket) {
        if (ticket.operationId === roots[0].operationId) replace("action")
        return { ...action, actionId: ticket.operationId }
      },
      current(attempt) {
        if (attempt.intent === "loginWithPassword") replace(step)
        return true
      },
      async register(_, attempt) { s.attempts.push(attempt); step = "send"; return attempt },
      async send(_, attempt) { s.sent.push(attempt); step = "adopt"; return reply(attempt) },
      applies(attempt) { step = "deliver"; return s.adopted.at(-1) === attempt }
    }, { current() { replace("installation"); return true } })
    const first = s.request("loginWithPassword")
    const start = s.request("loginWithSms")
    armed = true
    const committed = stage === "adopt" || stage === "deliver"
    await assert.rejects(first(), committed
      ? { code: "EXECUTION_FAILED", outcome: "committed" } : { code: "FORBIDDEN" })
    assert.equal(await next, undefined)
    const intents = list => list.map(a => a.intent)
    const both = ["loginWithPassword", "loginWithSms"], latest = ["loginWithSms"]
    assert.deepEqual(intents(s.attempts), stage === "send" || committed ? both : latest)
    assert.deepEqual(intents(s.sent), committed ? both : latest)
    assert.deepEqual(intents(s.adopted), stage === "deliver" ? both : latest)
  }
})

test("申请核准期间的新申请或登录阻止旧发码，已登记的登录不被发码替换", async () => {
  for (const intent of ["sendLoginCode", "loginWithSms"]) {
    let next, started = false
    const s = setup({ action() {
      if (!started) {
        started = true
        next = s.request(intent)()
      }
      return action
    } })
    await assert.rejects(s.request("sendLoginCode")(), { code: "FORBIDDEN" })
    await next
    assert.deepEqual(s.sent.map(a => a.intent), [intent])
  }
  const s = setup()
  const login = s.request("loginWithPassword")()
  await s.request("sendLoginCode")()
  await login
  assert.deepEqual(s.adopted, s.attempts)
})

test("未获准的新尝试不能挤掉已经登记的有效登录", async () => {
  const s = setup({ current: attempt => attempt.intent === "loginWithPassword" })
  const original = s.request("loginWithPassword")()
  await assert.rejects(s.request("loginWithSms")(), { code: "FORBIDDEN" })
  await original
  assert.equal(s.attempts.length, 1)
  assert.deepEqual(s.adopted, s.attempts)
})

test("接管后核对原证明时撤权，保留提交事实且不再读取设备状态", async () => {
  for (const intent of ["loginWithPassword", "loginWithSms"]) {
    let reads = 0
    const s = setup({
      verified() {
        if (s.adopted.length) s.generation.abort()
        return true
      },
      applies() { reads++; return true }
    })
    await assert.rejects(s.request(intent)(), { code: "EXECUTION_FAILED", outcome: "committed" })
    assert.equal(reads, 0)
  }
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
  const root = roots[2]
  const record = Object.freeze({ ...context, ...root, ...action, attemptId: locator })
  const generation = new AbortController()
  let lookups = 0
  const host = {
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
    check: (overrides, attempt = record) => setup({ ...host, ...overrides }).calls.check(attempt),
    record, lookups: () => lookups, generation
  }
}

test("动作或设备代次纯空白时不使用新尝试，也不读取原登记", async () => {
  for (const field of ["actionId", "deviceGeneration"]) {
    const blank = { ...action, [field]: " \u0085\u3000" }
    let reads = 0
    const s = setup({ action: () => blank, current() { reads++; return false } })
    for (const root of roots) {
      await assert.rejects(s.request(root.intent)(), { code: "EXECUTION_FAILED" })
    }
    const { check, record } = restart()
    assert.equal(await check({ retained() { reads++; return blank } },
      Object.freeze({ ...record, ...blank })), "denied")
    assert.equal(reads, 0)
  }
})

test("重启核对按原文匹配动作和设备代次", async () => {
  const { check, record, lookups } = restart()
  const original = { ...action, actionId: " action ", deviceGeneration: " generation " }
  const kept = Object.freeze({ ...record, ...original })
  assert.equal(await check({ retained: () => original }, kept), "committed")
  assert.equal(await check({}, kept), "denied")
  assert.equal(lookups(), 1)
})

test("重启核对只接受原登记、原证明与本次核对资格", async () => {
  const { check, record, lookups } = restart()
  assert.equal(await check({ hasProof: () => false }), "reauthenticate")
  assert.equal(await check({ current: () => false }), "stale")
  assert.throws(() => check({ context: { ...context } }))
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

test("重启核对的最终核权中发起新登录，旧证明不得确认本机接管", async () => {
  const { record } = restart()
  let applied = false, next
  const s = setup({
    applies(attempt) { if (attempt === record) applied = true; return true },
    current(attempt) {
      if (attempt === record && applied) next = s.request("loginWithPassword")()
      return true
    }
  })
  assert.equal(await s.calls.check(record), "stale")
  await next
  assert.deepEqual(s.checked, [record])
  assert.deepEqual(s.adopted, s.attempts)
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

test("装配在读取批准前拒绝空白标识，非空代次按原文核对", () => {
  const { host, calls } = setup({}, { generation: " one " })
  let reads = 0
  for (const field of ["generation", "domain", "environment", "assembly", "approvalRevision"]) {
    assert.throws(() => authenticationCalls(selection, {
      ...host, [field]: " \u0085\u3000", get approved() { reads++; return host.approved }
    }))
  }
  assert.equal(reads, 0)
  assert.equal(typeof calls(roots[0]), "function")
  host.generation = "one"
  assert.throws(() => calls(roots[0]))
})

test("装配按选用顺序绑定三根，按永久身份核批准和来源", () => {
  const reordered = { ...selection, roots: [roots[2], roots[0], roots[1]] }
  assert.deepEqual(setup({}, {}, reordered).bound, reordered.roots.map(root => root.operationId))
  for (const original of roots) {
    const short = { ...selection, roots: roots.filter(root => root !== original) }
    assert.throws(() => setup({}, {}, short))
    assert.throws(() => setup({}, { approved: short }))
  }
  for (const field of Object.keys(source)) {
    const changed = { ...selection, source: { ...source, [field]: id(10) } }
    assert.throws(() => setup({}, { approved: changed }))
  }
  const mixed = { ...selection, roots: roots.map((r, i) => ({ ...r, operationId: roots[(i+1)%3].operationId })) }
  assert.throws(() => setup({}, { approved: mixed }))
  for (const change of [{ target: "app" }, { buildId: "b".repeat(64) }, { consumerProjectId: id(21) }]) {
    assert.throws(() => setup({}, { approved: { ...selection, context: { ...context, ...change } } }))
  }
})

const passwordOnly = { context, source: { moduleId: id(3), modelId: id(4), accountFieldId: id(5) }, roots: [roots[0]] }
const smsOnly = { context, source: { moduleId: id(3), modelId: id(4), phoneFieldId: id(6) }, roots: roots.slice(1) }

function namesFor(selected, entries = selected.roots.map((root, index) => ({ ...root, name: "action" + index }))) {
  return Object.freeze({ selection: selected, generation: "one", roots: Object.freeze(entries.map(Object.freeze)) })
}

test("只交获准原名与同一请求入口，次序按身份和意图核对", async () => {
  for (const selected of [passwordOnly, smsOnly, selection]) {
    const names = namesFor(selected)
    const approved = structuredClone(selected)
    approved.roots.reverse()
    const seen = []
    const s = setup({ authorize(ticket) { seen.push(ticket.operationId); throw Error() } },
      { approved, approvedExports: names, current: () => names }, selected)
    const result = s.calls.client()
    const { api, declaration } = result
    assert.equal(s.calls.client(), result)
    assert.ok(Object.isFrozen(api))
    assert.deepEqual(Object.keys(api).sort(), [...names.roots.map(r => r.name), "isApiError", "request"].sort())
    for (const { name, operationId, intent } of names.roots) {
      assert.ok(!declaration.includes(operationId))
      assert.deepEqual(Reflect.ownKeys(api[name]), [])
      await assert.rejects(api.request(api[name], inputs[intent]), error =>
        error.code === "FORBIDDEN" && api.isApiError(api[name], error) &&
        names.roots.every(r => r.name === name || !api.isApiError(api[r.name], error)))
      assert.equal(seen.at(-1), operationId)
    }
    assert.equal(s.sent.length + s.attempts.length + s.checked.length, 0)
  }
})

test("认证输入在首次宿主核实前固定，等待期间的编辑只属于下一次动作", async () => {
  const names = namesFor(selection)
  for (const { intent, name } of names.roots) {
    const expected = inputs[intent], input = { ...expected }
    const gate = Promise.withResolvers()
    let editing = false, captured
    const s = setup({
      async register(_, attempt) { await gate.promise; return attempt },
      async send(_, attempt, value) { captured = value; return reply(attempt) },
      async apply(_, attempt, value) {
        await gate.promise
        captured = value
        return { attempt, body: JSON.stringify({ verificationId: locator }) }
      }
    }, { approvedExports: names, current() {
      if (editing) input[Object.keys(expected)[0]] = "edited"
      return names
    } })
    const { api } = s.calls.client()
    editing = true
    const pending = api.request(api[name], input)
    input[Object.keys(expected).at(-1)] = "later"
    gate.resolve()
    await pending
    assert.ok(captured !== input && Object.isFrozen(captured))
    assert.ok(Object.keys(expected).every(key => captured[key] === expected[key]))
  }
})

test("不读取访问器，认证输入缺项、多项或错型时不登记、不发送", async () => {
  const names = namesFor(selection)
  const s = setup({}, { approvedExports: names, current: () => names })
  const { api } = s.calls.client()
  let reads = 0
  for (const { intent, name } of names.roots) {
    const valid = inputs[intent], field = Object.keys(valid).at(-1)
    const accessor = Object.defineProperty({ ...valid }, field, { get() { reads++; return valid[field] } })
    const bad = [{}, accessor, { ...valid, extra: true }, { ...valid, [field]: 1 }]
    if (intent === "loginWithSms") bad.push({ ...valid, verificationId: "invalid" })
    for (const input of bad) await assert.rejects(api.request(api[name], input), error =>
      api.isApiError(api[name], error) && error.code === "EXECUTION_FAILED" &&
      error.message === error.code && !("outcome" in error))
  }
  assert.equal(reads + s.attempts.length + s.sent.length + s.checked.length + s.adopted.length, 0)
})

test("历史核准、缺根、错意图、重名和交付前换代均不交出认证入口", async () => {
  assert.throws(() => setup().calls.client())
  const names = namesFor(selection)
  const [a, b, c] = names.roots
  const bind = (approvedExports, current = () => approvedExports) => setup({}, { approvedExports, current })
  assert.throws(() => bind(names, () => true))
  assert.throws(() => bind(namesFor(structuredClone(selection))))
  assert.throws(() => bind(Object.freeze({ ...names, generation: "old" })))
  for (const rows of [[a, b], [a, b, c, c], [a, b, { ...c, operationId: b.operationId }],
    [a, b, { ...c, intent: a.intent }], [a, b, { ...c, name: a.name }], [a, b, roots[2]],
    ...["request", "default", "then", "prototype", "a.b"].map(name => [a, b, { ...c, name }])]) {
    assert.throws(() => bind(namesFor(selection, rows)))
  }
  const swapped = namesFor(selection, [{ ...a, name: b.name }, { ...b, name: a.name }, c])
  assert.throws(() => bind(swapped, () => names))
  let actual = names
  const before = bind(names, () => actual)
  const after = bind(names, () => actual)
  const { api } = after.calls.client()
  actual = swapped
  assert.throws(() => before.calls.client())
  await assert.rejects(api.request(api[a.name], inputs[a.intent]), { code: "FORBIDDEN" })
  actual = names
  assert.throws(() => after.calls.client())
  assert.equal(after.attempts.length, 0)
})

test("单选仅绑定本次方式，未选根不能提交或核对，撤销后原安装不复活", async () => {
  for (const selected of [passwordOnly, smsOnly]) {
    const approved = structuredClone(selected)
    approved.roots.reverse()
    const s = setup({}, { approved }, selected)
    assert.deepEqual(s.bound, selected.roots.map(root => root.operationId))
    for (const root of roots) {
      if (selected.roots.includes(root)) assert.equal(typeof s.calls(root), "function")
      else {
        assert.throws(() => s.calls(root))
        assert.equal(await s.calls.check(Object.freeze({ ...context, ...root, ...action, attemptId: locator })), "denied")
      }
    }
    const extra = selected === passwordOnly ? "phoneFieldId" : "accountFieldId"
    approved.source[extra] = undefined
    assert.throws(() => s.calls(selected.roots[0]))
    delete approved.source[extra]
    assert.throws(() => s.calls(selected.roots[0]))
    assert.equal(s.sent.length + s.attempts.length + s.checked.length, 0)
  }
})

test("当前性复核期间选用或批准被改写，不能交出旧绑定", () => {
  for (const side of ["selected", "approved"]) {
    const selected = { ...smsOnly, source: { ...smsOnly.source } }
    const approved = structuredClone(selected)
    let edit = false
    const s = setup({}, { approved, current() {
      if (edit) (side === "selected" ? selected : approved).source.phoneFieldId = id(10)
      return true
    } }, selected)
    edit = true
    assert.throws(() => s.calls(roots[2]))
    assert.equal(s.sent.length + s.attempts.length, 0)
  }
})

test("方式、根和来源必须双向完整，未选列只能省略", () => {
  for (const selected of [passwordOnly, smsOnly]) {
    const unused = selected === passwordOnly ? "phoneFieldId" : "accountFieldId"
    const used = selected === passwordOnly ? "accountFieldId" : "phoneFieldId"
    for (const value of [undefined, null, "", source[unused]]) {
      const extra = { ...selected, source: { ...selected.source, [unused]: value } }
      assert.throws(() => setup({}, { approved: extra }, selected))
      assert.throws(() => setup({}, { approved: selected }, extra))
      assert.throws(() => setup({}, { approved: extra }, extra))
    }
    const absent = { ...selected, source: { ...selected.source } }
    delete absent.source[used]
    assert.throws(() => setup({}, { approved: absent }, absent))
    for (const value of [undefined, null, ""]) {
      const missing = { ...selected, source: { ...selected.source, [used]: value } }
      assert.throws(() => setup({}, { approved: missing }, missing))
    }
    const wrong = { ...selected, roots: selected.roots.map(root => ({ ...root, operationId: id(20) })) }
    assert.throws(() => setup({}, { approved: wrong }, selected))
    assert.throws(() => setup({ authorizeCheck: undefined }, { approved: selected }, selected))
    assert.throws(() => setup({}, {}, selected))
  }
  for (const list of [[], [roots[1]], [roots[2]], [roots[1], roots[1]], [roots[2], roots[2]],
    [...roots, roots[0]], [{ ...roots[1], intent: "other" }, roots[2]]]) {
    const broken = { ...smsOnly, roots: list }
    assert.throws(() => setup({}, { approved: broken }, broken))
  }
})

test("核对、退出或代次能力不全时不交付任何入口", () => {
  for (const name of ["currentSession", "session", "renew", "successor", "logout", "current", "signal", "approved"]) {
    assert.throws(() => setup({}, { [name]: undefined }))
  }
  for (const name of ["lookup", "authorizeCheck", "hasProof", "retained", "applies", "adopt"]) {
    assert.throws(() => setup({ [name]: undefined }))
  }
  assert.throws(() => setup({ generation: "other" }))
  assert.throws(() => setup({}, { current: () => false }))
  assert.throws(() => setup({}, { signal: AbortSignal.abort() }))
})

test("撤权结束发送前的等待，重授后旧调用和旧核对仍不可用", async () => {
  const waiting = Promise.withResolvers()
  const controller = new AbortController()
  const s = setup({ register: () => waiting.promise }, { signal: controller.signal })
  const submit = s.request("loginWithSms")
  const pending = submit()
  controller.abort()
  const fresh = setup({}, { generation: "two" })
  await assert.rejects(pending, { code: "FORBIDDEN" })
  assert.equal(s.calls.lifetime.aborted, true)
  await assert.rejects(submit(), { code: "FORBIDDEN" })
  await fresh.request("loginWithSms")()
  assert.equal(await s.calls.check(fresh.attempts[0]), "denied")
  assert.equal(s.sent.length + s.checked.length, 0)
  assert.equal(fresh.sent.length, 1)
})

test("同一宿主暂失资格后不能用原句柄恢复，核对闭包不走提交", async () => {
  let allowed = true
  const s = setup({}, { current: () => allowed })
  const submit = s.request("loginWithPassword")
  allowed = false
  await assert.rejects(submit(), { code: "FORBIDDEN" })
  allowed = true
  await assert.rejects(submit(), { code: "FORBIDDEN" })
  const fresh = setup()
  const record = Object.freeze({ ...context, ...roots[0], ...action, attemptId: locator })
  assert.equal(await fresh.calls.check(record), "committed")
  assert.deepEqual(fresh.checked, [record])
  assert.equal(fresh.attempts.length + fresh.sent.length + fresh.adopted.length, 0)
})

test("批准来源变化后不读取参数，原地恢复字段也不能重用旧句柄", async () => {
  const s = setup()
  const client = createClient()
  const operation = client.operation(s.calls(roots[0]))
  let reads = 0
  const inspect = () => { reads++; throw new Error() }
  const input = new Proxy({}, { get: inspect, ownKeys: inspect, getPrototypeOf: inspect })
  s.host.approved.source.accountFieldId = id(20)
  await assert.rejects(client.request(operation, input), { code: "FORBIDDEN" })
  s.host.approved.source.accountFieldId = source.accountFieldId
  await assert.rejects(client.request(operation, input), { code: "FORBIDDEN" })
  assert.equal(reads + s.sent.length + s.attempts.length, 0)
})

test("受信核验按本次会话能力的实际引用判定，不能混用其他装配的退出能力", () => {
  const logout = async () => {}
  const current = (generation, approval, capabilities) =>
    generation === "one" && approval.context.target === "web" && capabilities.logout === logout
  assert.doesNotThrow(() => setup({}, { current, logout }))
  assert.throws(() => setup({}, { current, logout: async () => {} }))
})

function device() {
  const before = new AbortController()
  const after = new AbortController()
  const original = Object.freeze({ signal: before.signal })
  const next = Object.freeze({ signal: after.signal })
  const state = { original, next, before, after, current: original, events: [] }
  const host = {
    currentSession: () => state.current,
    session: async ref => {
      state.events.push("session")
      return state.current === ref
    },
    renew: async ref => {
      state.events.push("renew")
      if (ref !== original || state.current !== original) throw Error()
      before.abort()
      state.current = next
      return next
    },
    successor: (from, to) => from === original && to === next && state.current === next,
    logout: async ref => {
      state.events.push("logout")
      return ref === original || ref === next
    }
  }
  return { ...state, state, host }
}

test("会话核实和续期按同一原引用合并，交付前再次核实已安装的同族后继", async () => {
  const { host, events, after } = device()
  const { calls } = setup({}, host)
  assert.equal(await calls.session(), true)
  const first = calls.renew()
  assert.equal(calls.renew(), first)
  assert.equal(await first, "renewed")
  assert.deepEqual(events, ["session", "renew", "session"])
  after.abort()
  assert.equal(await calls.session(), false)
  assert.equal(await calls.renew(), "denied")
})

test("仅返回对象、未撤旧代、同族证明失效和失联都不能确认续期", async () => {
  for (const reason of ["uninstalled", "previous", "family", "lost", "changed"]) {
    const { host, state, original, next, before } = device()
    let requests = 0
    host.renew = async () => {
      requests++
      if (reason === "lost") throw Error()
      if (reason !== "previous") before.abort()
      if (reason !== "uninstalled") state.current = next
      return next
    }
    let current = true
    host.successor = () => reason !== "family" && current
    host.session = async () => { current = reason !== "changed"; return true }
    const { calls } = setup({}, host)
    assert.equal(await calls.renew(), "unknown")
    if (reason === "lost") {
      assert.equal(state.current, original)
      assert.equal(await calls.renew(), "unknown")
    }
    assert.equal(requests, 1)
  }
})

test("换登录后原会话的迟到核实和续期均不能确认新登录", async () => {
  const { host, state, before, next } = device()
  const wait = Promise.withResolvers(), entered = Promise.withResolvers()
  host.session = async () => { await wait.promise; return true }
  host.renew = async () => { entered.resolve(); await wait.promise; return next }
  const { calls } = setup({}, host)
  const reading = calls.session(), renewing = calls.renew()
  await entered.promise
  state.current = Object.freeze({ signal: new AbortController().signal })
  before.abort()
  wait.resolve()
  assert.equal(await reading, false)
  assert.equal(await renewing, "unknown")
})

test("退出先终止在途登录、会话核实与续期，独立保留退出未确认且不重发", async () => {
  const { host, original } = device()
  const sent = Promise.withResolvers(), delayed = Promise.withResolvers(), leaving = Promise.withResolvers()
  const renewing = Promise.withResolvers()
  host.session = () => delayed.promise
  host.renew = () => { renewing.resolve(); return delayed.promise }
  let exits = 0, stoppedAtExit
  host.logout = ref => {
    assert.equal(ref, original)
    stoppedAtExit = s.calls.lifetime.aborted
    exits++
    return leaving.promise
  }
  const s = setup({ send(_, attempt) { sent.resolve(attempt); return delayed.promise } }, host)
  const submit = s.request("loginWithSms")
  const login = submit(), reading = s.calls.session(), refresh = s.calls.renew()
  const attempt = await sent.promise
  await renewing.promise
  assert.equal(s.calls.lifetime.aborted, false)
  const exit = s.calls.logout()
  assert.equal(stoppedAtExit, true)
  assert.equal(s.host.signal.aborted, false)
  assert.equal(s.calls.logout(), exit)
  assert.equal(await reading, false)
  assert.equal(await refresh, "unknown")
  await assert.rejects(login, { code: "COMMIT_UNKNOWN" })
  await assert.rejects(submit(), { code: "FORBIDDEN" })
  assert.equal(await s.calls.check(attempt), "denied")
  assert.equal(await s.calls.renew(), "denied")
  delayed.resolve(reply(attempt))
  leaving.reject(Error())
  assert.equal(await exit, "unknown")
  assert.equal(await s.calls.logout(), "unknown")
  assert.equal(exits, 1)
  assert.equal(s.adopted.length, 0)
})

test("续期后退出须绑定实际后继，旧安装重授不恢复", async () => {
  const { host, next } = device()
  let ended
  host.logout = async ref => { ended = ref; return true }
  const s = setup({}, host)
  assert.equal(await s.calls.renew(), "renewed")
  assert.equal(await s.calls.logout(), "confirmed")
  assert.equal(ended, next)
  assert.equal(await s.calls.session(), false)
  const fresh = setup({}, { ...device().host, generation: "two" })
  assert.equal(await fresh.calls.session(), true)
  assert.equal(await s.calls.renew(), "denied")
})

test("未取得可用原代次不能续期或确认远端退出，装配失效后不调用原宿主", async () => {
  const { host, events } = device()
  host.currentSession = () => undefined
  const { calls } = setup({}, host)
  assert.equal(await calls.session(), false)
  assert.equal(await calls.renew(), "denied")
  assert.equal(await calls.logout(), "unknown")
  assert.deepEqual(events, ["logout"])
  const fresh = device()
  const s = setup({}, fresh.host)
  s.host.successor = () => true
  assert.equal(await s.calls.session(), false)
  assert.equal(await s.calls.renew(), "denied")
  const exit = s.calls.logout()
  assert.equal(s.calls.lifetime.aborted, true)
  assert.equal(await exit, "unknown")
  assert.deepEqual(fresh.events, [])
})

test("退出信号同时结束原尝试核对，迟到的接管判断不能恢复旧调用", async () => {
  const wait = Promise.withResolvers()
  const s = setup({ lookup: () => wait.promise, applies: () => true }, device().host)
  const attempt = Object.freeze({ ...context, ...roots[0], ...action, attemptId: locator })
  const checking = s.calls.check(attempt)
  const exiting = s.calls.logout()
  assert.equal(await checking, "denied")
  wait.resolve(reply(attempt))
  assert.equal(await exiting, "confirmed")
  assert.equal(await s.calls.check(attempt), "denied")
})
