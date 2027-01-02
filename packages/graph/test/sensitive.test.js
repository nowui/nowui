import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdtempDisposable, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import { ApiGraph, SourceGraph } from "../dist/index.js"
import { checkAuthenticationGroups } from "../dist/authentication.js"
import { queryErrors } from "../dist/error-codes.js"

const span = (start, end = start + 1) => ({ file: "module/schema.ts", start, end })
function plan() {
  const project = { id: randomUUID(), name: "project", version: "1", manifest: "package.json" }
  const module = { ...project, id: randomUUID(), name: "module", manifest: "module/package.json" }
  const model = { id: randomUUID(), moduleId: module.id, name: "Row", table: "row", span: span(1) }
  const field = (name, kind, site) => ({ id: randomUUID(), name, kind, column: name, span: site,
    references: null, nullable: false, default: null })
  const fields = [field("key", "primaryKey", span(2)),
    ...["a", "b"].map((name, i) => ({
      ...field(name, "text", span(10 + i * 20, 29 + i * 20)), nullable: !!i, maxLength: 32,
      sensitive: { span: span(12 + i * 20, 26 + i * 20) },
    })),
    ...["version", "createdAt", "updatedAt"].map((kind, i) => ({
      ...field(kind, kind, model.span), id: model.id + "/" + kind, column: ["version", "created_at", "updated_at"][i],
    }))]
  const ref = (field, start) => ({ model: model.name, field, via: null, span: span(start) })
  const action = { kind: "boundedQuery", model: model.name,
    projection: ["a", "b"].map((name, i) => {
      const start = 50 + i * 20
      return { name: "alias" + i, field: ref(name, start + 3), span: span(start, start + 19),
        masked: { mask: "phone", span: span(start + 1, start + 19), ruleSpan: span(start + 6, start + 13) } }
    }),
    orderBy: [{ field: ref("key", 102), direction: "asc", span: span(100) }],
    bound: { kind: "limit", limit: 1, span: span(104) }, result: "list", resultSpan: span(110), resultMaxItems: 1 }
  const op = { id: randomUUID(), name: "read", moduleId: module.id, span: span(95), execute: span(106), action }
  const data = { buildId: "", revision: "source", maxRequestBytes: 1024, operations: [op], models: [{ ...model, fields }],
    assembly: { project, application: { id: randomUUID(), span: { ...span(1, 10), file: "src/main.ts" } }, sdkVersion: "1", sdkAbi: "1",
      modules: [module], imports: [{ consumerId: project.id, providerId: module.id, specifier: "module/api",
        target: "module/schema.ts", span: { file: "src/main.ts", start: 0, end: 1 }, reexport: false }], groups: [{ moduleId: module.id, name: "ops", span: span(4), selectedAt: { ...span(5), file: "src/main.ts" },
        members: [{ id: op.id, name: op.name, span: span(6), declaration: op.span }] }] } }
  data.buildId = createHash("sha256").update(JSON.stringify(data)).digest("hex")
  return data
}

test("脱敏声明按原列、调用和规则反查，普通读取记录不能证明已处理", () => {
  const data = plan()
  const op = data.operations[0]
  const graph = new ApiGraph(data)
  const { revision, buildId } = data
  const operationId = op.id
  const raw = { traceId: "old", buildId, operationId, outcome: "read", resultCount: 1 }
  const query = (...roots) => graph.query({ revision, buildId, roots }, [raw]).results
  const [result] = query({ operationId, traceId: raw.traceId })
  assert.equal(result.execution.reason, "sensitive-static-only")
  assert.equal(result.protection.reason, "sensitive-static-only")
  assert.throws(() => new ApiGraph(data, {}), /受保护计划不支持客户端候选/)
  for (const [i, projection] of op.action.projection.entries()) {
    const field = data.models[0].fields[i + 1]
    const use = result.uses[i]
    assert.equal(use.permission, "masked")
    assert.equal(use.field.id, field.id)
    assert.equal(use.field.nullable, field.nullable)
    assert.equal(use.output, projection.name)
    const [model] = query({ modelId: data.models[0].id, fieldId: field.id })
    assert.deepEqual(model.projectionSites.map(site => site.use), [use])
    assert.equal(model.inputSites, undefined)
    for (const span of [field.sensitive.span, field.span, projection.field.span, projection.span,
      projection.masked.span, projection.masked.ruleSpan]) {
      assert.deepEqual(query({ span })[0].sites.filter(s => s.role === "use").map(s => s.use), [use])
    }
  }
})

test("拒绝错源、标记降级和不属于本次调用的规则位置", () => {
  const reject = (edit, reason) => {
    const data = plan()
    edit(data.models[0].fields[1], data.operations[0].action.projection[0])
    assert.throws(() => new ApiGraph(data), reason)
  }
  reject(f => delete f.sensitive, /受保护原列/)
  reject(f => f.sensitive = null, /对象/)
  reject(f => f.default = { text: "" }, /无默认值/)
  reject(f => f.sensitive.span = span(22), /保护标记/)
  reject((_, p) => delete p.masked, /受保护原列/)
  reject((_, p) => p.masked = null, /对象/)
  reject((_, p) => p.masked.mask = "unknown", /脱敏规则/)
  reject((_, p) => p.masked.ruleSpan = p.field.span, /规则位置/)
  reject((_, p) => p.masked.ruleSpan = span(46), /规则位置/)
  reject((_, p) => p.field.field = "b", /构建标识/)
})

test("只投影主键也保留原模型的保护边界，拒绝借用结构核验和独立采样", () => {
  const data = plan()
  const { action, id: operationId } = data.operations[0]
  const model = data.models[0]
  action.projection = [{ name: "key", field: { ...action.orderBy[0].field, span: span(52, 55) }, span: span(50, 55) }]
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  const graph = new ApiGraph(data)
  const roots = [{ operationId }, { operationId, sampleId: "sample", verificationId: "prior" },
    { modelId: model.id, fieldId: model.fields[1].id, verificationId: "prior" }]
  function* unrelated() { assert.fail("静态计划不应读取普通核验或采样") }
  const [op, sample, column] = graph.query({ revision: data.revision, buildId: data.buildId, roots },
    [], unrelated(), unrelated()).results
  assert.equal(op.uses[0].permission, "read")
  assert.equal(op.execution.reason, "no-trace-requested")
  assert.equal(sample.reason, "sensitive-static-only")
  assert.equal(column.protection.reason, "sensitive-static-only")
  assert.equal(column.projectionSites, undefined)
  assert.deepEqual(column.fields[0].sensitive, model.fields[1].sensitive)
})

test("保护声明不能错序或互借位置，去掉两个标记也不能冒充直接投影", () => {
  function reject(edit, reason) {
    const data = plan()
    edit(data.models[0].fields, data.operations[0].action.projection)
    data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
    assert.throws(() => new ApiGraph(data), reason)
  }
  reject(fields => { [fields[1], fields[2]] = [fields[2], fields[1]] }, /模型的声明顺序/)
  reject((_, row) => row[0].span.start = 48, /保护声明位置重叠/)
  reject((_, row) => row.reverse(), /响应行的声明顺序/)
  reject((_, row) => row[0].span.end++, /规则位置/)
  reject((_, row) => row[0].masked.ruleSpan = span(56), /规则位置/)
  reject((fields, row) => {
    fields[1].name = "longer"
    row[0].field.field = fields[1].name
  }, /完整原列/)
  reject((fields, row) => {
    for (const field of fields) delete field.sensitive
    for (const property of row) delete property.masked
  }, /直接投影须在原列处结束/)
})

function updatePlan(edit = () => {}) {
  const data = plan()
  const model = data.models[0]
  const [key, a, b] = model.fields
  const ordinary = { ...key, name: "c", column: "c", kind: "boolean", id: randomUUID(), span: span(7) }
  model.fields.splice(1, 0, ordinary)
  const assign = (field, start) => ({ field, input: field, span: span(start, start + 12), inputSpan: span(start + 2, start + 12) })
  const protectedInputs = [a, b].map(({ id, name }, i) => {
    const start = 120 + 30 * i
    return { fieldId: id, input: name, span: span(start, start + 28), sourceSpan: span(start + 5) }
  })
  const action = { kind: "command", model: model.name, recovery: null, items: "rows", minItems: 1, maxItems: 100,
    span: span(190), key: assign("key", 250), version: assign("version", 265), protectedInputs,
    set: [assign(a.name, 200), assign(ordinary.name, 215), { ...assign(b.name, 230),
      inputConstraint: { fieldId: b.id, sourceSpan: span(155), span: span(157, 166), maxLength: 16 } }] }
  const op = { id: randomUUID(), name: "update", moduleId: model.moduleId, span: span(180), execute: span(280), action }
  data.operations.push(op)
  data.assembly.groups[0].members.push({ id: op.id, name: op.name, span: span(8), declaration: op.span })
  edit(action, model)
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  return data
}

test("普通赋值不占用保护输入，局部约束、请求声明与脱敏展示分别追到原列", () => {
  const data = updatePlan()
  const graph = new ApiGraph(data)
  const { revision, buildId } = data
  const operationId = data.operations[1].id
  const query = root => graph.query({ revision, buildId, roots: [root] }).results[0]
  const result = query({ operationId, traceId: "unverified" })
  assert.equal(result.execution.reason, "sensitive-static-only")
  const writes = result.uses.filter(use => use.role === "write")
  assert.deepEqual(writes.map(use => use.protectedInput?.input), ["a", undefined, "b"])
  assert.equal(writes[2].inputConstraint.maxLength, 16)
  assert.equal(writes[2].field.maxLength, 32)
  assert.equal(writes[2].field.nullable, true)
  for (const use of writes) {
    const model = query({ modelId: use.field.modelId, fieldId: use.field.id })
    assert.deepEqual(model.inputSites.map(site => site.use), [use])
    if (!use.protectedInput) continue
    assert.equal(model.projectionSites[0].use.permission, "masked")
    assert.equal(use.permission, "write")
    assert.equal(use.input.optional, true)
    for (const span of [use.protectedInput.span, use.protectedInput.sourceSpan, use.span, use.input.span]) {
      assert.deepEqual(query({ span }).sites.filter(s => s.role === "use").map(s => s.use), [use])
    }
  }
})

test("受保护请求来源和赋值须逐项匹配，不能省略、互借或追加无关用途", () => {
  const reject = (edit, reason) => assert.throws(() => new ApiGraph(updatePlan(edit)), reason)
  reject(a => delete a.protectedInputs, /缺少请求来源/)
  reject(a => a.protectedInputs = null, /数组/)
  reject(a => a.protectedInputs = [], /逐项对应/)
  reject(a => a.protectedInputs.push(a.protectedInputs[0]), /逐项对应/)
  reject(a => a.protectedInputs.reverse(), /赋值顺序/)
  reject(a => a.protectedInputs[0].input = "c", /请求名/)
  reject((a, m) => a.protectedInputs[0].fieldId = m.fields[1].id, /字段身份/)
  reject(a => a.protectedInputs[1].sourceSpan = span(154), /局部限制/)
  reject(a => a.protectedInputs[1].span.end = 170, /局部限制/)
  reject(a => a.protectedInputs[0].span.end = 151, /声明位置重叠/)
  reject(a => a.recovery = "receipt", /无回执/)
})

function filteredPlan(edit = () => {}) {
  const data = plan()
  const model = data.models[0]
  const op = data.operations[0]
  const [, a, b] = model.fields
  const file = { file: "module/model.ts" }
  model.unique = [{ fields: [{ fieldId: a.id, span: { ...span(51, 59), ...file } }], span: { ...span(50, 60), ...file } }]
  Object.assign(model.span, file)
  for (const f of model.fields) {
    Object.assign(f.span, file)
    if (f.sensitive) Object.assign(f.sensitive.span, file)
  }
  const ref = (field, start) => ({ model: model.name, field: field.name, via: null, span: span(start, start + 3) })
  op.execute = span(260)
  op.action = { kind: "query", model: model.name, projection: op.action.projection,
    filters: [
      { field: ref(a, 145), required: true, input: "x", inputSpan: span(152, 155), operator: "equal", span: span(135, 140) },
      { field: ref(b, 196), input: "y", inputSpan: span(180), operator: "equal", span: span(165, 177),
        inputAlias: { span: span(110), sourceSpan: span(115, 118) } },
    ],
    protectedInputs: [
      { fieldId: a.id, input: "x", span: span(5, 15), sourceSpan: span(14) },
      { fieldId: b.id, input: "y", span: span(20, 45), sourceSpan: span(33) },
    ],
    orderBy: [{ field: ref(model.fields[0], 225), span: span(215, 222), direction: "asc" }],
    page: { defaultPageSize: 20, maxPageSize: 100, span: op.execute } }
  edit(op.action, model)
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  return data
}

