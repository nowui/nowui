import assert from "node:assert/strict"
import test from "node:test"
import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { archivedReceiptCheck } from "../dist/archived-receipt.js"
import { candidate, receiptCandidate } from "../dist/candidate.js"
import { generateReceipts } from "../dist/generate.js"
import { createClient } from "../dist/client.js"
import { receiptCheck, receiptWrite, receipts } from "../dist/receipt.js"
import { commandErrors } from "../dist/error-codes.js"
import { commands } from "../dist/submit.js"

const context = Object.freeze({
  providerApplicationId: "provider", consumerProjectId: "consumer", target: "web",
  buildId: "build", candidateId: "candidate"
})
const command = {
  kind: "command", operationId: "update", recovery: "receipt", errors: Object.keys(commandErrors), output: { kind: "void" },
  input: { kind: "batchUpdate", name: "items", minItems: 1, maxItems: 100, fields: [
    { name: "id" }, { name: "version" }, { name: "value", kind: "integer", nullable: true, optional: true }
  ] }
}
const input = { items: [2, 1].map(i => ({
  id: "00000000-0000-4000-8000-00000000000" + i, version: 9007199254740993n, value: i === 1 ? 0 : null
})) }
const service = { domain: "domain", environment: "test", targetDigest: "a".repeat(64),
  epoch: "12345678-1234-4000-8000-000000000001", normalization: 1, capability: { kind: "update" } }
const installed = { context, command, service }
const history = {
  ...service, subject: "subject", appointment: "appointment", scope: "scope",
  revision: "original", actionId: "action"
}

function fixture() {
  const client = createClient()
  const epoch = new AbortController()
  const grant = ticket => ({ ticket, signal: epoch.signal, current: () => true })
  const events = []
  let stored
  const authority = {
    authorizeCheck(type, ticket) {
      assert.deepEqual(type, { providerApplicationId: "provider", operationId: "update" })
      return grant(ticket)
    },
    history: () => history
  }
  const writer = {
    ...authority, authorize: grant,
    async digest(ticket, body) {
      events.push("digest")
      const { items } = JSON.parse(body)
      assert.deepEqual(items, input.items.map(row => ({ ...row, version: String(row.version) })))
      return "protected-digest"
    },
    async register(tickets, record) {
      assert.notEqual(tickets.write, tickets.check)
      assert.ok(Object.isFrozen(record))
      events.push("register")
      if (stored) return "existing"
      stored = JSON.stringify(record)
      return record
    },
    async submit(tickets, record) {
      assert.equal(JSON.stringify(record), stored)
      events.push("submit")
      return { record, state: "committed", retained: true }
    }
  }
  const reader = {
    ...authority,
    async restore() {
      const record = JSON.parse(stored)
      Object.freeze(record.capability)
      return Object.freeze(record)
    },
    async lookup(ticket, record) {
      events.push("lookup")
      return { record, state: "committed", retained: true }
    }
  }
  const update = client.operation(receiptWrite(installed, writer))
  return { writer, reader, events, epoch, send: value => client.request(update, value) }
}

test("无输出回执更新必须与输入形状一致，普通提交不能代发", async () => {
  const { writer } = fixture()
  for (const patch of [{ recovery: null }, { kind: "query" }, { authentication: true },
    { input: { kind: "batchDelete" } }, { output: { kind: "list" } }]) {
    assert.throws(() => receiptWrite({ ...installed, command: { ...command, ...patch } }, writer), TypeError)
  }
  const client = createClient()
  const { operationId, input: batch, output } = command
  for (const invalid of [command, { operationId, input: batch, output, recovery: "receipt" },
    { operationId, input: batch, output, extra: true }]) {
    const update = client.operation(commands(context, writer)(invalid))
    await assert.rejects(client.request(update, input), { code: "FORBIDDEN" })
  }
})

