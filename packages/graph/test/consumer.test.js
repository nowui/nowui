import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { candidateIndex } from "../dist/candidate.js"
import { commandErrors, queryErrors } from "../dist/error-codes.js"
import { bindView, consumerIndex } from "../dist/consumer.js"

// 仅验证离线证据能否关联。特意让两支共享一个路径，交换其余路径后并集仍不变。
const identity = { providerApplicationId: "provider", target: "web", candidateId: "candidate", consumerProjectId: "app" }
const operations = new Map([["r", { origin: { name: "read" } }], ["w", { origin: { name: "write" } }]])
const limits = { maxRequestBytes: 262144, maxResponseBytes: 262144 }
const output = { kind: "list", name: "list", maxItems: 4, fields: [{ name: "key", kind: "instant", nullable: false }] }
const branches = ["a", "b"].map(name => ({ name, input: { kind: "batchUpdate", name: "items",
  fields: [{ name: "id", kind: "uuid", optional: false }, { name, kind: "decimal", optional: false }] } }))
const candidate = {
  identity, limits, evidenceId: "check", links: new Map([
    ["r", { contract: { kind: "query", input: { kind: "none" }, output, errors: queryErrors },
      input: [], output: [{ path: "list.key" }] }],
    ["w", { contract: { kind: "command", errors: commandErrors, output: { kind: "void" },
      input: { kind: "variantUpdate", name: "source", tag: "tag", branches } },
      input: [{ path: "source.tag" }], output: [],
      branches: branches.map(({ name }) => ({ name, input: [{ path: "source.id" }, { path: "source." + name }] })) }],
  ]),
}
const revision = "consumer"
const digest = bytes => createHash("sha256").update(bytes).digest("hex")
const index = evidence => consumerIndex(evidence, "build", candidate, operations)

function sample(change = () => {}) {
  const mapping = { ...identity, buildId: "build", operations: [
    { operationId: "r", name: "read", input: [], output: ["list.key"] },
    { operationId: "w", name: "write", kind: "command", input: ["source.tag"], output: [],
      branches: ["b", "a"].map(name => ({ name, input: ["source." + name, "source.id"] })) },
  ] }
  change(mapping, ...mapping.operations)
  const declaration = Buffer.from("declaration")
  const map = Buffer.from(JSON.stringify(mapping))
  const installation = { consumerProjectId: "app", declarationSha256: digest(declaration), mapSha256: digest(map) }
  const consumer = { revision, status: "checked", installation, calls: [] }
  return { facts: { revision, consumer }, declaration, map }
}

function call(start) {
  const at = (a, b) => ({ file: "use.ts", start: start + a, end: start + b })
  return { operationId: "r", name: "read", span: at(0, 10), requestSpan: at(0, 1),
    operationSpan: at(2, 3), inputSpan: at(5, 9) }
}

test("即使安装摘要与生成件相同也要逐项核对批准范围和分支", () => {
  assert.equal(index(sample())("w").kind, "installation")
  for (const change of [
    m => m.buildId = "other",
    m => m.providerApplicationId = "other",
    m => m.consumerProjectId = "other",
    m => m.target = "app",
    m => m.candidateId = "old",
    m => m.operations.pop(),
    (m, r) => m.operations.push(r),
    (_, r) => r.name = "write",
    (_, r) => r.kind = "command",
    (_, r) => r.output = ["list.private"],
    (_, r, w) => delete w.kind,
    (_, r, w) => w.input.push("source.id"),
    (_, r, w) => w.branches[0].input = ["source.id", "source.id"],
    (_, r, w) => w.branches.reverse()[0].name = "b",
    (_, r, w) => [w.branches[0].input, w.branches[1].input] = [w.branches[1].input, w.branches[0].input],
  ]) assert.throws(() => index(sample(change)), /映射|分支/)
})