function namedPage() {
  const data = filteredPlan(q => { q.page.maxPageSize = 50 })
  const op = data.operations[0]
  const revision = "draft"
  const input = (start, end) => ({ ...span(start, end), file: "module/input.ts" })
  const factory = { id: "input", name: "Input", span: input(1) }
  const key = { id: "option", name: "maxPageSize", span: input(54, 65) }
  const page = { operationId: op.id, operationSpan: op.span, executeSpan: op.execute, kind: "page",
    requestSpan: input(3, 75), requestReferenceSpan: span(99), maxPageSize: { value: 50, span: input(68, 70) } }
  const report = { file: op.span.file, revision, producer: "compiler", version: 1, referenceCount: 1, status: "incomplete" }
  const facts = { revision, declarations: [factory, key, { id: op.id, name: op.name, span: op.span }],
    references: [{ target: factory.id, span: page.requestReferenceSpan }],
    coverage: [report, { ...report, file: factory.span.file, referenceCount: 0 }],
    apiPages: { revision, planRevision: data.revision, pages: [page] } }
  return { data, facts, page, revision, op, factory, key, report }
}

test("具名分页按同版计划区分有效页长和原值位置，更正引用后撤下旧关联", () => {
  const { data, facts, page, revision, op, factory, key, report } = namedPage()
  const api = new ApiGraph(data)
  const graph = new SourceGraph(facts, api)
  const at = (graph, span, offset) => graph.query({ revision, roots: [{ span, offset }] }).results[0]
  const links = (graph, span) => at(graph, span).bindings?.filter(b => b.kind === "apiPage") ?? []
  for (const site of [factory.span, op.span, op.execute, page.requestSpan, page.requestReferenceSpan, page.maxPageSize.span]) {
    assert.deepEqual(links(graph, site), [{ kind: "apiPage", planRevision: data.revision, buildId: data.buildId,
      page, effective: { defaultPageSize: 20, maxPageSize: 50 } }])
  }
  assert.deepEqual(links(graph, key.span), [])
  assert.deepEqual(links(new SourceGraph(facts), op.span), [])
  const missing = structuredClone(facts)
  delete missing.apiPages.pages[0].maxPageSize
  const [result] = links(new SourceGraph(missing, api), op.span)
  assert.equal(result.effective.maxPageSize, 50)
  assert.equal(result.page.maxPageSize, undefined)
  for (const edit of [a => a.planRevision = "old", a => a.pages[0].maxPageSize.span = key.span,
    a => a.pages[0].maxPageSize.value = 51]) {
    const invalid = structuredClone(facts)
    edit(invalid.apiPages)
    assert.deepEqual(at(new SourceGraph(invalid, api), op.span).bindings.map(b => b.kind), ["declaration"])
  }
  const old = at(graph, page.requestSpan)
  assert.ok(graph.update(revision, { revision, declarations: [], references: [],
    coverage: [{ ...report, replaces: 1, version: 2, referenceCount: 0 }] }))
  assert.equal(at(graph, page.requestSpan, old.offset).reason, "stale-offset")
  assert.deepEqual(at(graph, op.span).bindings.map(b => b.kind), ["declaration"])
})

test("分页源码联查可跨进程重取同一页，覆盖更正后旧游标失效，不混用执行记录", async () => {
  const { data, facts, page, revision, report } = namedPage()
  const dist = join(import.meta.dirname, "../dist")
  await using dir = await mkdtempDisposable(join(dist, "page-"))
  const file = join(dir.path, "facts.json"), plan = join(dir.path, "plan.json")
  await writeFile(file, JSON.stringify(facts))
  await writeFile(plan, JSON.stringify(data))
  const query = (offset, ...extra) => spawnSync(process.execPath, [join(dist, "cli.js"), "graph",
    "--facts", file, "--plan", plan, ...extra,
    "--query", JSON.stringify({ revision, roots: [{ span: page.requestSpan, offset }] })], { encoding: "utf8" })
  const read = offset => {
    const result = query(offset)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout).results[0]
  }
  const first = read()
  assert.deepEqual(first.bindings[0].page, page)
  assert.deepEqual(read(first.offset), first)
  assert.equal(query(undefined, "--traces", file).status, 2)
  facts.coverage[0] = { ...report, version: 2, replaces: 1 }
  await writeFile(file, JSON.stringify(facts))
  assert.equal(read(first.offset).reason, "stale-offset")
})

test("精确筛选按输入、别名和原列定位，脱敏规则不证明唯一或实际筛选", () => {
  for (const unique of [true, false]) {
    const data = filteredPlan((_, m) => { if (!unique) delete m.unique })
    const { revision, buildId } = data
    const graph = new ApiGraph(data)
    const operationId = data.operations[0].id
    const query = root => graph.query({ revision, buildId, roots: [root] }).results[0]
    const op = query({ operationId, traceId: "unobserved" })
    assert.equal(op.execution.reason, "sensitive-static-only")
    const filters = op.uses.filter(use => use.role === "filter")
    assert.deepEqual(filters.map(u => [u.conditionIndex, u.input.optional, u.input.whenNull]),
      [[0, false, "reject"], [1, true, "isNull"]])
    for (const use of filters) {
      const field = query({ modelId: use.field.modelId, fieldId: use.field.id })
      assert.equal(field.keyGroups.length, unique && use.conditionIndex === 0 ? 1 : 0)
      assert.equal(field.projectionSites[0].use.permission, "masked")
      assert.equal(field.inputSites[0].use.permission, "filter")
      assert.equal(field.protection.reason, "sensitive-static-only")
      for (const span of [use.protectedInput.span, use.protectedInput.sourceSpan, use.input.span,
        use.inputAlias?.span, use.inputAlias?.sourceSpan, use.span, use.reference].filter(Boolean)) {
        assert.deepEqual(query({ span }).sites.filter(s => s.role === "use").map(s => s.use), [use])
      }
    }
  }
})

test("受保护分页拒绝错源、漏项、缩短的位置和无依据的查找方式", () => {
  const reject = (edit, reason) => assert.throws(() => new ApiGraph(filteredPlan(edit)), reason)
  reject(q => q.protectedInputs.reverse(), /字段身份/)
  reject(q => delete q.protectedInputs, /缺少请求来源/)
  reject(q => q.filters[1].inputAlias.sourceSpan.end--, /原输入/)
  reject(q => q.filters[0].operator = "includes", /严格等值/)
  reject(q => q.filters[0].span.end--, /完整方法/)
  reject(q => q.filters[0].field.span.end--, /行字段/)
  reject((_, m) => m.unique[0].fields[0].span.end = 52, /唯一组和成员/)
  reject((_, m) => { m.indexes = m.unique; delete m.unique }, /无条件唯一/)
  reject((_, m) => m.unique[0].fields[0].fieldId = m.fields[2].id, /非空持久字段/)
})

test("受保护装配只交付包内定位，不转发导入、别名和运行材料的附加值", () => {
  const marker = "private-input-marker"
  function build(edit) {
    const data = filteredPlan()
    const { modules, imports } = data.assembly
    const module = modules[0]
    imports[0].extra = marker
    imports.push({ consumerId: module.id, providerId: module.id, specifier: "../schema.js", target: "module/schema.ts",
      span: { file: "module/src/index.ts", start: 0, end: 1 }, reexport: false })
    data.operations[0].action.filters[1].inputAlias.sourceSpan.extra = marker
    edit?.(data.assembly)
    data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
    return { data, graph: new ApiGraph(data) }
  }
  const { data, graph } = build()
  const { buildId, revision } = data
  const operationId = data.operations[0].id
  const roots = [{ moduleId: data.models[0].moduleId }, { operationId, traceId: "prior" }]
  const answer = graph.query({ revision, buildId, roots }, [{ buildId, operationId, traceId: "prior", extra: marker }])
  assert.equal(answer.results[1].execution.reason, "sensitive-static-only")
  assert.ok(!JSON.stringify(answer).includes(marker))
  const external = "/" + marker
  for (const edit of [
    a => a.project.manifest = external + "/package.json",
    a => a.imports[0].specifier = external,
    a => a.imports[0].target = external,
    a => a.imports[1].span.file = external,
    a => a.imports[1].specifier = "../../" + marker + ".js",
  ]) assert.throws(() => build(edit), error => /清单|导入|模块/.test(error.message) && !error.message.includes(marker))
})

function authPlan(kind, edit = () => {}) {
  const data = plan()
  const op = data.operations[0]
  const [, account, phone] = data.models[0].fields
  delete account.sensitive
  const column = (field, start, end) => ({ fieldId: field.id, span: span(start, end),
    field: { model: data.models[0].name, field: field.name, via: null, span: span(start + 18) } })
  const sdk = start => ({ span: span(start, start + 39), sourceSpan: span(start + 8, start + 39) })
  const intent = { kind }
  if (kind === "loginWithPassword") {
    intent.userAccount = column(account, 60, 79)
    intent.password = sdk(80)
  } else if (kind === "sendLoginCode") {
    intent.phone = column(phone, 60, 110)
    intent.inputConstraint = { fieldId: phone.id, sourceSpan: span(78), span: span(86, 105), nullable: false }
    intent.verificationId = sdk(120)
  } else {
    intent.verificationId = sdk(60)
    intent.code = sdk(100)
    data.models = []
  }
  op.span = span(180)
  data.assembly.groups[0].members[0].declaration = op.span
  op.execute = span(230, 230 + kind.length)
  op.action = { kind: "authentication", access: "public", accessSpan: span(190, 198),
    parameterSpan: span(215, 220), inputSpan: span(250, 255), intent }
  edit(op.action, data)
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  return data
}

test("认证意图只按同版根声明和实际来源反查，发码输出与登录输入分别定位", () => {
  for (const kind of ["loginWithPassword", "sendLoginCode", "loginWithSms"]) {
    const data = authPlan(kind)
    const graph = new ApiGraph(data)
    const { revision, buildId } = data
    const { id: operationId, action, execute } = data.operations[0]
    function* unavailable() { assert.fail("认证声明不得读取普通执行或核验记录") }
    const query = root => graph.query({ revision, buildId, roots: [root] },
      unavailable(), unavailable(), unavailable()).results[0]
    const op = query({ operationId, traceId: "unverified" })
    assert.equal(op.origin.intent, kind)
    assert.equal(op.execution.reason, "sensitive-static-only")
    assert.equal(op.protection.reason, "sensitive-static-only")
    assert.equal(query({ operationId, sampleId: "sample", verificationId: "report" }).reason, "sensitive-static-only")
    assert.throws(() => new ApiGraph(data, {}), /受保护计划/)
    for (const span of [action.accessSpan, action.parameterSpan, action.inputSpan, execute]) {
      assert.ok(query({ span }).sites.some(s => s.operation?.id === operationId))
    }
    assert.equal(op.uses.length, 2)
    for (const use of op.uses) {
      for (const span of [use.span, use.sourceSpan, use.inputConstraint?.span].filter(Boolean)) {
        assert.ok(query({ span }).sites.some(s => s.operation?.id === operationId && s.use?.role === use.role))
      }
      if (use.field) {
        const field = query({ modelId: use.field.modelId, fieldId: use.field.id })
        assert.deepEqual(field.inputSites.map(s => s.use), [use])
      }
      if (use.role === "verificationId") assert.equal(use.direction, kind === "sendLoginCode" ? "output" : "input")
    }
  }
})

test("认证与分页按真实选用集合分开，登录和发码核同一模型，其他模型不能夹带保护列", () => {
  const login = {}, pages = {}
  const methods = ["loginWithPassword", "sendLoginCode", "loginWithSms"]
  const phone = { id: randomUUID(), modelId: randomUUID(), sensitive: {} }
  const sources = [
    [{ role: "userAccount", field: { modelId: phone.modelId } }], [{ role: "phone", field: phone }], [],
  ]
  const auth = new Map(methods.map((intent, i) => [i, { origin: { intent }, uses: sources[i] }]))
  const selected = [login, login, login, pages, pages].map((group, id) => ({ member: { id }, group }))
  const check = (members = selected, fields = [phone]) => checkAuthenticationGroups(members, auth, fields)
  check()
  check([...selected.slice(3), ...selected.slice(0, 3)])
  const password = new Map([[0, auth.get(0)]])
  const sms = new Map([[1, auth.get(1)], [2, auth.get(2)]])
  checkAuthenticationGroups(selected.slice(1), sms, [phone])
  const onlyPassword = [selected[0], ...selected.slice(3)]
  checkAuthenticationGroups(onlyPassword, password, [])
  assert.throws(() => checkAuthenticationGroups(onlyPassword, password, [phone]), /保护列/)
  for (const [i, group] of [[0, {}], [3, {}], [3, login]]) {
    assert.throws(() => check(selected.with(i, { ...selected[i], group })), /集合/)
  }
  assert.throws(() => check(selected.slice(1)), /各出现一次/)
  assert.throws(() => check(selected, [phone, { ...phone, id: randomUUID() }]), /保护列/)
  sources[0][0].field.modelId = randomUUID()
  assert.throws(() => check(), /同一认证模型/)
})