test("独立核对权先于输入，非法批次、登记未确认和登记后撤权都不发送", async () => {
  const { writer, send, events, epoch } = fixture()
  await assert.rejects(send({ items: [input.items[0], input.items[0]] }), {
    code: "INVALID_INPUT", inputIndex: 1, fieldPath: "items.id"
  })
  const grant = writer.authorizeCheck
  writer.authorizeCheck = () => undefined
  let touched = false
  await assert.rejects(send(new Proxy({}, { getPrototypeOf() { touched = true } })), { code: "FORBIDDEN" })
  assert.equal(touched, false)
  assert.deepEqual(events, [])
  writer.authorizeCheck = grant
  writer.register = async (_, record) => ({ ...record })
  await assert.rejects(send(input), { code: "EXECUTION_FAILED" })
  writer.register = async () => { throw Error("internal") }
  await assert.rejects(send(input), { message: "EXECUTION_FAILED" })
  writer.register = async (_, record) => { epoch.abort(); return record }
  await assert.rejects(send(input), { code: "FORBIDDEN" })
  assert.equal(events.includes("submit"), false)
})

test("写入复核中同步撤销核对资格，发送前阻断，提交后保留事实", async () => {
  for (const stage of ["register", "submit"]) {
    const { writer, send, epoch, events } = fixture()
    writer.authorize = ticket => ({
      ticket, signal: new AbortController().signal,
      current() {
        if (events.at(-1) === stage) epoch.abort()
        return true
      }
    })
    const sent = stage === "submit"
    await assert.rejects(send(input), sent
      ? { code: "EXECUTION_FAILED", outcome: "committed" }
      : { code: "FORBIDDEN" })
    assert.equal(events.filter(name => name === "submit").length, Number(sent))
  }
})

