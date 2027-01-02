import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { fileReader, fileUpload, fileInspector } from "../dist/file-transfer.js"

const hash = x => createHash("sha256").update(x).digest("hex")
const context = Object.freeze({ target: "app", buildId: "build" })
const bytes = Uint8Array.of(1, 2, 3, 4, 5)
const file = { file: "ref", binding: "store", version: "original", length: 5, digest: hash(bytes) }
const slice = bytes.slice(1, 4)
const range = { start: 1, end: 3, digest: hash(slice) }
const limits = { maxParts: 3, blockBytes: 5, totalBytes: 10, slots: 2, inFlightBytes: 5, calls: 8, timeoutMs: 1000 }
function authority(stop = new AbortController()) {
  return ticket => ({ ticket, signal: stop.signal, current: () => true })
}
function partial(body, at = "bytes 1-3/5") {
  return new Response(body, { status: 206, headers: { "Content-Range": at } })
}
function reader(response, actual = file, purpose = "download") {
  return fileReader(context, file, purpose, limits, {
    authorizeFile: ticket => ticket.context.purpose === "download" ? authority()(ticket) : null,
    read: async ticket => ({ ticket, actual, response })
  })
}

test("整件和闭区间各核真实版本、范围、字节及用途", async () => {
  assert.deepEqual(await reader(new Response(bytes)).read(), bytes)
  assert.deepEqual(await reader(partial(slice)).read(range), slice)
  for (const response of [new Response(slice), partial(slice, "bytes 1-3/6"),
    partial(bytes.slice(0, 3)), partial(slice.slice(1)), partial(bytes)]) {
    await assert.rejects(reader(response).read(range))
  }
  for (const key of ["binding", "file", "version"]) {
    await assert.rejects(reader(partial(slice), { ...file, [key]: "other" }).read(range))
  }
  await assert.rejects(reader(null, file, "preview").read(range), /未获准/)
})

test("零长度仍须读到结束，读取限额累计，不自动拆单", async () => {
  const empty = { ...file, length: 0, digest: hash(new Uint8Array()) }
  let calls = 0
  const client = fileReader(context, empty, "preview", { ...limits, totalBytes: 0 }, {
    authorizeFile: authority(),
    read: async ticket => ({ ticket, actual: empty, response: new Response(++calls === 1 ? "" : bytes) })
  })
  assert.equal((await client.read()).length, 0)
  await assert.rejects(client.read())
  await assert.rejects(client.read(range))
  assert.equal(calls, 2)
  const usage = fileReader(context, file, "download", limits, {
    authorizeFile: authority(), read: async ticket => ({ ticket, actual: file, response: new Response(bytes) })
  })
  await usage.read()
  await usage.read()
  await assert.rejects(usage.read(), /超限/)
})

test("读满未结束时仍占预算，撤权立即取消，不交付旧数据", async () => {
  const stop = new AbortController()
  let cancelled = 0
  const client = fileReader(context, file, "download", limits, {
    authorizeFile: authority(stop),
    read: async ticket => ({ ticket, actual: file, response: new Response(new ReadableStream({
      start(c) { c.enqueue(bytes) }, cancel() { cancelled++ }
    })) })
  })
  const pending = client.read()
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(client.read(range), /超限/)
  stop.abort()
  await assert.rejects(pending)
  assert.equal(cancelled, 1)
})

const parts = [bytes.slice(0, 2), bytes.slice(2, 4), bytes.slice(4)]
const plan = { upload: "original", partBytes: 2, digests: parts.map(hash) }
function evidence(ticket) {
  const { source: actual, upload, part, range } = ticket.context
  return { ticket, actual, upload, part, digest: range?.digest ?? actual.digest }
}

test("只续原上传的未确认片，完成失联后按原版本独立只读核对", async () => {
  const sent = []
  const host = {
    authorizeFile: authority(),
    reserve: async ticket => sent.includes(ticket.context.part) ? null : ticket,
    async send(ticket, data) {
      const { part } = ticket.context
      sent.push(part)
      if (part === null) throw Error()
      assert.deepEqual(data, parts[part])
      return evidence(ticket)
    },
    inspect: async ticket => sent.includes(ticket.context.part) ? evidence(ticket) : null
  }
  const first = fileUpload(context, file, plan, limits, host)
  await assert.rejects(first.submit(0, parts[1]))
  await assert.rejects(first.submit(null, null))
  assert.equal(await first.submit(1, parts[1]), "confirmed")
  assert.equal(await first.submit(1, parts[1]), "inspect")
  assert.equal(await first.submit(0, parts[0]), "confirmed")
  const resumed = fileUpload(context, file, plan, limits, host)
  for (const part of [0, 1]) assert.equal(await resumed.inspect(part), "confirmed")
  assert.equal(await resumed.submit(2, parts[2]), "confirmed")
  assert.equal(await resumed.submit(null, null), "unknown")
  assert.equal(await resumed.submit(null, null), "inspect")
  const check = fileInspector(context, file, plan, limits, { authorizeFile: authority(), inspect: host.inspect })
  assert.equal("submit" in check, false)
  assert.equal(await check.inspect(null), "confirmed")
  assert.deepEqual(sent, [1, 0, 2, null])
})