function mixedPlan() {
  const data = filteredPlan((action, model) => {
    delete action.protectedInputs
    delete model.unique
    for (const field of model.fields) delete field.sensitive
    action.projection = [{ name: "alias", field: { ...action.orderBy[0].field, span: span(52, 55) }, span: span(50, 55) }]
  })
  const page = data.operations[0]
  const group = data.assembly.groups[0]
  const login = { ...group, name: "login", span: span(300), selectedAt: { ...group.selectedAt, start: 7, end: 8 }, members: [] }
  data.assembly.groups.push(login)
  const source = authPlan("loginWithPassword").models[0]
  source.moduleId = page.moduleId
  for (const site of [source.span, ...source.fields.map(f => f.span), source.fields[2].sensitive.span]) {
    site.file = "module/auth.ts"
  }
  source.name = "Source"
  source.table = "source"
  data.models.push(source)
  for (const [i, method] of ["loginWithPassword", "sendLoginCode", "loginWithSms"].entries()) {
    // 三个意图在同一文件的不相交区间，列声明由登录与发码共用。
    const op = JSON.parse(JSON.stringify(authPlan(method).operations[0], (key, value) =>
      key === "start" || key === "end" ? value + 400 + 300 * i : value))
    op.moduleId = page.moduleId
    op.name = method
    const intent = op.action.intent
    if (i < 2) {
      const ref = intent.userAccount ?? intent.phone
      ref.field.model = source.name
      ref.fieldId = source.fields[i + 1].id
      if (intent.inputConstraint) intent.inputConstraint.fieldId = ref.fieldId
    }
    data.operations.push(op)
    login.members.push({ id: op.id, name: method, span: span(310 + i), declaration: op.span })
  }
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  return data
}

test("认证观察只核本组选用的方式，口令可独立使用，短信缺一项时只保留声明", () => {
  const data = mixedPlan()
  const [, password, issue, login] = data.operations
  const [, group] = data.assembly.groups
  const [, account, phone] = data.models[1].fields
  const bind = ticket => ({ ticket, signal: new AbortController().signal, current: () => true,
    observe: ticket => ({ ticket }) })
  function selected(...ops) {
    const plan = { ...data, buildId: "", models: data.models.slice(1), operations: ops,
      assembly: { ...data.assembly, groups: [{ ...group, members: group.members.filter(m => ops.some(o => o.id === m.id)) }] } }
    plan.buildId = createHash("sha256").update(JSON.stringify(plan)).digest("hex")
    const graph = new ApiGraph(plan)
    const scope = { applicationId: plan.assembly.application.id, environment: "test", domain: "test", buildId: plan.buildId }
    const field = ({ id }) => graph.query({ revision: plan.revision, buildId: plan.buildId,
      roots: [{ modelId: plan.models[0].id, fieldId: id }] }).results[0].inputSites?.map(s => s.use.role) ?? []
    return { graph, field, ticket: (op, purpose) => ({ ...scope, operationId: op.id, purpose }) }
  }
  const pass = selected(password)
  assert.deepEqual(pass.field(account), ["userAccount"])
  assert.deepEqual(pass.field(phone), [])
  assert.equal(pass.graph.bindLoginSession(pass.ticket(password, "adopt"), bind)().device, "unknown")
  const sms = selected(issue, login)
  assert.deepEqual(sms.field(account), [])
  assert.deepEqual(sms.field(phone), ["phone"])
  assert.equal(sms.graph.bindSmsAttempt(sms.ticket(issue, "issue"), bind)().issue, "unknown")
  assert.equal(sms.graph.bindSmsDelivery(sms.ticket(issue, "dispatch"), bind)().status, "unknown")
  assert.equal(sms.graph.bindSmsAttempt(sms.ticket(login, "confirm"), bind)().decision, "unknown")
  assert.equal(sms.graph.bindLoginSession(sms.ticket(login, "adopt"), bind)().device, "unknown")
  const deny = () => assert.fail("未选、错版或不完整的方式不能进入宿主核验")
  assert.equal(sms.graph.bindPasswordAttempt(sms.ticket(password), deny), undefined)
  assert.equal(pass.graph.bindSmsAttempt(pass.ticket(issue, "issue"), deny), undefined)
  assert.equal(sms.graph.bindLoginSession(pass.ticket(login, "adopt"), deny), undefined)
  for (const op of [issue, login]) {
    const partial = selected(password, op)
    assert.equal(partial.graph.bindPasswordAttempt(partial.ticket(password), deny), undefined)
    assert.equal(partial.graph.bindPasswordBatch(partial.ticket(password), deny), undefined)
    assert.equal(partial.graph.bindLoginSession(partial.ticket(password, "adopt"), deny), undefined)
    assert.equal(partial.graph.bindSmsAttempt(partial.ticket(op, op === issue ? "issue" : "confirm"), deny), undefined)
  }
})

test("独立分页反查分列直接投影、同列排序和可选筛选，不从普通轨迹推断条件采用", () => {
  const data = mixedPlan()
  const [page] = data.operations
  const [group] = data.assembly.groups
  const graph = new ApiGraph(data)
  const { revision, buildId } = data
  const [model] = data.models
  const [op, key, filter] = graph.query({ revision, buildId, roots: [
    { operationId: page.id, traceId: "unverified" },
    { modelId: model.id, fieldId: model.fields[0].id },
    { modelId: model.id, fieldId: model.fields[2].id },
  ] }).results
  assert.equal(op.execution.reason, "sensitive-static-only")
  assert.equal(key.projectionSites[0].use.output, "alias")
  assert.equal(key.orderSites[0].use.field.id, key.projectionSites[0].use.field.id)
  assert.equal(key.inputSites, undefined)
  assert.equal(filter.inputSites[0].use.conditionIndex, 1)
  assert.equal(filter.inputSites[0].use.input.optional, true)
  assert.equal(filter.inputSites[0].use.input.whenNull, "isNull")

  // 第二个分页根共用响应行，独立定位筛选与排序；单根运行视图的限制不影响静态反查。
  const extra = JSON.parse(JSON.stringify(page, (key, value) =>
    key === "start" || key === "end" ? value + 1600 : value))
  extra.id = randomUUID()
  extra.name = "second"
  extra.action.projection = page.action.projection
  data.operations.splice(1, 0, extra)
  group.members.push({ id: extra.id, name: extra.name, span: span(8), declaration: extra.span })
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  const multi = new ApiGraph(data)
  assert.equal(multi.bindPageObservation({ operationId: page.id }, () => assert.fail()), undefined)
  const [column, second] = multi.query({ revision, buildId: data.buildId, roots: [
    { modelId: model.id, fieldId: model.fields[0].id }, { span: extra.action.filters[0].span },
  ] }).results
  for (const sites of [column.projectionSites, column.orderSites]) {
    assert.deepEqual(sites.map(s => s.operation.id), [page.id, extra.id])
  }
  assert.deepEqual(second.sites.map(s => s.operation.id), [extra.id])
  assert.throws(() => new ApiGraph(data, {}), /受保护计划/)
})

test("认证拒绝错列、异常位置、额外输入及普通命令的提交证据", () => {
  const reject = (edit, reason) => assert.throws(() => new ApiGraph(authPlan("sendLoginCode", edit)), reason)
  reject(a => a.intent.kind = "other", /具名能力/)
  reject(a => a.intent.verificationId.extra = true, /额外字段/)
  reject(a => a.recovery = null, /额外字段/)
  reject(a => a.inputSpan.end++, /原实参/)
  reject(a => a.accessSpan = a.parameterSpan, /原实参/)
  reject(a => a.intent.phone.field.via = "other", /真实文本列/)
  reject((a, d) => a.intent.phone.fieldId = d.models[0].fields[1].id, /真实文本列/)
  reject(a => a.intent.inputConstraint.maxLength = 8, /排除空值/)
  reject(a => a.intent.verificationId.span.file = "/outside.ts", /对应模块/)
  reject(a => {
    const source = a.intent.verificationId.sourceSpan
    source.start = source.end - 1
  }, /原 SDK 声明/)
  reject(a => a.intent.verificationId.span.start = 90, /声明位置重叠/)
  const data = authPlan("loginWithSms", (_, d) => {
    d.assembly.groups[0].selectedAt = null
    d.operations = []
  })
  const operationId = data.assembly.groups[0].members[0].id
  const answer = new ApiGraph(data).query({ revision: data.revision, buildId: data.buildId, roots: [{ operationId }] })
  assert.equal(answer.results[0].execution.reason, "not-selected")
})

function ordinary(access) {
  const data = plan()
  const op = data.operations[0]
  for (const field of data.models[0].fields) delete field.sensitive
  for (const projection of op.action.projection) {
    delete projection.masked
    projection.span.end = projection.field.span.end
  }
  op.span = span(76)
  data.assembly.groups[0].members[0].declaration = op.span
  if (access !== undefined) op.access = access
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  return data
}

test("普通投影互换输出名后保留静态来源，不能沿用旧构建的执行、核验或采样", () => {
  const data = ordinary()
  const { id: operationId, action } = data.operations[0]
  const trace = { buildId: data.buildId, operationId, traceId: "read", outcome: "read", inputCount: 1,
    sqlCount: 1, statements: [{ kind: "limit", columns: ["a", "b"], inputIndexes: [], matchedIndexes: [],
      conditionIndexes: [], rowCount: 1 }] }
  const roots = [{ operationId, traceId: trace.traceId }, { modelId: data.models[0].id, verificationId: "check" },
    { operationId, sampleId: "sample", verificationId: "check" }, { operationId }]
  const query = (...evidence) => new ApiGraph(data).query({ revision: data.revision, buildId: data.buildId, roots },
    ...evidence).results
  assert.equal(query([trace])[0].execution.kind, "execution")
  const [left, right] = action.projection
  ;[left.name, right.name] = [right.name, left.name]
  function* unused() { assert.fail("原计划不符时不应读取外部记录") }
  const [op, model, sample, source] = query(unused(), unused(), unused())
  for (const gap of [op.execution, op.protection, model.protection, sample]) {
    assert.deepEqual(gap, { kind: "gap", reason: "build-mismatch" })
  }
  assert.equal(source.execution.reason, "no-trace-requested")
  assert.equal(source.protection.reason, "static-only")
  assert.deepEqual(source.uses.filter(use => use.role === "read").map(use => use.output), ["alias1", "alias0"])
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  assert.equal(query([trace])[0].execution.reason, "trace-mismatch")
})

test("候选先指出核对记录或字段错误，重算候选证据仍不能沿用旧计划标识", () => {
  const data = ordinary()
  const { id: operationId, name } = data.operations[0]
  const fields = ["alias0", "alias1"].map((name, i) => ({ name, kind: "text", nullable: !!i, maxLength: 32 }))
  const approval = { buildId: data.buildId, providerApplicationId: data.assembly.application.id,
    consumerProjectId: randomUUID(), target: "web", operations: [{ operationId, input: [], output: fields.map(f => "list." + f.name) }] }
  const candidate = { ...approval, candidateId: randomUUID(), formatVersion: 1, operations: [
    { operationId, name, kind: "query", errors: queryErrors, input: { kind: "none" },
      output: { kind: "list", name: "list", maxItems: 1, fields } },
  ] }
  const check = () => ({ scope: "candidate", complete: true, approval, candidate,
    evidenceId: createHash("sha256").update(JSON.stringify([data, approval, candidate])).digest("base64url") })
  const original = check()
  assert.doesNotThrow(() => new ApiGraph(data, original))
  data.revision = "edited"
  assert.throws(() => new ApiGraph(data, original), /证据已变化/)
  assert.throws(() => new ApiGraph(data, check()), /原构建标识不符/)
  fields[0].nullable = true
  assert.throws(() => new ApiGraph(data, check()), /类型或可空性/)
})

