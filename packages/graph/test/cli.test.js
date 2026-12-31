import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempDisposable, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { test } from "node:test"
import { Compiler } from "@nowui/compiler"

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