test("消费修订与提供方版本分开核对，缺证和不完整覆盖不能证明无人调用", () => {
  const evidence = sample()
  const { facts } = evidence
  assert.equal(index({ facts: { revision } })("w").reason, "consumer-unrecorded")
  assert.equal(index({ facts })("w").reason, "generated-files-missing")
  assert.throws(() => index({ ...evidence, declaration: Buffer.from("other") }), /摘要/)
  assert.throws(() => index({ ...evidence, map: Buffer.from("{}") }), /摘要/)
  assert.throws(() => index({ ...evidence, facts: { ...facts, revision: "other" } }), /修订/)
  facts.consumer.status = "incomplete"
  assert.equal(index(evidence)("w").status, "incomplete")
  facts.consumer.installation = null
  assert.equal(index(evidence)("w").reason, "installation-unrecorded")
})

test("逐次返回同一行的调用，拒绝错配身份、跨文件参数和更正前的游标", () => {
  const evidence = sample()
  const calls = evidence.facts.consumer.calls
  for (let i = 0; i < 33; i++) calls.push(call(i * 11))
  const read = index(evidence)
  const first = read("r")
  assert.deepEqual(first.calls, calls.slice(0, 32))
  assert.deepEqual(read("r", first.nextOffset).calls, [calls[32]])
  assert.equal(read("w", first.offset), undefined)
  const other = index(evidence)
  assert.equal(other("r", first.offset), undefined)
  assert.equal(other("r", first.nextOffset), undefined)
  assert.deepEqual(other("r", other("r").nextOffset).calls, [calls[32]])
  calls[32] = call(400)
  assert.equal(index(evidence)("r", first.nextOffset), undefined)
  assert.deepEqual(read("r", first.nextOffset).calls, [call(352)])
  calls[0].name = "write"
  assert.throws(() => index(evidence), /身份/)
  calls[0] = call(11)
  assert.throws(() => index(evidence), /位置/)
  calls[0] = call(0)
  calls[0].inputSpan.file = "other.ts"
  assert.throws(() => index(evidence), /位置/)
})

function withFiles() {
  const evidence = sample()
  evidence.facts.consumer.calls.push(call(0))
  const manifest = {
    name: "@project/api", version: "0.0.1", private: true, type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
    peerDependencies: { "@nowui/api-host": "0.0.1", "@nowui/core": "0.0.1" },
    peerDependenciesMeta: { "@nowui/api-host": { optional: true } },
  }
  const required = { optional: false, nullable: false }
  const view = { formatVersion: 1, candidateId: identity.candidateId, ...limits, operations: [
    { name: "read", kind: "query", input: { kind: "none" }, output, errors: queryErrors },
    { name: "write", kind: "command", input: { kind: "variantUpdate", name: "source", tag: "tag", ...required,
      branches: branches.map(({ name, input }) => ({ name, input: { ...input, ...required, uniqueBy: "id", maxColumnGroups: 16 } })) },
      output: { kind: "void" }, errors: commandErrors },
  ] }
  const files = ["README.md", "api-contract.json", "index.js", "authorization.js", "body.js", "client.js", "json.js", "wire.js",
    "submit.js", "error-codes.js", "calendar.js", "decimal.js", "package.json"].sort()
  evidence.files = files.map(name => {
    const raw = name === "package.json" ? JSON.stringify(manifest, null, 2) + "\n"
      : name === "api-contract.json" ? JSON.stringify(view) : name
    return { name, bytes: Buffer.from(raw) }
  })
  evidence.facts.consumer.installation.files = evidence.files.map(({ name, bytes }) =>
    ({ name, sha256: digest(name === "package.json" ? JSON.stringify(manifest) : bytes) }))
  return evidence
}

test("逐文件核对示例、入口和实际编解码，缺证不抹去独立调用位置", () => {
  const evidence = withFiles()
  const files = evidence.facts.consumer.installation.files
  assert.deepEqual(index(evidence)("r").artifacts, { kind: "matched", files })
  assert.equal(index(sample())("r").artifacts.reason, "installation-files-unrecorded")
  for (const file of files) {
    const copy = withFiles()
    const installed = copy.facts.consumer.installation.files
    const i = installed.findIndex(entry => entry.name === file.name)
    installed[i].sha256 = digest("other")
    const result = index(copy)("r")
    assert.equal(result.artifacts.reason, "installation-files-mismatch")
    assert.deepEqual(result.calls, [call(0)])
    installed.splice(i, 1)
    assert.equal(index(copy)("r").artifacts.reason, "installation-files-missing")
    copy.files.splice(i, 1)
    assert.equal(index(copy)("r").artifacts.reason, "generated-files-missing")
  }
  files.push(files[0])
  assert.equal(index(evidence)("w").artifacts.reason, "installation-files-mismatch")
})