test("按主键身份和条件位置反查同一筛选，不推断已执行", () => {
  const data = ordinary()
  const { id: operationId, action } = data.operations[0]
  const { id: modelId, fields } = data.models[0]
  const key = { field: fields[0].name, input: "id", span: span(98, 104), inputSpan: span(101, 104) }
  Object.assign(action, { bound: { kind: "one", key }, orderBy: [], result: "row", resultMaxItems: null })
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  const [root, column, source, other] = new ApiGraph(data).query({
    revision: data.revision, buildId: data.buildId, roots: [
      { operationId }, { modelId, fieldId: fields[0].id }, { span: key.inputSpan }, { modelId, fieldId: fields[1].id },
    ],
  }).results
  const filter = root.uses.find(use => use.role === "filter")
  assert.equal(filter.conditionIndex, 0)
  assert.equal(column.inputSites.length, 1)
  assert.equal(column.inputSites[0].operation.id, operationId)
  assert.deepEqual(column.inputSites[0].use, filter)
  assert.deepEqual(source.sites, column.inputSites)
  assert.equal(other.inputSites, undefined)
  assert.equal(root.execution.reason, "no-trace-requested")
})

test("访问例外属于根操作，声明不证明授权，也不能替代认证意图", () => {
  for (const mode of [undefined, "public", "authenticated"]) {
    const access = mode && { mode, span: span(80, 82 + mode.length) }
    const data = ordinary(access)
    const { revision, buildId } = data
    const { id: operationId, name } = data.operations[0]
    const graph = new ApiGraph(data)
    const answer = graph.query({ revision, buildId, roots: [{ operationId }] })
    assert.equal(answer.authorization, "requirements-only")
    assert.deepEqual(answer.results[0].origin.access, access)
    assert.equal(answer.results[0].execution.reason, "no-trace-requested")
    if (!access) continue
    const [site] = graph.query({ revision, buildId, roots: [{ span: access.span }] }).results[0].sites
    assert.equal(site.role, "access")
    assert.equal(site.operation.id, operationId)
    const scope = { buildId, providerApplicationId: data.assembly.application.id, consumerProjectId: randomUUID(),
      target: "web", operations: [{ operationId, input: [], output: [] }] }
    const candidate = { ...scope, formatVersion: 1, candidateId: randomUUID(), operations: [{ operationId, name }] }
    const evidenceId = createHash("sha256").update(JSON.stringify([data, scope, candidate])).digest("base64url")
    assert.throws(() => new ApiGraph(data, { scope: "candidate", complete: true, approval: scope, candidate, evidenceId }),
      /带访问例外的操作/)
    access.mode = mode === "public" ? "authenticated" : "public"
    access.span.end = 82 + access.mode.length
    assert.throws(() => new ApiGraph(data), /构建标识/)
  }
  const access = { mode: "public", span: span(80, 88) }
  for (const invalid of [null, { ...access, mode: "other" }, { ...access, extra: true },
    ...[span(77, 85), span(80, 87), span(98, 106), { ...span(80, 88), file: "module/other.ts" }]
      .map(span => ({ ...access, span }))]) {
    assert.throws(() => new ApiGraph(ordinary(invalid)), /对象|访问例外/)
  }
  const duplicate = authPlan("loginWithSms", (_, data) => { data.operations[0].access = access })
  assert.throws(() => new ApiGraph(duplicate), /认证声明/)
})

function receiptPlan() {
  const data = updatePlan((action, model) => {
    delete action.protectedInputs
    for (const field of model.fields) delete field.sensitive
    action.set = [action.set[1]]
    action.recovery = "receipt"
    action.recoverySpan = span(183, 192)
    action.span = span(195)
  })
  data.assembly.groups[0].members.shift()
  data.operations.shift()
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  return data
}

test("普通更新的原键、旧版本和可选赋值按永久列分别反查", () => {
  const data = receiptPlan()
  const graph = new ApiGraph(data)
  const query = root => graph.query({ revision: data.revision, buildId: data.buildId, roots: [root] }).results[0]
  const operationId = data.operations[0].id
  const { uses, execution } = query({ operationId })
  assert.deepEqual(uses.map(use => use.role), ["key", "version", "write"])
  assert.equal(uses[2].input.optional, true)
  assert.equal(execution.reason, "no-trace-requested")
  for (const use of uses) {
    const field = query({ modelId: use.field.modelId, fieldId: use.field.id })
    const sites = use.field.system ? field.systemSites : field.inputSites
    assert.deepEqual(sites.filter(s => s.role === "use"), query({ span: use.input.span }).sites)
  }
})

test("回执只按根声明独立定位，不凭承诺确认实际提交", () => {
  const data = receiptPlan()
  const op = data.operations[0]
  const { revision, buildId } = data
  const [result, position] = new ApiGraph(data).query({ revision, buildId,
    roots: [{ operationId: op.id }, { span: op.action.recoverySpan }] }).results
  assert.equal(result.execution.reason, "no-trace-requested")
  assert.deepEqual(result.batch.recoverySpan, op.action.recoverySpan)
  assert.equal(position.sites[0].role, "recovery")
  assert.equal(position.sites[0].operation.id, op.id)
  for (const invalid of [null, span(183, 191), span(181, 190), span(186, 195), { ...span(183, 192), file: "module/other.ts" }]) {
    const copy = structuredClone(data)
    copy.operations[0].action.recoverySpan = invalid
    assert.throws(() => new ApiGraph(copy), /回执|模块/)
  }
  const wrongInput = structuredClone(data)
  wrongInput.operations[0].action.set[0].inputSpan = op.action.recoverySpan
  assert.throws(() => new ApiGraph(wrongInput), /原输入/)
  op.access = { mode: "public", span: op.action.recoverySpan }
  assert.throws(() => new ApiGraph(data), /回执/)
  delete op.access
  op.action.recovery = null
  assert.throws(() => new ApiGraph(data), /回执/)
})

test("口令核对只接受本次宿主绑定，单独确认持久裁决，送达和接管各自取证", () => {
  const data = authPlan("loginWithPassword")
  const graph = new ApiGraph(data)
  const scope = { applicationId: data.assembly.application.id, operationId: data.operations[0].id,
    buildId: data.buildId, domain: "test", environment: "isolated" }
  let approved = true
  let facts = { admission: "accepted", decision: "committed" }
  let confirmed = false
  const bind = ticket => ({
    ticket, signal: new AbortController().signal, current: () => approved,
    observe: current => ({ ticket: current, ...facts }),
    confirmDecision: proof => confirmed ? proof : undefined,
  })
  const read = graph.bindPasswordAttempt(scope, bind)
  const unknown = { admission: "accepted", decision: "unknown", delivery: "unknown", inspection: "unknown",
    adoption: "unknown", takeover: "unknown", renewal: "unknown", logout: "unknown" }
  assert.deepEqual(read(), unknown)
  facts.decision = "pending"
  assert.deepEqual(read(), { ...unknown, decision: "pending" })
  facts = { admission: "accepted", decision: "committed", delivery: "stale", inspection: "checked", adoption: "granted" }
  confirmed = true
  assert.deepEqual(read(), { ...unknown, ...facts })
  facts.takeover = "failed"
  assert.deepEqual(read(), { ...unknown, ...facts })
  facts = { admission: "accepted", decision: "committed", delivery: "received", adoption: "granted",
    takeover: "confirmed", renewal: "renewed", logout: "revoked" }
  assert.deepEqual(graph.bindPasswordAttempt(scope, bind)(), { ...unknown, ...facts })
  approved = false
  assert.equal(read(), undefined)
  approved = true
  assert.equal(read(), undefined)
  facts = { admission: "denied" }
  assert.deepEqual(graph.bindPasswordAttempt(scope, bind)(), { ...unknown, admission: "denied" })
  facts = { admission: "accepted", decision: "rejected" }
  assert.deepEqual(graph.bindPasswordAttempt(scope, bind)(), { ...unknown, decision: "rejected" })
  const reject = graph.bindPasswordAttempt(scope, bind)
  assert.equal(reject().decision, "rejected")
  facts.decision = "committed"
  assert.equal(reject(), undefined)
  assert.equal(reject(), undefined)
  facts = { decision: "rejected", logout: "denied" }
  assert.equal(graph.bindPasswordAttempt(scope, bind)().decision, "rejected")
  const history = graph.bindPasswordAttempt(scope, bind)
  facts = { decision: "committed" }
  assert.equal(history().decision, "committed")
  facts = { logout: "revoked", inspection: "denied" }
  assert.deepEqual(history(), { ...unknown, admission: "unknown", ...facts })
  for (const session of [{ adoption: "granted" }, { takeover: "confirmed" }, { renewal: "renewed" }, { logout: "revoked" }]) {
    const denied = { decision: "rejected" }
    facts = { ...denied, ...session }
    assert.equal(graph.bindPasswordAttempt(scope, bind)(), undefined)
    for (const [first, next] of [[denied, session], [session, denied]]) {
      const same = graph.bindPasswordAttempt(scope, bind)
      facts = first
      assert.ok(same())
      facts = {}
      assert.equal(same().decision, "unknown")
      facts = next
      assert.equal(same(), undefined)
      facts = first
      assert.equal(same(), undefined)
    }
  }
})

test("口令观察拒绝其他意图、过期票据、混入的回执和原文，读取期间撤销立即生效", () => {
  const data = authPlan("loginWithPassword")
  const graph = new ApiGraph(data)
  const scope = { applicationId: data.assembly.application.id, operationId: data.operations[0].id,
    buildId: data.buildId, domain: "test", environment: "isolated" }
  const controller = new AbortController()
  const bind = ticket => ({ ticket, signal: controller.signal, current: () => true, observe: ticket => ({ ticket }) })
  const trusted = ticket => ticket.domain === scope.domain && ticket.environment === scope.environment &&
    ticket.intent === "loginWithPassword" ? bind(ticket) : undefined
  for (const key of Object.keys(scope)) {
    assert.equal(graph.bindPasswordAttempt({ ...scope, [key]: "different" }, trusted), undefined)
  }
  const unconfirmed = graph.bindPasswordAttempt(scope, t => ({ ...bind(t),
    observe: ticket => ({ ticket, decision: "committed", delivery: "received" }),
    confirmDecision: proof => ({ ...proof }),
  }))
  assert.equal(unconfirmed().decision, "unknown")
  assert.equal(unconfirmed().delivery, "received")
  for (const key of Object.keys(scope)) {
    assert.equal(graph.bindPasswordAttempt({ ...scope, [key]: "" }, bind), undefined)
  }
  for (const kind of ["loginWithSms", "sendLoginCode"]) {
    const p = authPlan(kind)
    assert.equal(new ApiGraph(p).bindPasswordAttempt({ ...scope, applicationId: p.assembly.application.id,
      operationId: p.operations[0].id, buildId: p.buildId }, bind), undefined)
  }
  assert.equal(graph.bindPasswordAttempt(scope, ticket => bind({ ...ticket })), undefined)
  const host = bind(null)
  const reuse = ticket => { host.ticket = ticket; return host }
  const first = graph.bindPasswordAttempt(scope, reuse)
  assert.equal(typeof first, "function")
  assert.equal(graph.bindPasswordAttempt(scope, reuse), undefined)
  assert.equal(first(), undefined)
  let earlier
  const replay = graph.bindPasswordAttempt(scope, t => ({ ...bind(t), observe: ticket => earlier ??= { ticket } }))
  assert.equal(replay().decision, "unknown")
  assert.equal(replay(), undefined)
  for (const extra of [{ receiptLookup: true }, { receiptStatus: "committed" }, { attemptId: "extra" },
    { input: "extra" }, { decision: "invalid" }, { decision: "rejected", takeover: "confirmed" }]) {
    const read = graph.bindPasswordAttempt(scope, t => ({ ...bind(t), observe: ticket => ({ ticket, ...extra }) }))
    assert.equal(read(), undefined)
  }
  const revoked = graph.bindPasswordAttempt(scope, t => ({ ...bind(t),
    observe: ticket => ({ ticket, decision: "committed" }),
    confirmDecision: proof => { controller.abort(); return proof },
  }))
  assert.equal(revoked(), undefined)
})

