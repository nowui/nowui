import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { showHost } from "../ui/show-host.mjs"
import { initialRead } from "./initial-read.mjs"
import { sessionReads } from "./session-reads.mjs"

function sample() {
  const context = Object.freeze({ target: "web" })
  const ticket = Object.freeze({ context, operationId: "read" })
  const query = Object.freeze({ kind: "query", operation: Object.freeze({}), body: "{}", project: x => x })
  const access = new AbortController(), origin = new AbortController(), view = new AbortController()
  const scope = Object.freeze({ ...ticket, signal: origin.signal })
  const grant = Object.freeze({ ticket, signal: access.signal, current: () => true })
  const { promise: result, resolve, reject } = Promise.withResolvers()
  const task = Object.freeze({ query, scope, grant, body: query.body, result, stop: new AbortController() })
  const host = { current: () => task }
  const slot = initialRead(() => host.current())
  return { query, scope, task, host, origin, access, view, slot, resolve, reject,
    claim: () => slot.claim(query, scope, query.body, view) }
}

test("领取前失败或放弃不产生未处理拒绝，获准领取者仍收到原任务的原错误", async () => {
  const waiting = sample(), dropped = sample()
  const failure = new Error("读取失败")
  assert(waiting.slot.keep(waiting.task))
  assert(!waiting.slot.keep(waiting.task))
  assert(dropped.slot.keep(dropped.task))
  dropped.slot.discard()
  dropped.reject(new Error("已放弃"))
  waiting.reject(failure)
  await turn()
  assert.equal(dropped.claim(), undefined)
  const read = waiting.claim()
  assert.equal(read.result, waiting.task.result)
  await assert.rejects(read.result, error => error === failure)
  assert.equal(waiting.claim(), undefined)
})

test("原查询、编码、冻结资格、作用域和任务均须匹配，错领不能再领", () => {
  for (const change of ["query", "scope", "body", "task", "throw", "discard"]) {
    const s = sample()
    const { task, host, slot, query, scope, view } = s
    assert(slot.keep(task))
    if (change === "task") host.current = () => Object.freeze({ ...task })
    if (change === "throw") host.current = () => { throw new Error() }
    if (change === "discard") host.current = () => { slot.discard(); return task }
    assert.equal(slot.claim(change === "query" ? Object.freeze({ ...query }) : query,
      change === "scope" ? Object.freeze({ ...scope }) : scope, change === "body" ? "{ }" : "{}", view), undefined)
    assert(task.stop.signal.aborted && !view.signal.aborted)
    assert.equal(s.claim(), undefined)
  }
  for (const change of ["early", "empty", "mutable", "wrongTicket", "wrongEncoding"]) {
    const { slot, task, claim } = sample()
    if (change === "early") slot.discard()
    if (change === "empty") assert.equal(claim(), undefined)
    const next = { ...task }
    if (change === "mutable") next.grant = { ...task.grant }
    if (change === "wrongTicket") next.scope = Object.freeze({ ...task.scope, operationId: "other" })
    if (change === "wrongEncoding") next.body = "{ }"
    assert(!slot.keep(Object.freeze(next)))
    assert(task.stop.signal.aborted)
  }
})

test("核权前取走唯一任务，重入、重复登记与另一窗口均不能再取", () => {
  const s = sample()
  assert(s.slot.keep(s.task))
  assert(!s.slot.keep(s.task))
  assert(!initialRead(() => s.task).keep(s.task))
  s.host.current = () => {
    assert.equal(s.claim(), undefined)
    return s.task
  }
  const read = s.claim()
  assert.equal(read.result, s.task.result)
  assert(read.current())
  s.host.current = () => undefined
  assert(!read.current())
  assert(s.view.signal.aborted && s.task.stop.signal.aborted)
})

test("接管在途或已就绪的原结果，撤销原票立即撤下已采纳帧，离页停止等待", async () => {
  for (const change of ["ticket", "scope", "hide"]) {
    const s = sample(), events = []
    assert(s.slot.keep(s.task))
    if (change === "ticket") s.resolve("ready")
    const host = {
      query: s.query, approved: () => true, report: assert.fail,
      capture(_, window, page, query) {
        let read
        page.record.addEventListener("abort", () => s.view.abort(), { once: true })
        return Object.freeze({ window, page, query, signal: s.view.signal,
          current: () => !read || read.current(),
          request(op, body) {
            assert.equal(op, query.operation)
            read = s.slot.claim(query, s.scope, body, s.view)
            return read.result
          } })
      },
      confirm: (_, t) => t, cover: (_, t) => t,
      adopt(_, t) { events.push("adopt"); return t },
      mask(_, t) { events.push("mask"); return t }
    }
    const page = showHost("build", s.query, host)("build", {}, (value, confirm) => {
      events.push(value)
      confirm?.()
      return true
    })
    assert(page.show() && !page.show())
    if (change === "hide") page.hide()
    s.resolve("ready")
    await turn()
    if (change === "hide") assert.deepEqual(events, [])
    else {
      assert.deepEqual(events, ["ready", "adopt"])
      s.task.stop.signal.addEventListener("abort", () => events.push("stop"))
      const owner = change === "ticket" ? s.access : s.origin
      owner.abort()
      assert.deepEqual(events, ["ready", "adopt", "mask", "", "stop"])
    }
    assert(s.task.stop.signal.aborted)
    page.dispose()
  }
})

