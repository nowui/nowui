import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempDisposable, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import { Compiler } from "@nowui/compiler"
import { SourceGraph } from "@nowui/graph"

const dist = join(import.meta.dirname, "../dist")

function run(...args) {
  const result = spawnSync(process.execPath, [join(dist, "cli.js"), ...args], { encoding: "utf8" })
  if (result.error) throw result.error
  assert.equal(result.stderr, "")
  return { status: result.status, output: JSON.parse(result.stdout) }
}

test("Lint 与同版编译的诊断一致，Graph 离线从 UTF-16 位置反查真实绑定", async () => {
  await using dir = await mkdtempDisposable(join(dist, "source-"))
  const tsconfig = join(dir.path, "tsconfig.json")
  const entry = "main.ts"
  const revision = "draft"
  await writeFile(tsconfig, JSON.stringify({ compilerOptions: { types: [], target: "ES2024" } }))
  await writeFile(join(dir.path, entry), [
    'const label = "🚀"',
    "export const pair = [label, label]",
    "const invalid: string = 1",
    "export const unknown = unresolved",
    'throw new Error("分析时不能执行入口")',
  ].join("\n"))

  await using compiler = new Compiler({ tsconfig, entry })
  const { facts, diagnostics } = await compiler.analyze({ revision })
  assert.equal(diagnostics[0].code, "TS2322")
  const lint = run("lint", "--tsconfig", tsconfig, "--entry", entry, "--revision", revision)
  assert.equal(lint.status, 1)
  assert.deepEqual(lint.output.diagnostics, diagnostics)

  const path = join(dir.path, "facts.json")
  await writeFile(path, JSON.stringify(facts))
  const span = { file: entry, start: 47, end: 52 }
  const query = JSON.stringify({ revision, roots: [{ span }] })
  const answer = run("graph", "--facts", path, "--query", query)
  assert.equal(answer.status, 0)
  const binding = answer.output.results[0].bindings[0]
  assert.equal(binding.kind, "reference")
  assert.deepEqual(binding.declaration.span, { file: entry, start: 6, end: 11 })
  assert.ok(diagnostics.some(d => d.code === "TS2304"))
  const pair = facts.declarations.find(item => item.name === "pair")
  const graph = new SourceGraph(facts)
  const roots = [{ id: pair.id, file: entry }, { id: binding.declaration.id, file: entry }]
  const [partial, known] = graph.query({ revision, roots }).results
  assert.equal(partial.scope.status, "incomplete")
  assert.equal(partial.verifiedZero, false)
  assert.equal(known.references.length, 2)
  const report = facts.coverage.find(item => item.file === entry)
  assert.equal(report.referenceCount, facts.references.length)
  const revised = { ...report, replaces: report.version, version: report.version + 1 }
  assert.equal(graph.update(revision, { ...facts, declarations: [], coverage: [revised] }), true)
  const [old] = graph.query({ revision, roots: [{ ...roots[1], offset: known.offset }] }).results
  assert.equal(old.reason, "stale-offset")
  assert.deepEqual(graph.query({ revision, roots }).results[1].references, known.references)
})