test("同时替换生成和实装合同不能扩大字段、错误或分支范围", () => {
  for (const edit of [
    text => text.replace('"candidate"', '"other"'),
    text => text.replace('"formatVersion":1', '"formatVersion":1.0000000000000001'),
    text => text.replace("{", '{"formatVersion":1,'),
    text => text.replace('"maxItems":4', '"maxItems":5'),
    text => text.replace('"uniqueBy":"id"', '"uniqueBy":"a"'),
    text => text.replace(',"maxColumnGroups":16', ""),
    text => text.replace('"maxColumnGroups":16', '"maxColumnGroups":15'),
    text => text.replace('"branches":', '"maxColumnGroups":16,"branches":'),
    text => text.replace('"name":"a"', '"name":"b"'),
    text => text.replace('"errors":', '"example":{},"errors":'),
    text => text.replace('"CONFLICT",', ""),
  ]) {
    const evidence = withFiles()
    const file = evidence.files.find(f => f.name === "api-contract.json")
    file.bytes = Buffer.from(edit(file.bytes.toString()))
    evidence.facts.consumer.installation.files.find(f => f.name === file.name).sha256 = digest(file.bytes)
    const result = index(evidence)("r")
    assert.equal(result.artifacts.reason, "contract-mismatch")
    assert.deepEqual(result.calls, [call(0)])
  }
})

test("即使两侧摘要一致也拒绝替换入口、重复键和额外清单字段", () => {
  for (const edit of [
    text => text.replace("./index.js", "./other.js"),
    text => text.replace("{", '{"private":true,'),
    text => text.replace("{", '{"extra":true,'),
    text => text.replace('"@nowui/core"', '"other"'),
  ]) {
    const evidence = withFiles()
    const pkg = evidence.files.find(file => file.name === "package.json")
    pkg.bytes = Buffer.from(edit(pkg.bytes.toString()))
    evidence.facts.consumer.installation.files.find(file => file.name === pkg.name).sha256 =
      digest(JSON.stringify(JSON.parse(pkg.bytes)))
    assert.equal(index(evidence)("w").artifacts.reason, "manifest-mismatch")
  }
})

test("同版实装的单项公开合同按用途和批准代次读取，撤销后旧实例不能复活", () => {
  const views = new Map()
  const evidence = withFiles()
  consumerIndex(evidence, "build", candidate, operations, views)
  const view = views.get("read")
  let generation = 1
  let controller = new AbortController()
  function authorize(ticket) {
    const bound = generation
    return { ticket, signal: controller.signal, current: () =>
      bound === generation && ticket.operationId === "r" && ticket.purpose === "ai" &&
      ticket.context.candidateId === identity.candidateId && ticket.context.target === identity.target &&
      ticket.context.buildId === "build" && ticket.context.consumerProjectId === identity.consumerProjectId }
  }
  const bind = (grant = authorize) => bindView(view, candidate, "build", "ai", grant)
  const read = bind()
  const expected = { name: "read", kind: "query", input: { kind: "none" }, output, errors: queryErrors }
  assert.deepEqual(read(), expected)
  read().output.fields.length = 0
  assert.deepEqual(read(), expected)
  assert.equal(bindView(view, candidate, "build", "form", authorize), undefined)
  assert.equal(bindView(views.get("write"), candidate, "build", "ai", authorize), undefined)
  assert.equal(bindView(view, candidate, "other", "ai", authorize), undefined)
  assert.equal(bind(ticket => ({ ...authorize(ticket), ticket: { ...ticket } })), undefined)
  assert.equal(bind(() => { throw Error("private") }), undefined)
  controller.abort()
  controller = new AbortController()
  generation++
  const renewed = bind()
  assert.equal(read(), undefined)
  assert.deepEqual(renewed(), expected)
  generation++
  assert.equal(renewed(), undefined)
  generation--
  assert.equal(renewed(), undefined)
  let checks = 0
  const interrupted = bind(ticket => ({ ...authorize(ticket), current: () => {
    if (++checks === 3) controller.abort()
    return true
  } }))
  assert.equal(interrupted(), undefined)
  for (const incomplete of [sample(), withFiles()]) {
    incomplete.files?.pop()
    const missing = new Map()
    consumerIndex(incomplete, "build", candidate, operations, missing)
    assert.equal(missing.size, 0)
  }
})