test("受信分页分开核对语句、完整范围、空值与交付，不从驱动行数推断总数", () => {
  const data = mixedPlan()
  const graph = new ApiGraph(data)
  const [page] = data.operations
  const [model] = data.models
  const scope = { domain: randomUUID(), environment: randomUUID(), applicationId: data.assembly.application.id,
    operationId: page.id, buildId: data.buildId, targetDigest: randomUUID() }
  const step = { kind: "page", columns: [model.fields[0].name], inputIndexes: [], matchedIndexes: [],
    conditionIndexes: [0, 1], rowCount: 1 }
  const trace = { buildId: data.buildId, operationId: page.id, traceId: randomUUID(), outcome: "read",
    inputCount: 1, verificationStatus: "checked", verificationId: randomUUID(), verificationAllowed: true,
    driverCallCount: 1, sqlCount: 1, statements: [step], resultCount: 0 }
  const signal = new AbortController()
  let facts
  const bind = ticket => {
    assert.equal(Object.hasOwn(ticket, "access"), false)
    assert.equal(ticket.modelId, model.id)
    assert.deepEqual(ticket.filter, model.fields.slice(1, 3).map(f => f.id))
    assert.deepEqual(ticket.read, ticket.order)
    return { ticket, signal: signal.signal, current: () => true,
      observe: request => ({ ticket: request, trace: JSON.stringify(trace) }),
      confirm: observation => facts && { observation, ...facts } }
  }
  for (const key of ["applicationId", "operationId", "buildId"]) {
    assert.equal(graph.bindPageObservation({ ...scope, [key]: randomUUID() }, () => assert.fail()), undefined)
  }
  let earlier
  assert.equal(graph.bindRelatedPageObservation(scope, () => assert.fail()), undefined)
  const replay = graph.bindPageObservation(scope, t => ({ ...bind(t),
    observe: request => earlier ??= { ticket: request, trace: JSON.stringify(trace) } }))
  assert.equal(replay().outcome, "read")
  assert.equal(replay(), undefined)
  const revoked = new AbortController()
  const stopped = graph.bindPageObservation(scope, t => ({ ...bind(t), signal: revoked.signal,
    confirm(observation) { revoked.abort(); return { observation } } }))
  assert.equal(stopped(), undefined)
  assert.equal(stopped(), undefined)
  const read = graph.bindPageObservation(scope, bind)
  assert.equal(read().authorization, "unknown")
  assert.equal(read().total, "unknown")
  assert.equal(read().admission, "unknown")
  assert.equal(read().capacity, null)
  trace.capacity = { role: "online", decision: "admitted" }
  assert.deepEqual(read().capacity, trace.capacity)
  trace.capacity.decision = "full"
  assert.equal(graph.bindPageObservation(scope, bind)(), undefined)
  delete trace.capacity
  assert.deepEqual(read().filters[1], { index: 1, input: "unknown", use: "applied" })
  facts = { inputs: ["present", "null"], authorization: { pathCount: 1, allowedKeyCount: 0 },
    delivery: "delivered", total: "0" }
  const result = read()
  assert.equal(result.total, "0")
  assert.equal(result.rows, 1)
  assert.equal(result.resultCount, 0)
  assert.equal(result.filters[1].input, "null")
  for (const value of [trace.traceId, trace.verificationId, scope.operationId, scope.domain, model.id]) {
    assert.equal(JSON.stringify(result).includes(value), false)
  }
  for (const change of [{ observation: {} }, { report: "{}" }, { inputs: ["null", "null"] },
    { inputs: ["present", "omitted"] }, { total: "1" }, { authorization: "denied" },
    { authorization: { pathCount: 0, allowedKeyCount: 1 } }, { revokedWhileWaiting: true }]) {
    const previous = facts
    facts = { ...facts, ...change }
    assert.equal(graph.bindPageObservation(scope, bind)(), undefined)
    facts = previous
  }
  facts = undefined
  for (const indexes of [[1, 0], [1], [0, 0], [0, 2]]) {
    step.conditionIndexes = indexes
    assert.equal(graph.bindPageObservation(scope, bind)(), undefined)
  }
  delete step.conditionIndexes
  assert.equal(read().filters[1].use, "unknown")
  step.conditionIndexes = [0]
  assert.equal(read().filters[1].use, "skipped")
  trace.outcome = "failed"
  delete trace.resultCount
  assert.equal(read().revokedWhileWaiting, "unknown")
  facts = { revokedWhileWaiting: true, delivery: "withheld" }
  assert.equal(read().delivery, "withheld")
  assert.equal(read().total, "unknown")
  signal.abort()
  assert.equal(read(), undefined)
})

test("认证集合与关联分页按同一外键角色反查，单表执行证据不能沿用", () => {
  const data = mixedPlan()
  const base = data.models[0]
  const parent = structuredClone(base)
  Object.assign(parent, { id: randomUUID(), name: "Parent", table: "parent" })
  parent.span.file = "module/parent.ts"
  for (const field of parent.fields) {
    field.id = field.id.includes("/") ? parent.id + "/" + field.kind : randomUUID()
    field.span.file = parent.span.file
  }
  data.models.push(parent)
  const [, from, other] = base.fields
  for (const field of [from, other]) {
    Object.assign(field, { kind: "reference", references: parent.name, nullable: false })
    delete field.maxLength
  }
  const [op] = data.operations
  const action = op.action
  const [key, text] = parent.fields
  const ref = { model: parent.name, field: text.name, via: from.name }
  action.projection.push({ name: "label", field: { ...ref, span: span(60) }, span: span(60) })
  const input = action.filters[1]
  input.field = { ...ref, span: span(196) }
  input.operator = "includes"
  action.filters = [input]
  action.orderBy.unshift({ field: { ...ref, span: span(212) }, span: span(202, 209), direction: "desc" })
  function load() {
    data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
    return new ApiGraph(data)
  }
  const graph = load()
  const roots = [[base, from], [parent, key], [parent, text]].map(([model, field]) =>
    ({ modelId: model.id, fieldId: field.id }))
  const query = g => g.query({ roots, revision: data.revision, buildId: data.buildId }).results
  for (const result of query(graph)) {
    assert.equal(result.projectionSites[0].use.output, "label")
    assert.equal(result.inputSites[0].use.conditionIndex, 0)
    assert.equal(result.orderSites[0].use.join.from.id, from.id)
  }
  const scope = { domain: randomUUID(), environment: randomUUID(), applicationId: data.assembly.application.id,
    operationId: op.id, buildId: data.buildId, targetDigest: randomUUID() }
  assert.equal(graph.bindPageObservation(scope, () => assert.fail()), undefined)
  const step = { kind: "page", columns: [base.fields[0].name, text.name], inputIndexes: [], matchedIndexes: [],
    conditionIndexes: [0], parameterCount: 9, rowCount: 1 }
  const trace = { buildId: data.buildId, operationId: op.id, traceId: randomUUID(), outcome: "read",
    inputCount: 1, verificationStatus: "checked", verificationId: randomUUID(), verificationAllowed: true,
    driverCallCount: 1, sqlCount: 1, statements: [step], resultCount: 1 }
  const observe = facts => graph.bindRelatedPageObservation(scope, ticket => {
    assert.equal(ticket.foreignKeyId, from.id)
    assert.equal(ticket.parentModelId, parent.id)
    assert.equal(ticket.parentKeyId, key.id)
    assert.equal(ticket.nullable, false)
    return { ticket, signal: new AbortController().signal, current: () => true,
      observe: request => ({ ticket: request, trace: JSON.stringify(trace) }),
      confirm: observation => ({ observation, inputs: ["present"], ...facts }) }
  })()
  assert.equal(observe().authorization, "unknown")
  assert.equal(observe({ authorization: { pathCount: 2, allowedKeyCount: 1 } }), undefined)
  assert.equal(observe({ authorization: { pairedPathCount: 1, allowedKeyCount: 1 } }), undefined)
  const authorization = { pairedPathCount: 2, allowedKeyCount: 1 }
  const result = observe({ authorization, delivery: "delivered", total: "1" })
  assert.deepEqual(result.authorization, authorization)
  assert.equal(result.filters[0].use, "applied")
  assert.equal(observe({ pairingChangedWhileWaiting: true }), undefined)
  trace.outcome = "failed"
  delete trace.resultCount
  assert.equal(observe().pairingChangedWhileWaiting, "unknown")
  const withheld = observe({ pairingChangedWhileWaiting: true, delivery: "withheld" })
  assert.equal(withheld.pairingChangedWhileWaiting, true)
  assert.equal(withheld.total, "unknown")
  assert.equal(withheld.revokedWhileWaiting, "unknown")
  for (const id of [from.id, parent.id, key.id, scope.domain, op.id, trace.traceId]) {
    assert.equal(JSON.stringify([result, withheld]).includes(id), false)
  }
  input.field.via = other.name
  assert.throws(load, /同一外键角色/)
  action.filters = []
  from.nullable = true
  assert.throws(load, /关联排序/)
  action.orderBy.shift()
  const { projection } = query(load())[0].projectionSites[0].use.join
  assert.equal(projection.nullable, true)
  assert.deepEqual(projection.nullCheck, { fieldId: from.id, permission: "read" })
  from.references = base.name
  action.projection[1].field = { model: base.name, field: other.name, via: from.name, span: span(60) }
  assert.throws(load, /独立普通目标/)
})

test("与认证共同选用的单表分页可独立声明访问例外，原单表观察资格不扩大", () => {
  const data = mixedPlan()
  const [op] = data.operations
  const load = () => {
    data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
    return new ApiGraph(data)
  }
  for (const mode of ["authenticated", "public"]) {
    op.access = { mode, span: span(98, 100 + mode.length) }
    const alias = op.action.filters[1].inputAlias
    alias.span = span(116)
    alias.sourceSpan = span(120, 123)
    const graph = load()
    const scope = { applicationId: data.assembly.application.id, environment: randomUUID(), domain: randomUUID(),
      targetDigest: randomUUID(), buildId: data.buildId, operationId: op.id }
    assert.equal(graph.bindPageObservation(scope, () => assert.fail()), undefined)
    const other = mode === "public" ? "authenticated" : "public"
    assert.equal(graph.bindPageObservation({ ...scope, access: other }, () => assert.fail()), undefined)
    const read = graph.bindPageObservation({ ...scope, access: mode }, ticket => {
      assert.equal(ticket.access, mode)
      return { ticket, signal: new AbortController().signal, current: () => true,
        observe: request => ({ ticket: request, trace: JSON.stringify({ buildId: data.buildId, operationId: op.id,
          traceId: randomUUID(), outcome: "rejected", inputCount: 1, verificationStatus: "notReached",
          driverCallCount: 0, sqlCount: 0, statements: [] }) }) }
    })
    assert.equal(read().authorization, "unknown")
    const { results } = graph.query({ revision: data.revision, buildId: data.buildId,
      roots: [{ span: op.access.span }, { operationId: op.id, traceId: "unverified" }] })
    assert.equal(results[0].sites[0].operation.id, op.id)
    assert.deepEqual(results[1].origin.access, op.access)
    assert.equal(results[1].execution.reason, "sensitive-static-only")
    op.access.span.end = alias.span.start
    assert.throws(load, /输入别名和筛选之前/)
  }
})

function storePlan() {
  const data = filteredPlan()
  const [model] = data.models
  const other = updatePlan()
  const write = JSON.parse(JSON.stringify(other.operations[1], (key, value) =>
    key === "start" || key === "end" ? value + 300 : value))
  write.moduleId = model.moduleId
  write.action.set.splice(1, 1)
  for (const [i, input] of write.action.protectedInputs.entries()) input.fieldId = model.fields[i + 1].id
  write.action.set[1].inputConstraint.fieldId = model.fields[2].id
  data.operations.push(write)
  data.assembly.groups[0].members.push({ id: write.id, name: write.name, span: span(8), declaration: write.span })
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  return data
}

