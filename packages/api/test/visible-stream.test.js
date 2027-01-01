import assert from "node:assert/strict"
import test from "node:test"
import { visibleStream } from "../dist/visible-stream.js"

const context = Object.freeze({ target: "web", buildId: "build" })
const frame = (...args) => Uint8Array.of(...args)
const row = (id, revision, value = id) => ({ id, revision, value })
const snapshot = { kind: "snapshot", at: "base", rows: [row("a", 1n), row("b", 1n)] }
const change = { kind: "changes", previous: "base", at: "next",
  rows: [row("a", 2n, "new"), row("b", 2n, null)] }

function fixture(options = {}) {
  const lifetime = new AbortController()
  const applied = []
  let isolated = 0
  const frames = [snapshot, change, { kind: "hint" }]
  const host = {
    timeoutMs: 1000,
    authorizeStream(ticket) {
      assert.ok(Object.isFrozen(ticket.context))
      assert.deepEqual(ticket.context, { purpose: "realtime", context, revision: "r", generation: "g" })
      return { ticket, signal: lifetime.signal, current: () => true }
    },
    decode: (_, bytes) => frames[bytes[0]],
    prepare: async (_, batch) => () => { applied.push(batch); return true },
    isolate() { isolated++ },
    ...options
  }
  const stream = visibleStream(context, "visible", "r", "g", host)
  return { lifetime, stream, frames, applied, isolated: () => isolated }
}

test("失效提示不推进，旧页只补缺少的行，删除不复活", async () => {
  const { stream, frames, applied, isolated } = fixture()
  const link = stream.connect()
  assert.equal(await link.receive(frame(0)), "applied")
  assert.equal(await link.receive(frame(2)), "refresh")
  assert.equal(link.resume(), "base")
  assert.equal(await link.receive(frame(1)), "applied")
  assert.equal(await link.receive(frame(1)), "duplicate")
  frames.push({ kind: "page", at: "base", rows: [...snapshot.rows, row("c", 1n)] })
  assert.equal(await link.receive(frame(3)), "applied")
  assert.equal(applied.length, 3)
  assert.deepEqual(applied.at(-1).rows, [row("c", 1n)])
  assert.equal(link.resume(), "next")
  frames.push({ ...change, previous: "missing", at: "later" })
  assert.equal(await link.receive(frame(4)), "resnapshot")
  assert.equal(isolated(), 1)
  assert.equal(stream.connect().resume(), undefined)
})

test("接续仅用已应用位置，重连使旧连接迟到的准备结果失效", async () => {
  const gate = Promise.withResolvers()
  let commits = 0
  const { stream } = fixture({
    prepare: async (_, batch) => {
      if (batch.kind === "changes") await gate.promise
      return () => { commits++; return true }
    }
  })
  const first = stream.connect()
  await first.receive(frame(0))
  const pending = first.receive(frame(1))
  assert.equal(first.resume(), "base")
  const second = stream.connect()
  assert.equal(await pending, "closed")
  gate.resolve()
  assert.equal(await first.receive(frame(1)), "closed")
  assert.equal(second.resume(), "base")
  assert.equal(commits, 1)
  assert.equal(await second.receive(frame(1)), "applied")
  second.disconnect()
  assert.equal(stream.connect().resume(), "next")
  assert.equal(commits, 2)
})

test("普通读资格不能订阅，授权换代后隔离旧视图并拒绝旧票", async () => {
  const normal = ticket => ({ ticket, signal: new AbortController().signal, current: () => true })
  assert.equal(fixture({ authorize: normal, authorizeStream: undefined }).stream, undefined)
  const old = normal(Object.freeze({}))
  assert.equal(fixture({ authorizeStream: () => old }).stream, undefined)
  const gate = Promise.withResolvers()
  const { stream, lifetime, isolated } = fixture({ prepare: () => gate.promise })
  const link = stream.connect()
  const read = link.receive(frame(0))
  lifetime.abort()
  assert.equal(await read, "closed")
  gate.resolve(() => assert.fail())
  assert.equal(stream.connect(), undefined)
  assert.equal(isolated(), 1)
})

test("慢消费、并行溢出与超长帧断开，保留最后确认位置", async () => {
  const { stream } = fixture({ timeoutMs: 30,
    prepare: async (_, batch) => batch.kind === "snapshot" ? () => true : new Promise(() => {}) })
  const link = stream.connect()
  assert.equal(await link.receive(frame(0)), "applied")
  assert.equal(await link.receive(frame(1)), "closed")
  const next = stream.connect()
  assert.equal(next.resume(), "base")
  const pending = next.receive(frame(1))
  assert.equal(await next.receive(frame(1)), "disconnected")
  assert.equal(await pending, "closed")
  assert.equal(await stream.connect().receive(new Uint8Array(262145)), "disconnected")
  assert.equal(stream.connect().resume(), "base")
})

test("不完整、不可比较、记录过多或消费者未确认都须重取快照", async () => {
  for (const batch of [null, { ...snapshot, rows: [row("a", undefined)] },
    { ...snapshot, rows: Array.from({ length: 1025 }, (_, i) => row(String(i), 1n)) }, snapshot]) {
    const { stream, frames, isolated } = fixture({ prepare: async () => () => false })
    frames.push(batch)
    assert.equal(await stream.connect().receive(frame(3)), "resnapshot")
    assert.equal(isolated(), 1)
    assert.equal(stream.connect().resume(), undefined)
  }
})

test("同步应用期间换连接，旧回调不能清空或推进新连接的断点", async () => {
  let next
  const { stream } = fixture({
    prepare: async (_, batch) => () => {
      if (batch.kind === "changes") next = stream.connect()
      return true
    }
  })
  const first = stream.connect()
  await first.receive(frame(0))
  assert.equal(await first.receive(frame(1)), "closed")
  assert.equal(next.resume(), "base")
})