test("操作交付前重入同一票据失权，外层核准不能恢复旧读取", () => {
  const views = new Map()
  consumerIndex(withFiles(), "build", candidate, operations, views)
  let checks = 0, inner
  const read = bindView(views.get("read"), candidate, "build", "ai", ticket => ({
    ticket, signal: new AbortController().signal,
    current() {
      const step = ++checks
      if (step === 3) inner = read()
      return step !== 4
    },
  }))
  assert.equal(read(), undefined)
  assert.equal(inner, undefined)
  assert.equal(read(), undefined)
  assert.equal(checks, 4)
})

test("按本次示例票据只交付一个实际调用片段，示例有误仍保留调用位置", () => {
  const header = "# 调用示例\n\n未装配受信宿主时只能检查类型。运行需要与候选绑定的宿主。\n\n"
  const read = 'import { request, read } from "@project/api"\nawait request(read, {})'
  const write = 'import { request, write, type InputOf } from "@project/api"\n' +
    'declare const values: InputOf<typeof write>\nawait request(write, values)'
  const doc = (...samples) => header + samples.map(s => "```ts\n" + s + "\n```").join("\n\n") + "\n"
  function load(raw) {
    const evidence = withFiles()
    const file = evidence.files.find(f => f.name === "README.md")
    file.bytes = Buffer.from(raw)
    evidence.facts.consumer.installation.files.find(f => f.name === file.name).sha256 = digest(file.bytes)
    const views = new Map()
    const lookup = consumerIndex(evidence, "build", candidate, operations, views)
    assert.deepEqual(lookup("r").calls, [call(0)])
    return views
  }
  const views = load(doc(read, write))
  const controller = new AbortController()
  const grant = (id, purpose = "example") => ticket => ({ ticket, signal: controller.signal,
    current: () => ticket.purpose === purpose && ticket.operationId === id && ticket.context.target === "web" })
  const bind = (view, authorize) => bindView(view, candidate, "build", "example", authorize)
  assert.equal(bind(views.get("read"), grant("r"))(), read)
  assert.equal(bind(views.get("write"), grant("w"))(), write)
  assert.equal(bind(views.get("write"), grant("r")), undefined)
  assert.equal(bind(views.get("read"), grant("r", "ai")), undefined)
  for (const raw of [doc(write, read), doc(read), doc(read, read), doc(read, write) + "extra",
    doc(read, write.replace("request(write,", "request(read,")), doc(read, write.replace(", values)", ", {})")),
    doc(read, write).replace("# ", "## ")]) {
    const view = load(raw).get("read")
    assert.equal(bind(view, grant("r")), undefined)
    assert.equal(bindView(view, candidate, "build", "ai", grant("r", "ai"))().name, "read")
  }
  let checks = 0
  const interrupted = bind(views.get("read"), ticket => ({ ...grant("r")(ticket), current() {
    if (++checks === 3) controller.abort()
    return true
  } }))
  assert.equal(interrupted(), undefined)
  assert.equal(interrupted(), undefined)
})

