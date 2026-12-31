// 用已安装 SDK 的独立工程核对真实编译输出。只在临时副本改变身份。
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { mkdtempDisposable } from "node:fs/promises"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { ApiGraph } from "@nowui/graph"

const sample = resolve(process.env.NOWUI_TEST ?? "../nowui-test")
const target = resolve(process.env.CARGO_TARGET_DIR ?? "target")
const entry = "src/main.ts"
const read = file => readFileSync(file, "utf8")

function compile(root) {
  const json = execFileSync(join(target, "debug/nowui-compiler"), [join(root, "tsconfig.json"), entry])
  return JSON.parse(json)
}

function query(plan, ...roots) {
  return new ApiGraph(plan).query({ revision: plan.revision, buildId: plan.buildId, roots })
}

test("从操作查到应用、集合和跨包导入，停用只留下声明", () => {
  const enabled = compile(sample)
  const disabled = compile(join(sample, "apps/disabled"))
  const group = enabled.assembly.groups.find(group => group.selectedAt)
  const { moduleId, selectedAt } = group
  const roots = group.members.map(({ id }) => ({ operationId: id }))
  const { assembly, results } = query(enabled, { moduleId }, { span: selectedAt }, ...roots)
  const [module, selection, ...operations] = results
  assert.equal(assembly.application.id, enabled.assembly.application.id)
  assert.ok(module.sites.some(site => site.role === "import" && site.consumerId === assembly.project.id))
  assert.equal(selection.sites.filter(site => site.role === "member").length, roots.length)
  assert.equal(read(join(sample, entry)).slice(selectedAt.start, selectedAt.end), group.name)
  for (const op of operations) {
    assert.equal(op.kind, "operation")
    assert.equal(op.membership.group.module.id, moduleId)
    assert.deepEqual(op.origin.span, op.membership.declaration)
    assert.equal(op.execution.reason, "no-trace-requested")
  }
  for (const op of query(disabled, ...roots).results) {
    assert.equal(op.membership.group.module.id, moduleId)
    assert.equal(op.membership.group.selectedAt, null)
    assert.equal(op.execution.reason, "not-selected")
    assert.ok(!("uses" in op))
  }
})

test("从分组结果和预览取值位置反查共享条件、分组键、汇总与稳定排序", () => {
  const plan = compile(sample)
  const operation = plan.operations.find(op => op.action.kind === "groupedQuery")
  const { sites, conditions, preview, aggregate } = operation.action
  const [op, result, lookup] = query(plan, { operationId: operation.id }, { span: sites.result },
    { span: sites.lookupPreview }).results
  assert.equal(op.grouped.preview.limit, preview.limit)
  assert.equal(op.grouped.aggregate.sumName, aggregate.sumName)
  assert.deepEqual(op.uses.filter(use => use.role === "filter").map(use => use.value), conditions.map(c => c.value))
  for (const position of [result, lookup]) {
    const uses = position.sites.filter(site => site.role === "use").map(site => site.use)
    assert.deepEqual(uses.filter(use => use.role === "filter").map(use => use.span), conditions.map(c => c.span))
    assert.deepEqual(uses.filter(use => use.role === "order" && use.stages.includes("groupPreview"))
      .map(use => use.reference), preview.orderBy.map(order => order.field.span))
  }
  assert.deepEqual(op.uses.filter(use => use.role === "aggregate").map(use => use.reference),
    [aggregate.key.span, aggregate.sum.span])
  assert.equal(op.execution.reason, "no-trace-requested")
})

test("同名模块改换身份后撤下旧绑定，重复选用的草稿精确指向第二处引用", async () => {
  const baseline = compile(sample)
  await using copy = await mkdtempDisposable(join(target, "graph-"))
  for (const path of ["modules/inventory", entry, "package.json", "tsconfig.json"]) {
    cpSync(join(sample, path), join(copy.path, path), { recursive: true, filter: file => !file.endsWith("node_modules") })
  }
  const modules = join(copy.path, "node_modules")
  mkdirSync(join(modules, "@sample"), { recursive: true })
  for (const name of ["@nowui", "@types"]) {
    symlinkSync(join(sample, "node_modules", name), join(modules, name), "junction")
  }
  const folder = join(copy.path, "modules/inventory")
  symlinkSync(folder, join(modules, "@sample/inventory"), "junction")
  const manifest = join(folder, "package.json")
  const data = JSON.parse(read(manifest))
  const old = data.nowui.id
  data.nowui.id = randomUUID()
  writeFileSync(manifest, JSON.stringify(data))
  const current = compile(copy.path)
  assert.notEqual(current.buildId, baseline.buildId)
  const root = { operationId: baseline.operations[0].id }
  const [missing, found] = query(current, { moduleId: old }, root).results
  assert.equal(missing.reason, "module-not-found")
  assert.equal(found.membership.group.module.id, data.nowui.id)
  assert.equal(new ApiGraph(current).query({ ...baseline, roots: [root] }).results[0].kind, "gap")

  const original = read(join(copy.path, entry))
  const { selectedAt: span, name } = current.assembly.groups.find(group => group.selectedAt)
  const text = original.slice(0, span.end) + ", " + name + original.slice(span.end)
  const edits = join(copy.path, "edits.json")
  writeFileSync(edits, JSON.stringify([{ file: entry, text }]))
  const lint = spawnSync(process.execPath, [resolve("packages/graph/dist/cli.js"), "lint",
    "--tsconfig", join(copy.path, "tsconfig.json"), "--entry", entry, "--revision", "draft", "--edits", edits])
  assert.equal(lint.status, 1, lint.stderr.toString())
  const [error] = JSON.parse(lint.stdout).diagnostics
  assert.equal(error.code, "NUI1001")
  assert.deepEqual(error.span, { file: entry, start: span.end + 2, end: span.end + 2 + name.length })
  assert.equal(read(join(copy.path, entry)), original)
})