test("同一源码纠正文件漏报，只撤下相关零结果、反查和续页，重新打开后仍一致", async () => {
  await using dir = await mkdtempDisposable(join(dist, "correction-"))
  const tsconfig = join(dir.path, "tsconfig.json")
  const entry = "main.ts"
  const revision = "v10"
  await writeFile(tsconfig, JSON.stringify({ compilerOptions: { types: [], target: "ES2024" } }))
  await writeFile(join(dir.path, entry), 'import "./a.js"\nimport "./b.js"')
  const uses = Array(33).fill("shared").join(", ")
  const a = "const shared = 1, lost = 0\nexport const items = [" + uses + ", lost]"
  const b = "const shared = 2\nexport const items = [" + uses + "]"
  await writeFile(join(dir.path, "a.ts"), a)
  await writeFile(join(dir.path, "b.ts"), b)
  await using compiler = new Compiler({ tsconfig, entry })
  const { facts, diagnostics } = await compiler.analyze({ revision })
  assert.deepEqual(diagnostics, [])
  const lookup = (file, name) => facts.declarations.find(d => d.span.file === file && d.name === name).id
  const left = { file: "a.ts", id: lookup("a.ts", "shared") }
  const right = { file: "b.ts", id: lookup("b.ts", "shared") }
  const lost = { file: "a.ts", id: lookup("a.ts", "lost") }
  const start = a.lastIndexOf("lost")
  const span = { file: "a.ts", start, end: start + 4 }
  const oldUse = { file: "a.ts", start: a.indexOf("[shared") + 1, end: a.indexOf("[shared") + 7 }
  const refs = facts.references.filter(ref => ref.span.file === "a.ts")
  assert.equal(refs.length, 34)
  assert.deepEqual(refs.find(ref => ref.target === lost.id).span, span)
  const empty = new SourceGraph(facts).query({ revision, roots: [{ id: lost.id, file: entry }] }).results[0]
  assert.equal(empty.scope.producer, "@nowui/compiler")
  assert.equal(empty.scope.status, "checked")
  assert.equal(empty.verifiedZero, true)
  // 外部校对的固定样本。先故意移除最后一处引用，模拟生产方在首版漏报。
  const report = { producer: "fixture", revision, file: "a.ts", version: 1, status: "checked", referenceCount: 33 }
  const other = { ...report, file: "b.ts" }
  const graph = new SourceGraph({ ...facts, references: facts.references.filter(ref => ref.target !== lost.id),
    coverage: [report, other] })
  const query = (...roots) => graph.query({ revision, roots }).results
  const [first, zero, stable, reverse, absent] = query(left, lost, right, { span: oldUse }, { id: lost.id, file: entry })
  assert.equal(zero.verifiedZero, true)
  assert.equal(absent.scope.status, "unrecorded")
  assert.equal(absent.verifiedZero, false)
  const unaffected = { ...right, offset: stable.nextOffset }
  const [last] = query(unaffected)
  assert.equal(last.references.length, 1)
  assert.equal(query({ ...right, offset: first.nextOffset })[0].reason, "stale-offset")
  const resume = [{ ...lost, offset: zero.offset }, unaffected, { ...left, offset: first.nextOffset },
    { span: oldUse, offset: reverse.offset }]
  // CLI 以同一份离线输入续查，不能借用进程内索引或另一份输入的游标。
  const file = join(dir.path, "facts.json")
  const offline = (roots, path = file) => {
    const result = run("graph", "--facts", path, "--query", JSON.stringify({ revision, roots }))
    assert.equal(result.status, 0)
    return result.output.results
  }
  const initial = JSON.stringify({ ...facts, references: facts.references.filter(ref => ref.target !== lost.id),
    coverage: [report, other] })
  await writeFile(file, initial)
  const [aPage, bPage, lostPage, usePage] = offline([left, right, lost, { span: oldUse }])
  const next = { ...right, offset: bPage.nextOffset }
  const [tail] = offline([next])
  assert.deepEqual(tail.references, last.references)
  assert.equal(offline([unaffected])[0].reason, "stale-offset")
  const copy = join(dir.path, "copy.json")
  await writeFile(copy, initial)
  assert.equal(offline([next], copy)[0].reason, "stale-offset")
  const change = { ...report, version: 2, replaces: 1, status: "pending", referenceCount: 0 }
  const update = (evidence, references) => graph.update(revision, { revision, declarations: [],
    references, coverage: [evidence] })
  assert.equal(update({ ...change, producer: "other" }, []), false)
  assert.equal(update(change, []), true)
  assert.deepEqual(query(...resume).map(item => item.reason ?? item), ["stale-offset", last, "stale-offset", "stale-offset"])
  assert.equal(query(lost)[0].reason, "coverage-pending")
  assert.equal(query({ span: oldUse })[0].reason, "coverage-pending")
  const [unscoped] = query({ id: lost.id })
  assert.equal(unscoped.pending, true)
  assert.equal(unscoped.verifiedZero, false)
  const partial = { ...report, version: 3, replaces: 2, status: "incomplete" }
  assert.equal(update(partial, refs.filter(ref => ref.target !== lost.id)), true)
  assert.equal(query(lost)[0].verifiedZero, false)
  const corrected = { ...report, version: 4, replaces: 3, referenceCount: 34 }
  assert.equal(update(corrected, refs), true)
  assert.equal(update(change, []), false)
  const [fixed, binding] = query(lost, { span })
  assert.equal(fixed.verifiedZero, false)
  assert.deepEqual(fixed.references, [span])
  assert.equal(binding.bindings[0].declaration.id, lost.id)
  const roots = [...resume, lost, { span }]
  await writeFile(file, JSON.stringify({ ...facts, coverage: [corrected, other] }))
  const reopened = offline([{ ...lost, offset: lostPage.offset }, next, { ...left, offset: aPage.nextOffset },
    { span: oldUse, offset: usePage.offset }, lost, { span }])
  assert.deepEqual(reopened.slice(0, 4).map(item => item.reason ?? item),
    ["stale-offset", tail, "stale-offset", "stale-offset"])
  const contents = ({ offset, ...result }) => result
  assert.deepEqual(reopened.map(contents), query(...roots).map(contents))
})

test("正式编译器不可用时检查未完成，不能伪造源码错误", () => {
  const result = spawnSync(process.execPath, [join(dist, "cli.js"), "lint", "--api",
    "--tsconfig", "tsconfig.json", "--entry", "src/main.ts"], {
    encoding: "utf8", env: { ...process.env, PATH: "" },
  })
  assert.equal(result.status, 2)
  const output = JSON.parse(result.stdout)
  assert.equal(output.kind, "tool")
  assert.equal(output.complete, false)
  assert.deepEqual(output.diagnostics, [])
  assert.ok(output.error)
  assert.ok(!("buildId" in output))
})