test("键集和限量候选不能把未批准的示例或字段带入公开合同", () => {
  const plan = { buildId: "build" }
  const field = { kind: "primaryKey", nullable: false, modelId: "m" }
  const models = new Map([["m", { keyGroups: [] }]])
  for (const keyed of [true, false]) {
    const bound = keyed ? { kind: "keySet", minItems: 0, maxItems: 8 } : { kind: "limit", limit: 8 }
    const entry = { origin: { kind: "boundedQuery", name: "read", model: { id: "m" } },
      bounded: { bound, result: "list", resultMaxItems: 100 },
      uses: [{ role: "read", field, output: "key" }] }
    if (keyed) entry.uses.push({ role: "filter", field, input: { name: "keys" } })
    const approval = { ...identity, ...plan, operations: [{ operationId: "r", input: keyed ? ["keys"] : [], output: ["list.key"] }] }
    const op = { operationId: "r", name: "read", kind: "query", errors: queryErrors,
      input: keyed ? { kind: "uuidArray", name: "keys", minItems: 0, maxItems: 8 } : { kind: "none" },
      output: { kind: "list", name: "list", maxItems: 8, fields: [{ name: "key", kind: "uuid", nullable: false }] } }
    function inspect(input = op.input, output = op.output) {
      const candidate = { ...identity, ...plan, formatVersion: 1, operations: [{ ...op, input, output }] }
      const evidenceId = createHash("sha256").update(JSON.stringify([plan, approval, candidate])).digest("base64url")
      return candidateIndex(plan, { complete: true, scope: "candidate", candidate, approval, evidenceId },
        "provider", new Map([["r", entry]]), models)
    }
    assert.equal(inspect().links.size, 1)
    assert.throws(() => inspect({ ...op.input, example: {} }), /合同以外/)
    assert.throws(() => inspect(op.input, { ...op.output, extra: [] }), /合同以外/)
    assert.throws(() => inspect(op.input, { ...op.output, maxItems: 100 }), /上限/)
    if (keyed) assert.throws(() => inspect({ ...op.input, name: "other" }), /键集/)
  }
})

test("普通命令包不能夹带回执文件，即使安装与生成目录相符", () => {
  for (const name of ["receipt.js", "creation.js"]) {
    const evidence = withFiles()
    const bytes = Buffer.from(name)
    evidence.files.push({ name, bytes })
    evidence.facts.consumer.installation.files.push({ name, sha256: digest(bytes) })
    assert.equal(index(evidence)("w").artifacts.reason, "generated-files-mismatch")
  }
})

function appendCommand(evidence, member, contract) {
  const installation = evidence.facts.consumer.installation
  const mapping = JSON.parse(evidence.map)
  mapping.operations.push(member)
  evidence.map = Buffer.from(JSON.stringify(mapping))
  installation.mapSha256 = digest(evidence.map)
  const file = evidence.files.find(f => f.name === "api-contract.json")
  const view = JSON.parse(file.bytes)
  view.operations.push({ name: member.name, ...contract })
  file.bytes = Buffer.from(JSON.stringify(view))
  installation.files.find(f => f.name === file.name).sha256 = digest(file.bytes)
}