test("同动作并发登记只提交一次，保留原序，重启仅凭最小登记查原键", async () => {
  const { send, reader, events } = fixture()
  const results = await Promise.allSettled([send(input), send(input)])
  assert.equal(results.find(r => r.status === "rejected").reason.code, "COMMIT_UNKNOWN")
  assert.deepEqual(results.find(r => r.status === "fulfilled"), { status: "fulfilled", value: undefined })
  assert.deepEqual(events, ["digest", "digest", "register", "register", "submit"])
  const { intentId, ...registered } = await reader.restore()
  assert.match(intentId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(registered, { ...context, ...history, operationId: "update", digest: "protected-digest" })
  assert.equal(await receiptCheck(installed, reader)(), "committed")
  assert.equal(events.at(-1), "lookup")
})

test("无任职须显式登记 null，恢复只接受原任职，重聘不沿用旧登记", async () => {
  const assignments = [null, "first", "rehired"]
  for (const original of assignments) {
    const { writer, reader, send, events } = fixture()
    writer.history = () => ({ ...history, appointment: original })
    await send(input)
    assert.equal((await reader.restore()).appointment, original)
    for (const appointment of assignments) {
      reader.history = () => ({ ...history, appointment })
      assert.equal(await receiptCheck(installed, reader)(), appointment === original ? "committed" : "denied")
    }
    assert.deepEqual(events, ["digest", "register", "submit", "lookup"])
  }
})

test("任职缺项或无效不能视为无任职，其他身份项仍必填", async () => {
  const { writer, reader, send, events } = fixture()
  const { appointment, ...rest } = history
  for (const invalid of [rest, { ...rest, appointment: undefined }, { ...rest, appointment: "" },
    { ...rest, appointment: null, subject: null }]) {
    writer.history = reader.history = () => invalid
    await assert.rejects(send(input), { code: "FORBIDDEN" })
    assert.equal(await receiptCheck(installed, reader)(), "denied")
  }
  assert.deepEqual(events, [])
})

test("失联、查无、受理中和终态独立核对，回执错配不交付，不重发", async () => {
  const { writer, reader, send, events } = fixture()
  let original
  writer.submit = async (_, record) => { original = record; throw Error() }
  await assert.rejects(send(input), { code: "COMMIT_UNKNOWN" })
  const check = receiptCheck(installed, reader)
  for (const state of ["missing", "unknown", "accepted", "started", "terminated", "committed"]) {
    reader.lookup = async (_, record) => {
      assert.deepEqual(record, original)
      return { record, state, retained: true }
    }
    assert.equal(await check(), state === "missing" ? "unknown" : state)
  }
  reader.lookup = async () => ({ record: original, state: "committed", retained: true })
  assert.equal(await check(), "unknown")
  reader.lookup = async (_, record) => ({ record, state: "committed", retained: false })
  assert.equal(await check(), "commitNotStored")
  assert.deepEqual(events, ["digest", "register"])
})

test("原登记的主体、范围、目标和合同必须同版，等待时撤权丢弃迟到交付", async () => {
  const { send, reader, epoch, events } = fixture()
  await send(input)
  const record = await reader.restore()
  for (const field of [...Object.keys(context), ...Object.keys(history), "operationId"]) {
    reader.restore = async () => Object.freeze({ ...record, [field]: "changed" })
    const incompatible = ["buildId", "candidateId", "normalization", "epoch", "targetDigest", "capability"].includes(field)
    assert.equal(await receiptCheck(installed, reader)(), incompatible ? "incompatible" : "denied")
  }
  assert.equal(events.includes("lookup"), false)
  reader.restore = async () => record
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  reader.lookup = async () => { started.resolve(); return pending.promise }
  const result = receiptCheck(installed, reader)()
  await started.promise
  epoch.abort()
  assert.equal(await result, "denied")
  pending.resolve({ record, state: "committed", retained: true })
})

test("不能把终态留存失败当作已交付，也不抹去确认提交的事实", async () => {
  const { send, writer } = fixture()
  writer.submit = async (_, record) => ({ record, state: "committed", retained: false })
  await assert.rejects(send(input), { code: "EXECUTION_FAILED", outcome: "committed" })
})

test("缺登记或核对能力不能装配，缺原键或混入额外内容不得调用核对服务", async () => {
  const { writer, reader, send, events } = fixture()
  assert.throws(() => receiptWrite(installed, { ...writer, register: undefined }), TypeError)
  assert.throws(() => receiptCheck(installed, { ...reader, lookup: undefined }), TypeError)
  await send(input)
  const original = await reader.restore()
  const check = receiptCheck(installed, reader)
  for (const value of [undefined, { ...original, intentId: "" }, { ...original, extra: true }]) {
    reader.restore = async () => Object.freeze(value)
    assert.equal(await check(), "unknown")
  }
  assert.equal(events.includes("lookup"), false)
})

function fixtureSource() {
  const fields = [
    { name: "id", kind: "uuid", nullable: false, optional: false },
    { name: "version", kind: "version", nullable: false, optional: false },
    { name: "value", kind: "integer", min: 0, nullable: true, optional: true }
  ]
  const source = {
    formatVersion: 1, candidateId: "", providerApplicationId: randomUUID(), consumerProjectId: randomUUID(),
    target: "web", buildId: "0".repeat(64), maxRequestBytes: 262144, maxResponseBytes: 262144,
    operations: [{ ...command, input: { ...command.input, fields }, operationId: randomUUID(), name: "update" }]
  }
  source.candidateId = createHash("sha256").update(JSON.stringify(source)).digest("hex")
  return JSON.stringify(source)
}

test("无服务证明的候选不可进入普通生成器", () => {
  const bytes = fixtureSource()
  const source = JSON.parse(bytes)
  assert.throws(() => candidate(bytes), /不支持承诺恢复的命令/)
  const approval = { approve: c => c, approveCheck: (_, type) => type, history: () => service }
  for (const name of Object.keys(approval)) {
    assert.throws(() => receiptCandidate(bytes, { ...approval, [name]: () => undefined }))
  }
  const accepted = receiptCandidate(bytes, approval)
  assert.equal(accepted.installation(source.operations[0].operationId).command.recovery, "receipt")
  assert.equal(accepted.installation(randomUUID()), undefined)
})

test("原登记终止只交付本操作确有的错误，未持久确认或归属不符保留未知", async () => {
  for (const [code, expected] of [["CONFLICT", "CONFLICT"], ["FORBIDDEN", "FORBIDDEN"],
    ["COMMIT_UNKNOWN", "EXECUTION_FAILED"], ["UNDECLARED", "EXECUTION_FAILED"], [undefined, "EXECUTION_FAILED"]]) {
    const { send, writer } = fixture()
    writer.submit = async (_, record) => ({ record, code, state: "terminated", retained: true })
    await assert.rejects(send(input), { code: expected })
  }
  for (const retained of [true, false]) {
    const { send, writer } = fixture()
    writer.submit = async (_, record) => ({
      record: retained ? { ...record } : record, code: "CONFLICT", state: "terminated", retained
    })
    await assert.rejects(send(input), { code: "COMMIT_UNKNOWN" })
  }
})

test("封存须有独立确认，普通核对不能据此认定未执行", async () => {
  const { send, reader } = fixture()
  await send(input)
  const check = receiptCheck(installed, reader)
  reader.lookup = async (_, record) => ({ record, state: "sealed", retained: true })
  assert.equal(await check(), "unknown")
  reader.confirmSeal = (_, record, proof) => record === proof.record
  assert.equal(await check(), "sealed")
  reader.lookup = async (_, record) => ({ record, state: "sealed", retained: false })
  assert.equal(await check(), "unknown")
})

test("安装批准不能替代每次历史核准，目标库或历史切换后拒绝调用", async () => {
  const { send, writer, reader, events } = fixture()
  await send(input)
  for (const change of [{ epoch: "00000000-0000-0000-0000-000000000000" },
    { epoch: crypto.randomUUID() }, { normalization: 2 }, { domain: "other" }, { environment: "other" },
    { targetDigest: "b".repeat(64) }]) {
    reader.history = writer.history = () => ({ ...history, ...change })
    await assert.rejects(send(input), { code: "FORBIDDEN" })
    assert.equal(await receiptCheck(installed, reader)(), "denied")
  }
  assert.deepEqual(events, ["digest", "register", "submit"])
})

test("交付前与实装后逐根重新核准，代次变化不交付，实装必须逐文件相符", async t => {
  const root = await mkdtemp(join(tmpdir(), "receipt-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, "candidate.json"), destination = join(root, "out")
  const bytes = fixtureSource()
  await writeFile(source, bytes)
  const authority = {
    approve: c => c, approveCheck: (_, type) => type, history: () => service, generation: () => "private-revision"
  }
  for (const name of Object.keys(authority)) {
    let calls = 0
    const changed = { ...authority, [name]: (...args) => {
      if (++calls === 1) return authority[name](...args)
      if (name === "generation") return "other"
      if (name === "history") return { ...service, epoch: randomUUID() }
    } }
    await assert.rejects(generateReceipts(source, destination, changed))
    assert.equal(calls, 2)
    assert.deepEqual(await readdir(root), ["candidate.json"])
  }
  const verify = await generateReceipts(source, destination, authority)
  const metadata = join(destination, "package.json")
  const manifest = await readFile(metadata, "utf8")
  await writeFile(metadata, manifest.replace("true", "tr ue"))
  await assert.rejects(verify(destination))
  await writeFile(metadata, JSON.stringify(JSON.parse(manifest)))
  const verified = await verify(destination)
  assert.equal(verified.roots[0].generation, "private-revision")
  const entry = await readFile(join(destination, "index.js"), "utf8")
  assert.match(entry, /bindReceipt/)
  assert.doesNotMatch(entry, /bindCommand|private-revision/)
  authority.approveCheck = () => undefined
  await assert.rejects(verify(destination))
  authority.approveCheck = (_, type) => type
  await writeFile(join(destination, "receipt.js"), " ")
  await assert.rejects(verify(destination))
})

test("只读入口由宿主接管，原安装撤权后不得复活", async () => {
  const { writer, reader, events } = fixture()
  let check, host
  const assembly = receipts(context, (context, type) => {
    host = {
      ...writer, ...reader, context, type, generation: "first", service, signal: new AbortController().signal,
      current: generation => generation === host.generation, install: callback => check = callback
    }
    return host
  })
  const client = createClient()
  const update = client.operation(assembly.operation(command))
  await assert.rejects(client.request(update, input), { code: "FORBIDDEN" })
  assembly.activate()
  await client.request(update, input)
  assert.equal(await check(), "committed")
  host.generation = "next"
  assert.equal(await check(), "denied")
  host.generation = "first"
  await assert.rejects(client.request(update, input), { code: "FORBIDDEN" })
  assert.deepEqual(events, ["digest", "register", "submit", "lookup"])
})

test("同包后一个根未完成核对接管时，已挂接的根也不能使用", async () => {
  const { writer, reader, events } = fixture()
  let first
  const assembly = receipts(context, (context, type) => ({
    ...writer, ...reader, context, type, generation: "current", service, signal: new AbortController().signal,
    current: () => true, install(check) { if (!first) return first = check }
  }))
  assembly.operation(command)
  assembly.operation({ ...command, operationId: "second" })
  assert.throws(assembly.activate)
  assert.equal(await first(), "denied")
  assert.throws(assembly.activate)
  assert.deepEqual(events, [])
})

test("更新历史必须明确属于更新，不能借用创建或仅凭规范化版本", () => {
  const source = fixtureSource()
  for (const capability of [undefined, null, { kind: "update", extra: true },
    { kind: "create", installationId: "a".repeat(64), parentKeyId: randomUUID() }]) {
    assert.throws(() => receiptCandidate(source, {
      approve: c => c, approveCheck: (_, type) => type, history: () => ({ ...service, capability })
    }))
  }
})

test("跨版核对仅沿已批准方向读取原登记，等待后重核两端资格", async () => {
  const next = Object.freeze({ ...context, buildId: "next", candidateId: "next-candidate" })
  const current = { ...installed, context: next }
  const { reader, send, events } = fixture()
  await send(input)
  const record = await reader.restore()
  for (const mode of ["allow", "reverse", "prior", "current", "revision", "history", "revoke", "renew", "lost"]) {
    const epoch = new AbortController()
    let reads = 0, restores = 0, allowed = true
    const host = {
      ...reader, context: next, generation: "first", signal: epoch.signal,
      current: generation => generation === "first",
      approveArchive(pair, ticket) {
        if (!allowed || mode === "reverse" || pair.from !== context || pair.to !== next ||
            pair.operationId !== command.operationId || pair.generation !== "first" || ticket.context !== next) return
        return pair
      },
      authorizeCheck(root, ticket) {
        if (mode === "prior" && ticket.context === context || mode === "current" && ticket.context === next) return
        return reader.authorizeCheck(root, ticket)
      },
      history(ticket) {
        if (ticket.context === next && mode === "revision") return { ...history, revision: "other" }
        if (mode === "history" && reads) return { ...history, targetDigest: "b".repeat(64) }
        return history
      },
      async restore(ticket) {
        assert.equal(ticket.context, context)
        restores++
        return record
      },
      async lookupArchived(pair, active, original, saved) {
        assert.equal(pair.to, active.context)
        assert.equal(pair.from, original.context)
        assert.equal(saved, record)
        reads++
        if (mode === "revoke") allowed = false
        if (mode === "renew") host.generation = "second"
        if (mode === "lost") throw new Error()
        return { record, state: "committed", retained: true }
      }
    }
    const check = archivedReceiptCheck(installed, current, host)
    assert.equal(await check(), mode === "allow" ? "committed" : mode === "lost" ? "unknown" : "denied", mode)
    assert.equal(reads, +["allow", "history", "revoke", "renew", "lost"].includes(mode), mode)
    assert.equal(restores, reads)
    host.generation = "first"
    if (mode === "renew") assert.equal(await check(), "denied")
    epoch.abort()
    assert.equal(await check(), "denied")
    assert.equal(restores, reads)
  }
  assert.deepEqual(events, ["digest", "register", "submit"])
})

test("跨版核对在任一安装复核点撤销原票，之后不得读原键或交付", async () => {
  const { reader, send } = fixture()
  await send(input)
  const next = Object.freeze({ ...context, buildId: "next", candidateId: "next" })
  async function run(revokeAt) {
    const prior = new AbortController(), signal = new AbortController().signal
    let calls = 0, readAfterAbort = false
    const check = archivedReceiptCheck(installed, { ...installed, context: next }, {
      ...reader, context: next, generation: "current", signal,
      current() {
        if (++calls === revokeAt) prior.abort()
        return true
      },
      approveArchive: pair => pair,
      authorizeCheck: (_, ticket) => ({
        ticket, signal: ticket.context === context ? prior.signal : signal, current: () => true
      }),
      lookupArchived(pair, current, original, record) {
        readAfterAbort = prior.signal.aborted
        return reader.lookup(original, record)
      }
    })
    const outcome = await check()
    assert.equal(readAfterAbort, false)
    assert.equal(outcome, revokeAt ? "denied" : "committed")
    return calls
  }
  // 按正常路径实际经过的检查点重放，不把宿主回调次数写入合同。
  const count = await run()
  for (let at = 1; at <= count; at++) await run(at)
})

test("同构建、异端、合同或服务历史不连续及借用更新资格的创建不得装入跨版核对", () => {
  const next = Object.freeze({ ...context, buildId: "next", candidateId: "second" })
  const current = { ...installed, context: next }
  const reject = (old, now) => assert.throws(() => archivedReceiptCheck(old, now, {}), /跨版回执合同不一致/)
  reject(installed, installed)
  reject(installed, { ...current, context: Object.freeze({ ...next, target: "app" }) })
  reject(installed, { ...current, service: { ...service, epoch: randomUUID() } })
  reject(installed, { ...current, command: { ...command, input: { ...command.input, maxItems: 1 } } })
  const create = { ...command, input: { kind: "batchCreate" }, output: { kind: "list" } }
  reject({ ...installed, command: create }, { ...current, command: create })
})

test("更新按实际出现的列计组，超限在登记和提交前拒绝", async () => {
  const fields = ["integer", "boolean", "text", "integer", "boolean"].map((kind, i) =>
    ({ kind, name: "v" + i, optional: true, nullable: true }))
  const batch = { ...command.input, fields: [...command.input.fields.slice(0, 2), ...fields] }
  const make = masks => ({ items: masks.map((mask, index) => {
    const values = [0, false, null, 0, false]
    const row = { id: randomUUID(), version: 1n }
    const order = index % 2 ? [0, 1, 2, 3, 4] : [4, 3, 2, 1, 0]
    for (const i of order) {
      if (mask & (1 << i)) row["v" + i] = values[i]
    }
    return row
  }) })
  const masks = Array.from({ length: 16 }, (_, i) => i + 1)
  const client = createClient()
  const { writer } = fixture()
  const events = []
  const op = client.operation(commands(context, {
    authorize: writer.authorize,
    submit: async (_, intent) => {
      events.push("submit")
      return { ...intent, outcome: "committed", response: new Response(null, { status: 204 }) }
    }
  })({ operationId: command.operationId, input: batch, output: command.output }))
  await client.request(op, make(masks))
  await client.request(op, make([...masks, 6]))
  const overflow = make([...masks, 17])
  await assert.rejects(client.request(op, overflow), { code: "LIMIT" })
  const receipt = client.operation(receiptWrite({ ...installed, command: { ...command, input: batch } }, {
    ...writer,
    async digest() { events.push("digest"); return "digest" },
    async register() { events.push("register") },
    async submit() { events.push("submit") }
  }))
  await assert.rejects(client.request(receipt, overflow), { code: "LIMIT" })
  assert.deepEqual(events, ["submit", "submit"])
})
