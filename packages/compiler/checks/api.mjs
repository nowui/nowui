// 只消费独立工程已经安装的公开 SDK。修改只发生在本次创建的副本。
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import test from "node:test"
import { Compiler } from "@nowui/compiler"

const sample = resolve(process.env.NOWUI_TEST ?? "../nowui-test")
const target = resolve(process.env.CARGO_TARGET_DIR ?? "target")
const compiler = join(target, "debug", "nowui-compiler")

function compile(project) {
  const result = spawnSync(compiler, [join(project, "tsconfig.json"), "src/main.ts"], {
    encoding: "utf8", timeout: 30_000,
  })
  if (result.error) throw result.error
  return result
}

function plan(project) {
  const { status, stdout, stderr } = compile(project)
  assert.equal(status, 0, stderr)
  return JSON.parse(stdout)
}

test("实际工程换目录后计划一致，配置与语义变更分别使旧构建失效", t => {
  const baseline = plan(sample)
  const copy = mkdtempSync(join(target, "api-check-"))
  t.after(() => rmSync(copy, { recursive: true }))
  for (const file of ["modules/inventory", "src/main.ts", "tsconfig.json", "package.json"]) {
    cpSync(join(sample, file), join(copy, file), { recursive: true, filter: file => !file.endsWith("node_modules") })
  }
  mkdirSync(join(copy, "node_modules/@sample"), { recursive: true })
  for (const name of ["@nowui", "@types"]) {
    symlinkSync(join(sample, "node_modules", name), join(copy, "node_modules", name), "junction")
  }
  symlinkSync(join(copy, "modules/inventory"), join(copy, "node_modules/@sample/inventory"), "junction")
  assert.deepEqual(plan(copy), baseline)
  const bytes = JSON.stringify({ ...baseline, buildId: "" })
  assert.equal(baseline.buildId, createHash("sha256").update(bytes).digest("hex"))

  const configFile = join(copy, "tsconfig.json")
  const config = readFileSync(configFile, "utf8")
  const changed = JSON.parse(config)
  changed.compilerOptions.target = "ES2023"
  writeFileSync(configFile, JSON.stringify(changed))
  assert.notEqual(plan(copy).revision, baseline.revision)
  writeFileSync(configFile, config)

  const model = join(copy, "modules/inventory/model/item.ts")
  const source = readFileSync(model, "utf8")
  writeFileSync(model, source.replace("min: 0", "min: 4294967296"))
  const updated = plan(copy)
  assert.notEqual(updated.buildId, baseline.buildId)
  const item = updated.models.find(model => model.name === "Item")
  assert.equal(item.fields.find(field => field.name === "quantity").min, 4294967296)
  const previous = join(copy, "previous.json")
  const current = join(copy, "current.json")
  writeFileSync(previous, JSON.stringify(baseline))
  writeFileSync(current, JSON.stringify(updated))
  const diff = spawnSync(compiler, ["diff", previous, current], { encoding: "utf8" })
  assert.equal(diff.status, 0, diff.stderr)
  const { changes } = JSON.parse(diff.stdout)
  const change = changes.find(change => change.entity === "field" && change.aspect === "min")
  assert.equal(change.before, 0)
  assert.equal(change.after, 4294967296)
  assert.ok(change.operationIds.includes(updated.operations.find(op => op.name === "itemWebUpdate").id))
  writeFileSync(current, JSON.stringify({ ...updated, buildId: baseline.buildId }))
  assert.equal(spawnSync(compiler, ["diff", previous, current]).status, 1)
  writeFileSync(model, source)

  const update = join(copy, "modules/inventory/api/web/item/update.ts")
  const command = readFileSync(update, "utf8")
  writeFileSync(update, command.replace("row.version === item.version", "row.version === row.version"))
  const captured = compile(copy)
  assert.equal(captured.status, 1)
  assert.equal(captured.stdout, "")
  assert.match(captured.stderr, /update\.ts:\d+:\d+ .*回调参数/)

  writeFileSync(update, command.replace("row.version === item.version", "row.itemId === item.itemId"))
  const repeated = compile(copy)
  assert.equal(repeated.status, 1)
  assert.equal(repeated.stdout, "")
  assert.match(repeated.stderr, /update\.ts:\d+:\d+ .*行键与旧版本/)
})

test("两个应用导入同一集合，未选用的应用只保留声明", () => {
  const enabled = plan(sample)
  const disabled = plan(join(sample, "apps/disabled"))
  assert.notEqual(enabled.assembly.application.id, disabled.assembly.application.id)
  assert.equal(enabled.assembly.groups[0].moduleId, disabled.assembly.groups[0].moduleId)
  assert.equal(enabled.assembly.groups[0].selectedAt.file, "src/main.ts")
  assert.equal(disabled.assembly.groups[0].selectedAt, null)
  assert.ok(enabled.operations.length >= 2)
  assert.deepEqual(disabled.operations, [])
  assert.deepEqual(disabled.models, [])
})

test("编写时对内存草稿执行与正式编译一致的语义检查，修复后撤下诊断", async () => {
  await using session = new Compiler({ tsconfig: join(sample, "tsconfig.json"), entry: "src/main.ts" })
  const file = "modules/inventory/api/web/item/update.ts"
  const original = readFileSync(join(sample, file), "utf8")
  const guard = "row.version === item.version"
  for (const [revision, replacement, code, fragment] of [
    ["capture", "row.version === row.version", "NUI1001", "row"],
    ["duplicate", "row.itemId === item.itemId", "NUI2001", "row.itemId === item.itemId"],
  ]) {
    const text = original.replace(guard, replacement)
    const { diagnostics } = await session.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1)
    const [error] = diagnostics
    assert.equal(error.code, code)
    assert.equal(error.span.file, file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment)
  }
  const repaired = await session.analyze({ revision: "repaired", edits: [{ file, text: original }] })
  assert.deepEqual(repaired.diagnostics, [])
})