test("消费赋值须同一更新的已选字段和原项范围，缺件仍保留调用", () => {
  const fields = ["uuid", "version", "decimal"].map((kind, i) =>
    ({ name: ["id", "version", "value"][i], kind, optional: false, nullable: false }))
  const input = { kind: "batchUpdate", name: "items", minItems: 1, maxItems: 2, fields }
  const contract = { kind: "command", input, output: { kind: "void" }, errors: commandErrors }
  const paths = fields.map(f => "items." + f.name)
  const source = structuredClone(candidate)
  source.links.set("u", { contract, input: paths.map(path => ({ path })), output: [] })
  const entries = new Map(operations).set("u", { origin: { name: "update" } })
  const evidence = withFiles()
  appendCommand(evidence, { operationId: "u", name: "update", kind: "command", input: paths, output: [] },
    { ...contract, input: { ...input, optional: false, nullable: false, uniqueBy: "id", maxColumnGroups: 16 } })
  const at = (start, end) => ({ file: "use.ts", start, end })
  const item = { inputIndex: 1, fieldPath: "items.value", itemSpan: at(40, 41),
    nameSpan: at(25, 30), valueSpan: at(32, 34) }
  const direct = { ...call(45), name: "update", operationId: "u" }
  const read = (change = {}, extra = {}) => {
    const calls = [{ ...direct, assignments: [item], ...change }]
    const facts = { ...evidence.facts, ...extra, consumer: { ...evidence.facts.consumer, calls } }
    return consumerIndex({ ...evidence, facts }, "build", source, entries)("u")
  }
  assert.deepEqual(read().calls, [direct])
  // 独立入口没有页面。直接字面量可有零条文件内引用，仍须有本次完整的来源记录。
  const report = { file: "use.ts", revision, producer: "@nowui/compiler", version: 1, status: "checked", referenceCount: 0 }
  const declaration = { id: "field", name: "value", span: item.nameSpan }
  const plain = (coverage, references = []) =>
    read({}, { client: undefined, declarations: [declaration], coverage, references }).calls
  assert.deepEqual(plain([report]), [{ ...direct, assignments: [item] }])
  assert.deepEqual(read({}, { coverage: [report], declarations: [], references: [] }).calls, plain([report]))
  const linked = { ...report, referenceCount: 1 }
  const ref = { target: declaration.id, span: item.itemSpan }
  assert.deepEqual(plain([linked], [ref]), [{ ...direct, assignments: [item] }])
  assert.deepEqual(plain([linked], [{ ...ref, target: "unknown" }]), [direct])
  const other = { ...declaration, id: "other", name: "other" }
  for (const declarations of [[declaration, other], [other, declaration]]) {
    assert.throws(() => read({}, { declarations, coverage: [report], references: [] }), /声明名称冲突/)
  }
  const twice = { ...report, referenceCount: 2 }
  assert.deepEqual(plain([twice], [ref, structuredClone(ref)]), [direct])
  assert.deepEqual(plain([twice], [ref, { ...ref, span: item.valueSpan }]), plain([report]))
  const outer = { id: "outer", name: "value", span: at(1, 6) }
  const shorthand = { ...item, valueSpan: item.nameSpan }
  const local = { declarations: [declaration, outer], coverage: [linked],
    references: [{ target: outer.id, span: item.nameSpan }] }
  assert.deepEqual(read({ assignments: [shorthand] }, local).calls[0].assignments, [shorthand])
  assert.deepEqual(read({}, { ...local, coverage: [twice],
    references: [ref, { ...ref, target: outer.id }] }).calls, plain([report]))
  const cross = (d, r) => read({}, { declarations: [d], references: [r],
    coverage: [report, { ...linked, file: "entry.ts" }] }).calls
  const use = { ...ref, span: { file: "entry.ts", start: 5, end: 10 } }
  assert.deepEqual(cross(declaration, use), plain([report]))
  for (const id of [undefined, null, "", " "]) {
    assert.throws(() => cross({ ...declaration, id }, { ...use, target: id }), /标识/)
    assert.throws(() => cross(declaration, { ...use, target: id }), /标识/)
  }
  assert.throws(() => cross({ ...declaration, name: null }, use), /声明名称/)
  assert.throws(() => cross({ ...declaration, span: at(2, 2) }, use), /源码位置/)
  assert.throws(() => cross(declaration, { ...use, span: { ...use.span, end: 5 } }), /源码位置/)
  for (const change of [{ revision: "old" }, { file: "elsewhere.ts" }, { producer: "other" },
    { status: "incomplete" }, { status: "pending" }, { version: 2, replaces: 1 }, linked]) {
    assert.deepEqual(plain([{ ...report, ...change }]), [direct])
  }
  assert.deepEqual(plain([report, report]), [direct])
  assert.deepEqual(plain([report, { ...report, file: "main.tsx" }]), [direct])
  const client = { revision, application: { id: "app" }, target: identity.target }
  evidence.facts.client = client
  assert.deepEqual(read().calls, [{ ...direct, assignments: [item] }])
  const guarded = paths.map((fieldPath, i) => ({ ...item, fieldPath,
    nameSpan: at(i * 12, i * 12 + fields[i].name.length), valueSpan: at(i * 12 + 8, i * 12 + 9) }))
  assert.deepEqual(read({ assignments: guarded }).calls[0].assignments, guarded)
  for (const change of [{ inputIndex: 2 }, { fieldPath: "items.unknown" },
    { fieldPath: "other.value" }]) assert.throws(() => read({ assignments: [{ ...item, ...change }] }), /消费赋值/)
  assert.throws(() => read({ operationId: "w", name: "write" }), /直接批量更新/)
  assert.throws(() => read({ operationId: "r", name: "read" }), /直接批量更新/)
  evidence.facts.declarations = [{ name: "id", span: item.nameSpan }]
  assert.throws(() => read(), /原属性/)
  evidence.facts.declarations = []
  for (const change of [{ revision: "old" }, { target: "app" }, { application: { id: "other" } }]) {
    evidence.facts.client = { ...client, ...change }
    assert.throws(() => read(), /修订、端或工程/)
  }
  evidence.facts.client = client
  evidence.facts.consumer.status = "incomplete"
  assert.deepEqual(read().calls, [direct])
  assert.deepEqual(plain([report]), [direct])
  evidence.facts.consumer.status = "checked"
  evidence.files.pop()
  assert.deepEqual(read().calls, [direct])
  assert.deepEqual(plain([report]), [direct])
})