test("原片占用后撤权不得实发，错片与错摘要不可作为确认", async () => {
  const stop = new AbortController()
  let sends = 0
  const writer = fileUpload(context, file, plan, limits, {
    authorizeFile: authority(stop),
    reserve: async ticket => { stop.abort(); return ticket },
    inspect: async () => null, send: async () => { sends++ }
  })
  await assert.rejects(writer.submit(0, parts[0]))
  assert.equal(sends, 0)
  for (const change of [{ upload: "other" }, { part: 1 }, { digest: hash(bytes) }]) {
    const check = fileInspector(context, file, plan, limits, {
      authorizeFile: authority(), inspect: async ticket => ({ ...evidence(ticket), ...change })
    })
    await assert.rejects(check.inspect(0))
  }
})

test("同一片并发和重启后遇到原占用都不能重发", async () => {
  let sent = 0
  const host = {
    authorizeFile: authority(), inspect: async () => null,
    reserve: async ticket => sent ? null : ticket,
    send: async () => { sent++; return null }
  }
  assert.throws(() => fileUpload(context, file, plan, { ...limits, maxParts: 2 }, host))
  const writer = fileUpload(context, file, plan, limits, host)
  const outcomes = await Promise.all([writer.submit(0, parts[0]), writer.submit(0, parts[0])])
  assert.deepEqual(outcomes.sort(), ["inspect", "unknown"])
  await assert.rejects(writer.submit(0, parts[1]))
  const restart = fileUpload(context, file, plan, limits, host)
  assert.equal(await restart.inspect(0), "unknown")
  assert.equal(await restart.submit(0, parts[0]), "inspect")
  assert.equal(sent, 1)
})

test("旧调用撤销后宿主未结束，不提前释放在途额度", async () => {
  const stop = new AbortController()
  const late = Promise.withResolvers()
  let calls = 0
  const client = fileReader(context, file, "download", limits, {
    authorizeFile: ticket => authority(calls ? undefined : stop)(ticket),
    async read(ticket) {
      if (++calls === 1) await late.promise
      return { ticket, actual: file, response: new Response(bytes) }
    }
  })
  const pending = client.read()
  stop.abort()
  await assert.rejects(pending)
  await assert.rejects(client.read(), /超限/)
  late.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await client.read(), bytes)
  assert.equal(calls, 2)
})

test("文件暂空后继续核完整长度和摘要，连续空块期间撤权只取消一次", async () => {
  for (const revoke of [false, true]) {
    const stop = new AbortController()
    let pulls = 0, cancels = 0
    const body = new ReadableStream({
      pull(c) {
        if (++pulls === 1) {
          if (revoke) setTimeout(() => stop.abort(), 0)
          c.enqueue(bytes.slice(0, 2))
        } else if (pulls <= (revoke ? 64 : 4)) c.enqueue(new Uint8Array())
        else {
          c.enqueue(bytes.slice(2))
          c.close()
        }
      },
      cancel() { cancels++ }
    }, { highWaterMark: 0 })
    const client = fileReader(context, file, "download", limits, {
      authorizeFile: authority(stop),
      read: async ticket => ({ ticket, actual: file, response: new Response(body) })
    })
    if (revoke) {
      await assert.rejects(client.read(), /未确认/)
      assert(pulls < 64)
    } else assert.deepEqual(await client.read(), bytes)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(cancels, revoke ? 1 : 0)
    assert.equal(body.locked, false)
  }
})

test("等待读取结束时撤权，底层取消完成后才可复用槽位", async () => {
  const stop = new AbortController()
  const cleanup = Promise.withResolvers()
  let reads = 0, cancels = 0
  const client = fileReader(context, file, "preview", { ...limits, slots: 1, inFlightBytes: 10 }, {
    authorizeFile: ticket => authority(reads ? undefined : stop)(ticket),
    async read(ticket) {
      const body = ++reads === 1 ? new ReadableStream({
        start(controller) { controller.enqueue(bytes) },
        cancel() { cancels++; return cleanup.promise }
      }) : bytes
      return { ticket, actual: file, response: new Response(body) }
    }
  })
  const first = client.read()
  await new Promise(resolve => setImmediate(resolve))
  stop.abort()
  await assert.rejects(first)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancels, 1)
  await assert.rejects(client.read(), /超限/)
  assert.equal(reads, 1)
  cleanup.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await client.read(), bytes)
})