test("受控存储只核同一双根的匿名成本与终态，不把锁定和已回滚的更新计作提交", () => {
  const data = storePlan()
  const graph = new ApiGraph(data)
  const [page, write] = data.operations
  const [key, a, b, version] = data.models[0].fields
  const scope = { applicationId: data.assembly.application.id, environment: randomUUID(), domain: randomUUID(),
    targetDigest: randomUUID(), buildId: data.buildId, operationId: write.id }
  const lock = { kind: "updateLock", columns: [key.name, version.name], rowCount: 2,
    inputIndexes: [0, 1], matchedIndexes: [0, 1], parameterCount: 2, bindingElementCount: 4 }
  const first = { kind: "protectedUpdate", columns: [a.name], rowCount: 1, inputIndexes: [1],
    matchedIndexes: [1], parameterCount: 4, bindingElementCount: 4 }
  const last = { ...first, columns: [b.name], inputIndexes: [0], matchedIndexes: [] }
  delete last.rowCount
  const trace = { buildId: data.buildId, traceId: randomUUID(), operationId: write.id, verificationStatus: "notReached",
    outcome: "rolledBack", sqlCount: 3, inputCount: 2, groupCount: 2, statements: [lock, first, last] }
  const controller = new AbortController()
  const bind = ticket => {
    assert.equal(ticket.uniqueFieldId, a.id)
    assert.equal(ticket.nullableFieldId, b.id)
    return { ticket, signal: controller.signal, current: () => true,
      observe: request => ({ ticket: request, trace: JSON.stringify(trace) }) }
  }
  const observe = graph.bindStoreObservation(scope, bind)
  trace.capacity = { role: "online", decision: "admitted" }
  assert.equal(graph.bindStoreObservation(scope, bind)(), undefined)
  delete trace.capacity
  const rollback = observe()
  assert.equal(rollback.outcome, "rolledBack")
  assert.equal(rollback.statements[2].rowCount, null)
  assert.equal(rollback.statements[2].matchedCount, null)
  assert.deepEqual(rollback.statements[1].assignments, [0])
  assert.equal(rollback.driverCallCount, null)
  for (const id of [a.id, b.id, write.id, trace.traceId, scope.domain]) assert.ok(!JSON.stringify(rollback).includes(id))
  trace.outcome = "committed"
  trace.resultCount = 0
  assert.equal(observe(), undefined)
  Object.assign(last, { rowCount: 1, matchedIndexes: [0] })
  assert.equal(observe().outcome, "committed")
  last.inputIndexes = last.matchedIndexes = [1]
  assert.equal(observe(), undefined)
  const step = { kind: "protectedPage", columns: [a.name, b.name], conditionIndexes: [0], inputIndexes: [],
    matchedIndexes: [], parameterCount: 2, bindingElementCount: 3, rowCount: 0 }
  Object.assign(trace, { operationId: page.id, inputCount: 1, sqlCount: 1, outcome: "read", statements: [step] })
  delete trace.groupCount
  assert.equal(observe(), undefined)
  const read = graph.bindStoreObservation({ ...scope, operationId: page.id }, bind)
  assert.deepEqual(read().conditions, [0])
  assert.equal(read().statements[0].rowCount, 0)
  step.columns.reverse()
  assert.equal(read(), undefined)
  step.columns.reverse()
  step.conditionIndexes = [1]
  assert.equal(read(), undefined)
  step.conditionIndexes = [0]
  trace.buildId = randomUUID()
  assert.equal(read(), undefined)
  trace.buildId = data.buildId
  step.extra = true
  assert.equal(graph.bindStoreObservation({ ...scope, operationId: page.id }, bind)(), undefined)
  delete step.extra
  controller.abort()
  assert.equal(read(), undefined)
})

test("短信申请、登录与只读复核分开绑定，入口拒绝不能证明原尝试已裁决", () => {
  const data = mixedPlan()
  const graph = new ApiGraph(data)
  const [, password, issue, login] = data.operations
  const scope = { applicationId: data.assembly.application.id, environment: randomUUID(), domain: randomUUID(),
    buildId: data.buildId, operationId: login.id, purpose: "confirm" }
  const controller = new AbortController()
  let facts = {}
  let verified = false
  const bind = ticket => ({ ticket, signal: controller.signal, current: () => true,
    observe: ticket => ({ ticket, ...facts }), confirmDecision: proof => verified ? proof : undefined })
  for (const change of [{ operationId: issue.id }, { operationId: password.id }, { purpose: "issue" },
    { purpose: "other" }, { buildId: randomUUID() }]) {
    assert.equal(graph.bindSmsAttempt({ ...scope, ...change }, () => assert.fail()), undefined)
  }
  const partial = authPlan("loginWithSms")
  assert.equal(new ApiGraph(partial).bindSmsAttempt({ ...scope, applicationId: partial.assembly.application.id,
    operationId: partial.operations[0].id, buildId: partial.buildId }, () => assert.fail()), undefined)
  const request = graph.bindSmsAttempt({ ...scope, operationId: issue.id, purpose: "issue" }, bind)
  const confirm = graph.bindSmsAttempt(scope, bind)
  const inspect = graph.bindSmsAttempt({ ...scope, purpose: "inspect" }, bind)
  facts = { issue: "committed", dispatch: "allowed" }
  assert.equal(request().issue, "unknown")
  verified = true
  assert.equal(request().issue, "committed")
  assert.equal(confirm(), undefined)
  facts = { dispatch: "denied" }
  assert.equal(request().dispatch, "denied")
  const allowed = { dispatch: "allowed" }, rolledBack = { issue: "rolledBack" }
  for (const [first, next] of [[allowed, rolledBack], [rolledBack, allowed]]) {
    const same = graph.bindSmsAttempt({ ...scope, operationId: issue.id, purpose: "issue" }, bind)
    facts = first
    assert.ok(same())
    facts = next
    assert.equal(same(), undefined)
    assert.equal(same(), undefined)
  }
  facts = { admission: "denied", decision: "rejected" }
  assert.equal(confirm(), undefined)
  facts = { admission: "denied" }
  assert.equal(confirm().decision, "unknown")
  facts = { admission: "accepted", finalization: "denied", decision: "pending" }
  const pending = graph.bindSmsAttempt(scope, bind)()
  assert.equal(pending.decision, "pending")
  assert.equal(pending.finalization, "denied")
  facts = { admission: "accepted", decision: "rejected" }
  verified = false
  const attempt = graph.bindSmsAttempt(scope, bind)
  assert.equal(attempt().decision, "unknown")
  verified = true
  assert.equal(attempt().decision, "rejected")
  facts = { decision: "committed" }
  assert.equal(attempt(), undefined)
  assert.equal(inspect(), undefined)
  facts = { inspection: "absent" }
  assert.equal(inspect().decision, "unknown")
  facts = { inspection: "checked", decision: "committed" }
  const checked = graph.bindSmsAttempt({ ...scope, purpose: "inspect" }, bind)
  const result = checked()
  assert.equal(result.decision, "committed")
  assert.deepEqual(Object.keys(result).sort(), ["admission", "decision", "dispatch", "finalization", "inspection", "issue"])
  for (const extra of [{ receiptLookup: true }, { input: "extra" }, { takeover: "confirmed" }]) {
    facts = { ...extra }
    assert.equal(checked(), undefined)
  }
  controller.abort()
  assert.equal(checked(), undefined)
})

test("内容轮换逐批核对封装数量，库存清零与本装配撤旧分别取证", () => {
  const data = storePlan()
  const graph = new ApiGraph(data)
  const [read, write] = data.operations
  const scope = { applicationId: data.assembly.application.id, environment: randomUUID(), domain: randomUUID(),
    targetDigest: randomUUID(), buildId: data.buildId, operationId: write.id }
  const purpose = "contentRotation"
  const stage = (stage, oldCount, changedContent = 0) => ({
    stage, oldCount, newCount: 6 - oldCount, changedContent, changedLookup: 0, changedVersion: 0,
    unchangedLookupGeneration: true, unchangedUniqueConstraint: true,
  })
  const stages = [stage("baseline", 6), stage("activate", 6),
    { ...stage("write", 4, 2), changedVersion: 1, changedLookup: 1 },
    stage("duplicateRejected", 4), stage("staleRejected", 4), stage("replace", 0, 4)]
  const rotation = { maintenanceSeparated: true, earlyRetireBlocked: true, replaced: [4] }
  const evidence = { buildId: data.buildId, operationId: write.id, kind: purpose, stages, rotation }
  const controller = new AbortController()
  function inspect(value, target = { ...scope, purpose }) {
    return graph.bindStoreObservation(target, ticket => ({
      ticket, signal: controller.signal, current: () => true,
      observe: request => ({ ticket: request, trace: JSON.stringify(value) }),
    }))?.()
  }
  assert.equal(inspect(evidence).revocation, "unknown")
  assert.equal(inspect(evidence, scope), undefined)
  assert.equal(inspect(evidence, { ...scope, purpose, operationId: read.id }), undefined)
  stages.push(stage("revoke", 0))
  assert.equal(inspect(evidence), undefined)
  const complete = { ...evidence, rotation: { ...rotation, revocationApprovalChecked: true },
    oldReadDenied: true, oldWriteDenied: true }
  const result = inspect(complete)
  assert.equal(result.revocation, "local")
  assert.equal(result.stages[5].changedContent, 4)
  assert.deepEqual(Object.keys(result), ["kind", "stages", "revocation", "earlyRetireBlocked"])
  for (const patch of [{ oldWriteDenied: false }, { oldReadDenied: undefined }, { rotation },
    { buildId: randomUUID() }, { operationId: read.id }, { kind: "lookupRotation" },
    { rotation: { ...complete.rotation, replaced: [3] } }, { extra: true }]) {
    assert.equal(inspect({ ...complete, ...patch }), undefined)
  }
  for (const [i, patch] of [[1, { stage: "write" }], [2, { newCount: 1 }], [3, { changedContent: 1 }],
    [4, { changedVersion: 1 }], [5, { unchangedLookupGeneration: false }], [5, { changedLookup: 1 }],
    [5, { changedVersion: 1 }], [6, { unchangedUniqueConstraint: undefined }], [6, { extra: true }]]) {
    assert.equal(inspect({ ...complete, stages: stages.with(i, { ...stages[i], ...patch }) }), undefined)
  }
  controller.abort()
  assert.equal(inspect(complete), undefined)
})

test("口令批次分开核末次库存、计算用量和驱动窗口，不据汇总确认某次尝试", () => {
  const data = authPlan("loginWithPassword")
  const graph = new ApiGraph(data)
  const scope = { applicationId: data.assembly.application.id, operationId: data.operations[0].id,
    buildId: data.buildId, domain: "test", environment: "isolated" }
  const driver = { event: "driver", facts: { parameterized: 0 } }
  const sample = { event: "calculation", facts: { noTransactionLocksDuringCpu: true } }
  const cost = { event: "cost", facts: { verify: { calls: 3, unmeasured: 1, cpuUs: 20 },
    upgrade: { calls: 1, peak: 2 }, activeKiB: 1, peakKiB: 2 } }
  const final = { attempts: 5, admitted: 4, committed: 1, sessions: 1, failed: 2, failures: 1, pending: 2 }
  let rows = [driver, sample, { event: "driver", facts: { simpleBatches: 2 } }, driver, cost, final]
  const signal = new AbortController()
  const bind = ticket => {
    assert.equal(ticket.purpose, "passwordBatch")
    return { ticket, signal: signal.signal, current: () => true,
      observe: ticket => ({ ticket, trace: rows.map(v => JSON.stringify(v)).join("\n") }) }
  }
  const read = graph.bindPasswordBatch(scope, bind)
  const batch = read()
  assert.deepEqual(batch.final, { attempts: 5, committed: 1, sessions: 1, failed: 2, pending: 2 })
  assert.deepEqual(batch.windows, [
    { parameterized: 0, simpleBatches: null },
    { parameterized: null, simpleBatches: 2 },
    { parameterized: 0, simpleBatches: null },
  ])
  assert.equal(batch.noTransactionLocksAtSample, true)
  assert.equal(batch.usage.create, null)
  assert.equal(batch.usage.verify.unmeasured, 1)
  assert.equal(batch.usage.verify.elapsedUs, null)
  assert.equal(batch.usage.upgrade.cpuUs, null)
  assert.equal(batch.usage.upgrade.peak, 2)
  assert.equal("decision" in batch, false)
  rows = [{ attempts: 2, pending: 1 }]
  assert.deepEqual(read(), { final: { attempts: 2, pending: 1, failed: null, committed: null, sessions: null },
    windows: null, usage: null, noTransactionLocksAtSample: null })
  rows = [cost]
  assert.equal(read().final, null)
  assert.equal(graph.bindPasswordBatch({ ...scope, buildId: "other" }, bind), undefined)
  const sessionsOnly = { attempts: 3, sessions: 1, failed: 1, pending: 1 }
  rows = [sessionsOnly]
  assert.deepEqual(read().final, { ...sessionsOnly, committed: null })
  for (const invalid of [[{ ...sessionsOnly, attempts: 4 }], [{ ...final, attempts: 6 }], [final, cost], [cost, cost], [{ ...final, sessions: 0 }],
    [{ ...final, failed: 3 }], [{ ...final, admitted: 1 }], [{ attempts: 1, decision: "pending" }],
    [{ event: "driver", facts: { call: "other", parameterized: 1 } }],
    [{ event: "cost", facts: { verify: { calls: 1, unmeasured: 2 } } }],
    [{ event: "cost", facts: { upgrade: { calls: 1, extra: true } } }]]) {
    rows = invalid
    assert.equal(graph.bindPasswordBatch(scope, bind)(), undefined)
  }
  rows = [final]
  signal.abort()
  assert.equal(read(), undefined)
})