test("受信创建只接受两层必传数组、完整点路径和同版编解码文件", () => {
  const required = { optional: false, nullable: false }
  const field = { name: "value", kind: "boolean", ...required }
  const input = { kind: "batchCreate", name: "rows", minItems: 1, maxItems: 100, maxTotalItems: 100,
    fields: [field], child: { name: "children", minItems: 0, maxItems: 100, fields: [{ ...field, optional: true }] } }
  const result = { kind: "list", name: "rows", maxItems: 100, fields: [{ name: "id", kind: "uuid", nullable: false }] }
  const paths = ["rows.value", "rows.children.value"]
  const command = { kind: "command", recovery: "receipt", input, output: result, errors: commandErrors }
  const source = structuredClone(candidate)
  source.links.set("c", { contract: command, input: paths.map(path => ({ path })), output: [{ path: "rows.id" }] })
  const entries = new Map(operations).set("c", { origin: { name: "create" } })
  function check(edit = () => {}, missing) {
    const evidence = withFiles()
    const installation = evidence.facts.consumer.installation
    const controls = { ...input, ...required, maxColumnGroups: 16, child: { ...input.child, ...required } }
    const member = { operationId: "c", name: "create", kind: "command", input: [...paths], output: ["rows.id"] }
    edit(controls, member)
    appendCommand(evidence, member, { kind: "command", input: controls, output: result, errors: commandErrors })
    for (const name of ["receipt.js", "creation.js"]) {
      if (name === missing) continue
      const bytes = Buffer.from(name)
      evidence.files.push({ name, bytes })
      installation.files.push({ name, sha256: digest(bytes) })
    }
    return consumerIndex(evidence, "build", source, entries)("c").artifacts
  }
  assert.equal(check().kind, "matched")
  assert.equal(check(undefined, "creation.js").reason, "generated-files-missing")
  assert.throws(() => check((_, m) => m.input[1] = "rows.value"), /映射/)
  for (const change of [c => c.optional = true, c => c.child.nullable = true,
    c => delete c.maxColumnGroups, c => c.maxColumnGroups++, c => c.child.maxColumnGroups = 16,
    c => delete c.child.optional, c => c.maxTotalItems--, c => c.child.uniqueBy = "value"]) {
    assert.equal(check(change).reason, "contract-mismatch")
  }
})

test("批量更新表单要求列组上限，批量删除不得带入该限制", () => {
  for (const kind of ["batchUpdate", "batchDelete"]) {
    const update = kind === "batchUpdate"
    const fields = [{ name: "id", kind: "uuid", optional: false }, { name: "version", kind: "version", optional: false }]
    if (update) fields.push({ name: "value", kind: "boolean", optional: true })
    const input = { kind, name: "rows", minItems: 1, maxItems: 100, fields }
    const paths = fields.map(f => "rows." + f.name)
    const contract = { kind: "command", errors: commandErrors, output: { kind: "void" }, input }
    const source = structuredClone(candidate)
    source.links.set("d", { contract, input: paths.map(path => ({ path })), output: [] })
    const entries = new Map(operations).set("d", { origin: { name: "direct" } })
    for (const limit of [undefined, 16, 17]) {
      const evidence = withFiles()
      const member = { operationId: "d", name: "direct", kind: "command", input: paths, output: [] }
      appendCommand(evidence, member, { ...contract, input: { ...input, optional: false, nullable: false,
        uniqueBy: "id", maxColumnGroups: limit, ...(update && { atLeastOneOf: ["value"] }) } })
      const result = consumerIndex(evidence, "build", source, entries)("d").artifacts
      if (limit === (update ? 16 : undefined)) assert.equal(result.kind, "matched")
      else assert.equal(result.reason, "contract-mismatch")
    }
  }
})
