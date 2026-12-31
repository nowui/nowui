// 只消费独立工程已经安装的公开 SDK。修改只发生在本次创建的副本。
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import test from "node:test"

const sample = resolve(process.env.NOWUI_TEST ?? "../nowui-test")
const target = resolve(process.env.CARGO_TARGET_DIR ?? "target")
const compiler = join(target, "debug", "nowui-compiler")

function compile(project) {
  const result = spawnSync(compiler, [join(project, "api/tsconfig.json"), "index.ts"], {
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
  for (const file of ["api", "tsconfig.json", "package.json"]) {
    cpSync(join(sample, file), join(copy, file), { recursive: true })
  }
  symlinkSync(join(sample, "node_modules"), join(copy, "node_modules"), "junction")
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

  const model = join(copy, "api/model/item.ts")
  const source = readFileSync(model, "utf8")
  writeFileSync(model, source.replace("min: 0", "min: 4294967296"))
  const updated = plan(copy)
  assert.notEqual(updated.buildId, baseline.buildId)
  const item = updated.models.find(model => model.name === "Item")
  assert.equal(item.fields.find(field => field.name === "quantity").min, 4294967296)
  writeFileSync(model, source)

  const update = join(copy, "api/web/item/update.ts")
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