test("Graph CLI 拒绝未支持的范围和嵌套字段，不回显自报内容", async () => {
  await using dir = await mkdtempDisposable(join(dist, "query-"))
  const facts = join(dir.path, "facts.json")
  const plan = join(dir.path, "plan.json")
  const revision = "r", buildId = "b", marker = "private-input-marker"
  const span = { file: "src/main.ts", start: 0, end: 1 }
  const project = { id: "00000000-0000-4000-8000-000000000001", name: "root", version: "1", manifest: "package.json" }
  const application = { id: "00000000-0000-4000-8000-000000000002", span }
  await writeFile(facts, JSON.stringify({ revision, declarations: [], references: [] }))
  await writeFile(plan, JSON.stringify({ revision, buildId, maxRequestBytes: 1, operations: [], models: [],
    assembly: { project, application, sdkVersion: "1", sdkAbi: "1", imports: [], modules: [], groups: [] } }))
  const source = { revision, roots: [{ span }] }
  const api = { revision, buildId, roots: [{ operationId: "op" }] }
  const candidate = { consumerProjectId: project.id, target: "web", candidateId: "id" }
  const args = (flag, path, query) => ["graph", flag, path, "--query", JSON.stringify(query)]
  assert.equal(run(...args("--facts", facts, source)).status, 0)
  assert.equal(run(...args("--plan", plan, { ...api, targetDigest: "digest", roots: [
    ...api.roots, { operationId: "op", traceId: "t", inputPath: [0] },
    { operationId: "op", sampleId: "s", verificationId: "v" },
    { modelId: "m", fieldId: "f", verificationId: "v" }, { span },
  ] })).status, 0)
  for (const [flag, path, query, reason] of [
    ["--facts", facts, { ...source, snapshot: marker }, /不支持 snapshot/],
    ["--plan", plan, { ...api, targets: [marker] }, /不支持 targets/],
    ["--plan", plan, { ...api, [marker]: true }, /不支持的字段/],
    ["--plan", plan, { ...api, candidate: { ...candidate, [marker]: true } }, /不支持的字段/],
    ["--facts", facts, { revision, roots: [{ span }, { span: { ...span, [marker]: true } }] }, /不支持的字段/],
    ["--facts", facts, { revision, roots: [{ span, file: marker }] }, /不支持的字段/],
    ["--plan", plan, { ...api, roots: [{ operationId: "op", [marker]: true }] }, /不支持的字段/],
  ]) {
    const result = spawnSync(process.execPath, [join(dist, "cli.js"), ...args(flag, path, query)], { encoding: "utf8" })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, "")
    assert.match(JSON.parse(result.stderr).error, reason)
    assert.ok(!result.stderr.includes(marker))
  }
})

test("参数和文件读取失败不回显原始参数或路径", () => {
  const marker = "private-input-marker"
  for (const args of [["lint", "--" + marker], ["graph", "--facts", marker, "--query", "{}"]]) {
    const result = spawnSync(process.execPath, [join(dist, "cli.js"), ...args], { encoding: "utf8" })
    assert.equal(result.status, 2)
    assert.ok(JSON.parse(result.stdout || result.stderr).error)
    assert.ok(!(result.stdout + result.stderr).includes(marker))
  }
})

test("结构化配置诊断仅转交定位字段，不携带异常原文和附加数据", { skip: process.platform === "win32" }, async () => {
  await using dir = await mkdtempDisposable(join(dist, "diagnostics-"))
  const marker = "private-input-marker"
  const item = { code: "NUI9002", severity: "error", message: marker, suggestion: "检查配置",
    span: { file: "main.ts", start: 0, end: 1, extra: marker }, extra: marker }
  const report = { kind: "configuration", diagnostics: [{ ...item, related: [item] }], truncated: false, omitted: 0 }
  await writeFile(join(dir.path, "nowui-compiler"), "#!/bin/sh\necho '" + JSON.stringify(report) + "' >&2\nexit 2\n", { mode: 0o700 })
  const result = spawnSync(process.execPath, [join(dist, "cli.js"), "lint", "--api",
    "--tsconfig", "tsconfig.json", "--entry", "main.ts"], { encoding: "utf8", env: { ...process.env, PATH: dir.path } })
  assert.equal(result.status, 2)
  assert.ok(!result.stdout.includes(marker))
  const output = JSON.parse(result.stdout)
  assert.equal(output.kind, report.kind)
  assert.equal(output.diagnostics[0].code, item.code)
  assert.deepEqual(output.diagnostics[0].related[0].span, { file: "main.ts", start: 0, end: 1 })
})

test("源码和未记录的查询范围拒绝绝对路径，保留跨包相对位置", () => {
  const revision = "revision"
  const span = { file: "../module/index.ts", start: 0, end: 1 }
  const declaration = { id: "symbol", name: "value", span }
  const facts = { revision, declarations: [declaration], references: [] }
  const graph = new SourceGraph(facts)
  const query = file => graph.query({ revision, roots: [{ id: declaration.id, file }] })
  assert.deepEqual(query(span.file).results[0].scope, { file: span.file, status: "unrecorded" })
  for (const file of ["/external/input.ts", "C:/external/input.ts", "file:///external/input.ts"]) {
    assert.throws(() => query(file), /工程相对路径/)
    assert.throws(() => new SourceGraph({ ...facts, declarations: [{ ...declaration, span: { ...span, file } }] }), /工程相对路径/)
  }
})