test("查找轮换按相邻快照核双写与覆盖，换读和停用必须分别取证", () => {
  const data = storePlan()
  const graph = new ApiGraph(data)
  const scope = { applicationId: data.assembly.application.id, operationId: data.operations[1].id,
    buildId: data.buildId, environment: "test", domain: "isolated", targetDigest: randomUUID() }
  const first = { oldCount: 6, newCount: 0, sameKeys: true, aligned: true, readNew: false, dualWrite: true,
    changedOld: 0, changedNew: 0, changedContent: 0, changedRevision: 0, changedRows: 0 }
  const write = { ...first, newCount: 1, changedNew: 1, changedOld: 1, changedContent: 1, changedRevision: 1,
    changedRows: 1, pairedWrites: true, committed: 1, rolledBack: 1, overlap: true, conflict: "unique" }
  const partial = { ...first, newCount: 1, partialDenied: true, conflict: "revision" }
  const fill = { ...first, newCount: 6, changedNew: 5, filled: 5 }
  const select = { ...first, newCount: 6, verifiedBoth: true, settled: true, readNew: true, readChecks: 3 }
  const back = { ...select, readNew: false, equivalentReads: 3 }
  const stop = { ...select, dualWrite: false }
  const proof = { revocationApproved: true, fallbackRejected: true, oldReadRejected: true }
  const base = { kind: "lookupRotation", operationId: scope.operationId, buildId: data.buildId, rows: 3,
    twoUniqueFirstOnly: true, sameEquality: true, unchangedContentGeneration: true }
  const controller = new AbortController()
  function observe(snapshots, changes = {}, ticketScope = { ...scope, purpose: base.kind }) {
    const trace = JSON.stringify({ ...base, snapshots, ...changes })
    return graph.bindStoreObservation(ticketScope, ticket => ({
      ticket, signal: controller.signal, current: () => true,
      observe: ticket => ({ ticket, trace }),
    }))?.()
  }
  const sequence = [first, write, partial, fill, select]
  const active = observe(sequence)
  assert.equal(active.revocation, "unknown")
  assert.equal(active.snapshots[0].readChecks, null)
  assert.equal(active.snapshots[1].overlap, true)
  assert.equal(active.snapshots[2].committed, null)
  assert.equal(active.snapshots[3].filled, 5)
  const result = observe([...sequence, back, select, stop], proof)
  assert.equal(result.revocation, "local")
  assert.equal(result.snapshots.at(-3).equivalentReads, 3)
  assert.deepEqual(Object.keys(result), ["kind", "snapshots", "revocation"])
  assert.ok(!JSON.stringify(result).includes(scope.operationId))
  for (const [i, patch] of [
    [0, { oldCount: 5 }], [1, { pairedWrites: undefined }], [1, { changedNew: 0 }], [1, { rolledBack: 0 }],
    [2, { conflict: "other" }], [3, { changedOld: 1 }], [3, { changedRevision: 1 }], [3, { filled: 4 }],
    [4, { settled: false }], [4, { verifiedBoth: undefined }], [4, { extra: true }],
  ]) assert.equal(observe(sequence.with(i, { ...sequence[i], ...patch })), undefined)
  for (const patch of [{ sameEquality: false }, { unchangedContentGeneration: false }, { buildId: "other" },
    { twoUniqueFirstOnly: undefined }, { kind: "contentRotation" }]) assert.equal(observe(sequence, patch), undefined)
  assert.equal(observe([first, write, { ...partial, readNew: true }]), undefined)
  assert.equal(observe([...sequence, { ...back, equivalentReads: 4 }]), undefined)
  assert.equal(observe([...sequence, back, stop], proof), undefined)
  assert.equal(observe([...sequence, stop, back], proof), undefined)
  for (const key of Object.keys(proof)) {
    assert.equal(observe([...sequence, stop], { ...proof, [key]: undefined }), undefined)
  }
  assert.equal(observe(sequence, {}, scope), undefined)
  assert.equal(observe(sequence, {}, { ...scope, purpose: "contentRotation" }), undefined)
  controller.abort()
  assert.equal(observe(sequence), undefined)
})

test("同一次登录下的会话事务、服务交付与设备生效分别确认", () => {
  const data = mixedPlan()
  const graph = new ApiGraph(data)
  const [page, password, issue, sms] = data.operations
  const base = { applicationId: data.assembly.application.id, environment: randomUUID(), domain: randomUUID(),
    buildId: data.buildId, operationId: password.id, purpose: "adopt" }
  let facts, confirmed = true, deviceConfirmed = false
  const bind = ticket => ({ ticket, signal: new AbortController().signal, current: () => true,
    observe: ticket => ({ ticket, ...facts }), confirmDecision: proof => confirmed ? proof : undefined,
    confirmDevice: t => deviceConfirmed ? t : undefined })
  const success = { original: "committed", transaction: "committed" }
  for (const change of [{ operationId: page.id }, { operationId: issue.id }, { purpose: "other" }, { buildId: "other" }]) {
    assert.equal(graph.bindLoginSession({ ...base, ...change }, () => assert.fail()), undefined)
  }
  for (const op of [password, sms]) {
    const observe = (purpose, input, host = bind) => {
      facts = input
      return graph.bindLoginSession({ ...base, operationId: op.id, purpose }, host)()
    }
    for (const purpose of ["adopt", "renew"]) {
      assert.deepEqual(observe(purpose, { ...success, refusal: "denied", delivery: "withheld" }),
        { ...success, refusal: "denied", delivery: "withheld", device: "unknown" })
      const applied = { ...success, delivery: "returned", device: "applied" }
      deviceConfirmed = false
      assert.equal(observe(purpose, applied).device, "unknown")
      deviceConfirmed = true
      assert.equal(observe(purpose, applied).device, "applied")
      assert.equal(observe(purpose, applied, t => ({ ...bind(t), confirmDevice: () => t })).device, "unknown")
      confirmed = false
      assert.deepEqual(observe(purpose, applied), { original: "unknown", transaction: "unknown",
        delivery: "unknown", device: "unknown", refusal: "unknown" })
      confirmed = true
      assert.equal(observe(purpose, { original: "committed", refusal: "denied" }).transaction, "unknown")
      assert.equal(observe(purpose, { ...success, transaction: "rolledBack", refusal: "denied" }).transaction, "rolledBack")
      for (const invalid of [{ ...success, original: "pending" }, { ...applied, delivery: "withheld" },
        { ...applied, transaction: "read" }, { ...success, extra: true }]) assert.equal(observe(purpose, invalid), undefined)
    }
    const read = { ...success, transaction: "read", delivery: "returned" }
    assert.equal(observe("validate", read).transaction, "read")
    assert.equal(observe("validate", success), undefined)
    assert.equal(observe("validate", { ...read, device: "applied" }), undefined)
    assert.equal(observe("logout", success).device, "unknown")
    assert.equal(observe("logout", { ...success, delivery: "returned" }), undefined)
  }
  facts = success
  const once = graph.bindLoginSession(base, bind)
  facts = { ...success, delivery: "withheld", refusal: "denied" }
  assert.equal(once().transaction, "committed")
  facts = { ...success, delivery: "returned" }
  assert.equal(once(), undefined)
  facts = success
  const old = graph.bindLoginSession(base, bind)
  assert.equal(old().transaction, "committed")
  facts = { ...success, transaction: "rolledBack" }
  assert.equal(old(), undefined)
  facts = success
  assert.equal(old(), undefined)
  let prior
  const replay = graph.bindLoginSession(base, t => ({ ...bind(t), observe: ticket => prior ??= { ticket, ...success } }))
  assert.equal(replay().transaction, "committed")
  assert.equal(replay(), undefined)
  const controller = new AbortController()
  const revoked = graph.bindLoginSession(base, t => ({ ...bind(t), signal: controller.signal,
    confirmDecision: proof => { controller.abort(); return proof } }))
  assert.equal(revoked(), undefined)
  for (const operationId of [password.id, sms.id]) {
    const controller = new AbortController()
    let devices = 0
    facts = { ...success, delivery: "returned", device: "applied" }
    const revoked = graph.bindLoginSession({ ...base, operationId }, t => ({ ...bind(t), signal: controller.signal,
      confirmDecision: proof => { controller.abort(); return proof },
      confirmDevice: ticket => { devices++; return ticket } }))
    assert.equal(revoked(), undefined)
    assert.equal(devices, 0)
    const denied = { refusal: "denied" }
    for (const [first, next] of [[denied, success], [success, denied]]) {
      const logout = graph.bindLoginSession({ ...base, operationId, purpose: "logout" }, bind)
      facts = first
      assert.ok(logout())
      facts = next
      assert.equal(logout(), undefined)
      assert.equal(logout(), undefined)
    }
    const partial = graph.bindLoginSession({ ...base, operationId }, bind)
    facts = { ...success, delivery: "returned" }
    assert.equal(partial().delivery, "returned")
    facts = { original: "committed", ...denied }
    confirmed = false
    assert.equal(partial(), undefined)
    confirmed = true
  }
})

test("审计观察只关联当次受控更新，受理、尝试、登记、导出和交付各自取证", () => {
  const plan = receiptPlan()
  const graph = new ApiGraph(plan)
  const [op] = plan.operations
  const [model] = plan.models
  const scope = { applicationId: plan.assembly.application.id, operationId: op.id, buildId: plan.buildId,
    traceId: randomUUID(), environment: randomUUID(), domain: randomUUID(), targetDigest: randomUUID() }
  const lock = { kind: "updateLock", columns: [op.action.key.field, op.action.version.field],
    inputIndexes: [0, 1], matchedIndexes: [0, 1], rowCount: 2, parameterCount: 2, bindingElementCount: 4 }
  const write = { kind: "update", columns: [op.action.set[0].field], inputIndexes: [1, 0], matchedIndexes: [1, 0], rowCount: 2 }
  const trace = { buildId: scope.buildId, operationId: scope.operationId, traceId: scope.traceId,
    verificationStatus: "checked", verificationId: randomUUID(), verificationAllowed: true, outcome: "committed",
    inputCount: 2, groupCount: 1, sqlCount: 2, driverCallCount: 2, protectionCheckCount: 1, statements: [lock, write] }
  let confirm
  let controller = new AbortController()
  const bind = ticket => {
    assert.equal(ticket.modelId, model.id)
    assert.equal(ticket.moduleId, model.moduleId)
    return { ticket, signal: controller.signal, current: () => true,
      observe: request => ({ ticket: request, trace: JSON.stringify(trace) }),
      confirm: sample => confirm?.(sample) }
  }
  const open = () => graph.bindAuditObservation(scope, bind)
  const read = open()
  const unknown = { outcome: "committed", mandatory: "unknown", acceptance: "unknown", attempt: "unknown",
    transaction: "unknown", registration: "unknown", export: "unknown", delivery: "unknown" }
  assert.deepEqual(read(), unknown)
  confirm = observation => ({ observation, mandatory: true, delivery: "withheld" })
  assert.deepEqual(read(), { ...unknown, mandatory: true, delivery: "withheld" })
  confirm = observation => ({ observation, acceptance: "accepted" })
  assert.deepEqual(read(), { ...unknown, acceptance: "accepted" })
  function evidence(observation) {
    const attempt = { observation }
    const transaction = { attempt, outcome: trace.outcome }
    const registration = trace.outcome === "committed" ? { transaction, state: "registered", inputIndexes: [0, 1] }
      : { transaction, state: "failed" }
    return { observation, mandatory: true, acceptance: "accepted", attempt, transaction, registration }
  }
  confirm = observation => {
    const proof = evidence(observation)
    return { ...proof, exported: { registration: proof.registration }, delivery: "withheld" }
  }
  assert.deepEqual(read(), { outcome: "committed", mandatory: true, acceptance: "accepted", attempt: "started",
    transaction: "committed", registration: "registered", export: "exported", delivery: "withheld" })
  confirm = undefined
  assert.deepEqual(read(), unknown)
  let old
  confirm = sample => old ??= evidence(sample)
  assert.equal(read().registration, "registered")
  assert.equal(read(), undefined)
  confirm = sample => ({ ...evidence(sample), exported: { registration: old.registration } })
  assert.equal(open()(), undefined)
  for (const change of [p => p.attempt.observation = {}, p => p.transaction.attempt = { ...p.attempt },
    p => p.registration.transaction = { ...p.transaction }, p => p.exported = { registration: { ...p.registration } },
    p => p.mandatory = false, p => p.acceptance = "rejected", p => p.registration.state = "failed",
    p => p.registration.extra = true, p => p.registration.inputIndexes = [1, 0],
    p => p.registration.inputIndexes = [0, 0], p => p.registration.inputIndexes = [0]]) {
    confirm = sample => { const proof = evidence(sample); change(proof); return proof }
    assert.equal(open()(), undefined)
  }
  confirm = evidence
  trace.outcome = "rolledBack"
  trace.protectionCheckCount = 0
  const failed = open()()
  assert.equal(failed.registration, "failed")
  assert.equal(failed.export, "unknown")
  confirm = sample => {
    const proof = evidence(sample)
    proof.registration.inputIndexes = [0, 1]
    return proof
  }
  assert.equal(open()(), undefined)
  confirm = evidence
  write.matchedIndexes = [1]
  write.rowCount = 1
  assert.equal(open()(), undefined)
  write.matchedIndexes = [1, 0]
  write.rowCount = 2
  confirm = undefined
  assert.equal(open()().registration, "unknown")
  trace.outcome = "unknown"
  assert.deepEqual(open()(), { ...unknown, outcome: "unknown" })
  confirm = sample => { controller.abort(); return { observation: sample, mandatory: true } }
  const interrupted = open()
  assert.equal(interrupted(), undefined)
  controller = new AbortController()
  assert.equal(interrupted(), undefined)
  confirm = undefined
  assert.equal(graph.bindAuditObservation({ ...scope, traceId: randomUUID() }, bind)(), undefined)
  for (const key of ["applicationId", "buildId", "operationId"]) {
    assert.equal(graph.bindAuditObservation({ ...scope, [key]: randomUUID() }, () => assert.fail()), undefined)
  }
  Object.assign(trace, { receiptLookup: true, receiptStatus: "committed", outcome: "read", inputCount: 0,
    sqlCount: 0, driverCallCount: 0, statements: [], groupCount: undefined })
  assert.equal(open()(), undefined)
  plan.revision += "changed"
  assert.equal(new ApiGraph(plan).bindAuditObservation(scope, () => assert.fail()), undefined)
  op.action.recovery = null
  delete op.action.recoverySpan
  plan.buildId = createHash("sha256").update(JSON.stringify({ ...plan, buildId: "" })).digest("hex")
  assert.equal(new ApiGraph(plan).bindAuditObservation({ ...scope, buildId: plan.buildId }, () => assert.fail()), undefined)
})