test("退出、会话换代或仅撤销授权，同步停止未领首显并清空已绘视图", async () => {
  for (const change of ["logout", "shared", "renew", "permission"]) {
    const local = new AbortController(), generation = new AbortController()
    const original = Object.freeze({ signal: generation.signal })
    const other = Object.freeze({ signal: new AbortController().signal })
    let current = original
    const reads = sessionReads(local.signal, original, () => current)
    const s = sample(), waiting = reads.initialRead(() => s.task)
    assert(waiting.keep(s.task))
    const host = {
      query: s.query, approved: () => true, report: assert.fail,
      capture: (node, window, page, query) => Object.freeze({
        window, page, query, signal: node.signal ?? page.record, current: () => true,
        async request() { node.requests++; return "A" }
      }),
      confirm: (_, token) => token, cover: (_, token) => token,
      adopt(node, token) { node.adopted++; return token },
      mask(node, token) { node.masked++; return token }
    }
    function mount(scope, signal) {
      const node = { adopted: 0, masked: 0, requests: 0, signal }
      const slot = scope.showHost("build", s.query, host)("build", node, (text, confirm) => {
        node.text = text
        if (confirm) node.confirm = confirm
        return true
      })
      assert(slot.show())
      return { node, slot }
    }
    // 即使会话仍有效，原授权也可以同时撤销待领任务与两窗展示。
    const shared = change === "shared" ? local.signal : undefined
    const signal = change === "permission" ? s.task.grant.signal : shared
    const a = mount(reads, signal), b = mount(reads, signal)
    const c = mount(sessionReads(new AbortController().signal, other, () => other))
    await turn()
    a.node.confirm()
    await turn()
    assert.equal(a.node.adopted, 1)
    assert.equal(b.node.text, "A")
    if (change === "renew") { current = other; generation.abort() }
    else if (change === "permission") {
      b.node.confirm()
      s.access.abort()
    } else local.abort()
    assert(s.task.stop.signal.aborted)
    assert.equal(waiting.claim(s.query, s.scope, s.query.body, s.view), undefined)
    for (const { node, slot } of [a, b]) {
      assert.equal(node.text, "")
      assert.equal(node.masked, 1)
      assert(!slot.show())
      node.confirm()
    }
    s.reject(new Error("迟到"))
    c.node.confirm()
    await turn()
    assert.deepEqual([a.node.adopted, b.node.adopted, c.node.adopted], [1, 0, 1])
    assert.equal(c.node.text, "A")
    if (change === "permission") {
      const next = new AbortController()
      const old = b.node.confirm
      b.slot.hide()
      b.node.signal = next.signal
      assert(b.slot.show())
      await turn()
      old()
      await turn()
      assert.deepEqual([b.node.requests, b.node.adopted], [2, 0])
      b.node.confirm()
      await turn()
      assert.deepEqual([b.node.text, b.node.adopted], ["A", 1])
      next.abort()
      assert.equal(b.node.text, "")
      local.abort()
    }
    c.slot.dispose()
  }
})

test("沿原宿主方法读取，切换只停本窗，任职结束再停同任职的展示和待领首显", async () => {
  const session = Object.freeze({ signal: new AbortController().signal })
  const reads = sessionReads(new AbortController().signal, session, () => session)
  const s = sample()
  function bind(appointment) {
    const end = new AbortController()
    const origin = Object.freeze({
      session, application: "app", domain: "domain", account: "account", appointment, signal: end.signal
    })
    const role = reads.appointment(origin, () => origin)
    const host = Object.create({
      query: s.query, report: assert.fail,
      approved() { return this === host },
      capture(_, window, page) {
        return Object.freeze({
          origin, window, page, query: this.query, signal: page.record,
          current: () => true, request: async () => "visible"
        })
      },
      confirm: (_, token) => token, cover: (_, token) => token,
      adopt: (_, token) => token, mask: (_, token) => token
    })
    function mount() {
      const stop = new AbortController(), node = {}
      const display = role.display(stop.signal)
      const view = display.showHost("build", s.query, host)("build", node, (text, confirm) => {
        node.text = text
        confirm?.()
        return true
      })
      assert(view.show())
      return { node, stop, display }
    }
    return { origin, end, mount }
  }
  const a = bind("a"), b = bind("b")
  const one = a.mount(), two = a.mount(), peer = b.mount()
  const task = Object.freeze({ ...s.task, scope: Object.freeze({ ...s.scope, origin: a.origin }) })
  assert(two.display.initialRead(() => task).keep(task))
  const texts = () => [one, two, peer].map(view => view.node.text)
  await turn()
  assert.deepEqual(texts(), ["visible", "visible", "visible"])
  one.stop.abort()
  assert.deepEqual(texts(), ["", "visible", "visible"])
  assert(!task.stop.signal.aborted)
  a.end.abort()
  assert.deepEqual(texts(), ["", "", "visible"])
  assert(task.stop.signal.aborted)
  s.resolve("late")
  b.end.abort()
})

test("首次登记时已退出，原错误也有接收方，换代不能再领", async () => {
  const s = sample(), local = new AbortController()
  const original = Object.freeze({ signal: new AbortController().signal })
  let current = original
  const reads = sessionReads(local.signal, original, () => current)
  const slot = reads.initialRead(() => s.task)
  local.abort()
  assert(!slot.keep(s.task))
  assert(s.task.stop.signal.aborted)
  s.reject(new Error("已退出"))
  current = Object.freeze({ signal: new AbortController().signal })
  await turn()
  assert.equal(slot.claim(s.query, s.scope, s.query.body, s.view), undefined)
  assert.throws(() => sessionReads(new AbortController().signal, original, () => current))
})