function keySetPlan(minItems, maxItems, resultMaxItems, input = "keys") {
  const data = plan()
  const [op] = data.operations
  for (const field of data.models[0].fields) delete field.sensitive
  for (const output of op.action.projection) {
    delete output.masked
    output.span.end = output.field.span.end
  }
  op.action.bound = { kind: "keySet", key: { field: "key", input, span: span(97, 99), inputSpan: span(97) },
    minItems, maxItems }
  op.action.resultMaxItems = resultMaxItems
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  return data
}

test("未加载候选也要核对主键集合的输入范围和结果容量", () => {
  for (const [min, max, capacity] of [[0, 1, 100], [1, 1, 1], [100, 100, 100]]) {
    const data = keySetPlan(min, max, capacity)
    const { revision, buildId, operations: [op] } = data
    const roots = [{ operationId: op.id }, { span: op.action.bound.key.span }, { span: op.action.resultSpan }]
    const [entry, where, result] = new ApiGraph(data).query({ revision, buildId, roots }).results
    assert.deepEqual([entry.bounded.bound.minItems, entry.bounded.bound.maxItems, entry.bounded.resultMaxItems],
      [min, max, capacity])
    assert.ok(where.sites.some(s => s.role === "bound"))
    assert.ok(result.sites.some(s => s.role === "result"))
  }
  assert.throws(() => new ApiGraph(keySetPlan(0, 1, 1, "a".repeat(64))), /主键输入名称无效/)
  for (const [min, max] of [[0, 0], [2, 1], [0, 101]]) {
    assert.throws(() => new ApiGraph(keySetPlan(min, max, 100)), /主键数组上限/)
  }
  for (const capacity of [null, 1, 101]) {
    assert.throws(() => new ApiGraph(keySetPlan(0, 2, capacity)), /主键集合结果容量/)
  }
})

test("主键集缓存按原位置核对获准、命中、共享和回源，普通读取仍按原请求核语句", () => {
  const data = keySetPlan(0, 100, 100)
  const [op] = data.operations
  const graph = new ApiGraph(data)
  const { buildId, revision } = data
  const operationId = op.id, traceId = randomUUID()
  const scope = { applicationId: data.assembly.application.id, environment: randomUUID(), domain: randomUUID(),
    targetDigest: randomUUID(), buildId, operationId, traceId }
  const cache = { distinct: 6, eligible: 5, hits: 2, negativeHits: 1, shared: 1, loaded: 2, filled: 2, loadedRows: 1 }
  const statement = { kind: "keySet", columns: op.action.projection.map(p => p.field.field),
    inputIndexes: [], matchedIndexes: [], conditionIndexes: [0], rowCount: 1, parameterCount: 4, bindingElementCount: 12 }
  const trace = { buildId, operationId, traceId, outcome: "read", verificationStatus: "checked",
    verificationId: randomUUID(), verificationAllowed: true, protectionCheckCount: 0, inputCount: 7, resultCount: 3,
    sqlCount: 1, driverCallCount: 1, statements: [statement], cache }
  const keys = ["excluded", "hit", "negativeHit", "shared", "loaded", "loaded"]
    .map((source, i) => ({ source, inputIndexes: i === 1 ? [1, 6] : [i] }))
  const proof = { allowedKeyCount: 8, keys, sharingChecked: true, versionChecked: true, delivery: "delivered" }
  const controller = new AbortController()
  const bind = (event, facts) => graph.bindCacheObservation(scope, ticket => ({
    ticket, signal: controller.signal, current: () => true,
    observe: request => ({ ticket: request, trace: JSON.stringify(event) }),
    confirm: observation => facts && { observation, ...facts },
  }))
  const read = bind(trace, proof)
  const result = read()
  assert.deepEqual(result.cache, cache)
  assert.equal(result.resultCount, 3)
  assert.equal(result.positions, "checked")
  assert.equal(result.delivery, "delivered")
  assert.ok(!("keys" in result) && !("traceId" in result))
  const partial = bind(trace)()
  for (const field of ["authorization", "version", "positions", "sharing", "delivery"]) assert.equal(partial[field], "unknown")
  for (const change of [{ loadedRows: undefined }, { loadedRows: 2 }, { hits: 3 }, { negativeHits: 3 },
    { filled: 3 }, { extra: true }]) assert.equal(bind({ ...trace, cache: { ...cache, ...change } }, proof)(), undefined)
  for (const change of [{ allowedKeyCount: 7 }, { observation: {} }, { keys: keys.slice(1) },
    { keys: [...keys.slice(0, -1), keys[4]] }, { keys: [{ ...keys[0], source: "hit" }, ...keys.slice(1)] }]) {
    assert.equal(bind(trace, { ...proof, ...change })(), undefined)
  }
  for (const change of [{ resultCount: 1 }, { resultCount: 4 }, { buildId: randomUUID() }, { outcome: "failed" },
    { statements: [{ ...statement, rowCount: 3 }] }]) assert.equal(bind({ ...trace, ...change })(), undefined)
  const warm = { ...trace, statements: [], sqlCount: 0, driverCallCount: 0,
    cache: { ...cache, hits: 5, negativeHits: 2, shared: 0, loaded: 0, loadedRows: 0, filled: 0 } }
  assert.equal(bind(warm)().sqlCount, 0)
  assert.equal(bind({ ...warm, cache: { ...warm.cache, loadedRows: undefined } })(), undefined)
  assert.equal(bind({ ...warm, cache: { ...warm.cache, loadedRows: 1 } })(), undefined)
  assert.equal(graph.bindCacheObservation({ ...scope, buildId: randomUUID() }, () => assert.fail()), undefined)
  const ordinary = event => graph.query({ revision, buildId, roots: [{ operationId, traceId }] }, [event]).results[0].execution
  assert.equal(ordinary(warm).reason, "trace-mismatch")
  const { cache: _, ...plain } = warm
  assert.equal(ordinary(plain).reason, "unexpected-read-count")
  controller.abort()
  assert.equal(read(), undefined)
})

test("固定回执只关联发送根，渠道交接、事件与历史查阅各核当次证据", () => {
  const data = mixedPlan()
  const graph = new ApiGraph(data)
  const [, , issue, login] = data.operations
  const scope = { applicationId: data.assembly.application.id, environment: randomUUID(), domain: randomUUID(),
    buildId: data.buildId, operationId: issue.id, purpose: "inspect" }
  let facts = {}, checked = true, allowed = true
  const bind = ticket => ({ ticket, signal: new AbortController().signal, current: () => allowed,
    observe: ticket => ({ ticket, ...facts }), confirmDecision: proof => checked ? proof : undefined })
  for (const change of [{ operationId: login.id }, { purpose: "issue" }, { buildId: randomUUID() }]) {
    assert.equal(graph.bindSmsDelivery({ ...scope, ...change }, () => assert.fail()), undefined)
  }
  const dispatch = graph.bindSmsDelivery({ ...scope, purpose: "dispatch" }, bind)
  const receipt = graph.bindSmsDelivery({ ...scope, purpose: "receipt" }, bind)
  const inspect = graph.bindSmsDelivery(scope, bind)
  facts = { handoff: "withheld" }
  assert.equal(dispatch().status, "unknown")
  assert.equal(inspect(), undefined)
  facts = { status: "unconfirmed" }
  assert.equal(inspect().handoff, "unknown")
  assert.equal(receipt(), undefined)
  const separate = graph.bindSmsDelivery(scope, bind)
  facts = { status: "accepted" }
  assert.equal(separate().status, "accepted")
  facts = { status: "unconfirmed" }
  assert.equal(separate(), undefined)
  facts = { event: "recorded", reported: "accepted", status: "failed" }
  assert.equal(inspect(), undefined)
  checked = false
  assert.ok(Object.values(receipt()).every(value => value === "unknown"))
  checked = true
  assert.deepEqual(receipt(), { ...facts, handoff: "unknown" })
  facts = { event: "conflict", status: "failed" }
  assert.equal(receipt(), undefined)
  facts = { reported: "delivered", status: "failed" }
  assert.equal(receipt(), undefined)
  facts = { event: "duplicate", reported: "delivered", status: "delivered" }
  assert.equal(receipt(), undefined)
  facts = { status: "delivered", body: true }
  assert.equal(inspect(), undefined)
  facts = { status: "delivered" }
  assert.equal(inspect().status, "delivered")
  allowed = false
  assert.equal(inspect(), undefined)
  allowed = true
  assert.equal(inspect(), undefined)
})

test("创建时同名父子输入按所属列反查，派生列与生成键保留独立用途", () => {
  const data = ordinary()
  const parent = data.models[0]
  const child = ordinary().models[0]
  Object.assign(child, { moduleId: parent.moduleId, name: "Child", table: "child" })
  for (const item of [child, ...child.fields]) item.span.file = "module/child.ts"
  parent.fields[2].maxLength = 64
  Object.assign(child.fields[2], { kind: "reference", references: parent.name, nullable: false })
  delete child.fields[2].maxLength
  data.models.push(child)
  const op = data.operations[0]
  const insert = (model, items, start) => ({
    model: model.name, items, key: "key", minItems: 1, maxItems: 2, span: span(start), execute: span(start + 15),
    values: [{ input: "value", field: "a", optional: false, span: span(start + 3, start + 9),
      inputSpan: span(start + 5, start + 9) }],
  })
  op.action = {
    kind: "create", recovery: "receipt", recoverySpan: span(82, 91), maxTotalItems: 6,
    parent: insert(parent, "parents", 100), child: insert(child, "children", 120),
    path: { field: "b", prefix: "", span: span(110, 114), keySpan: span(112, 114) },
    sites: { flatten: span(118), parentKey: span(121), childGuard: span(122) },
    foreignKey: { model: child.name, field: "b", via: null, span: span(130) },
    result: { name: "list", maxItems: 2, span: span(60), returnSpan: span(140), projection: [
      { name: "key", field: { model: parent.name, field: "key", via: null, span: span(62) }, span: span(61, 63) },
    ] },
  }
  op.execute = op.action.parent.execute
  data.buildId = createHash("sha256").update(JSON.stringify({ ...data, buildId: "" })).digest("hex")
  const graph = new ApiGraph(data)
  const query = root => graph.query({ revision: data.revision, buildId: data.buildId, roots: [root] }).results[0]
  const inserts = query({ operationId: op.id }).uses.filter(use => use.insert)
  assert.equal(inserts.length, 6)
  for (const use of inserts) {
    const column = query({ modelId: use.field.modelId, fieldId: use.field.id })
    assert.deepEqual(column.inputSites.map(site => site.use), [use])
  }
})
