import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { Compiler } from "@nowui/compiler"

const tsconfig = fileURLToPath(new URL("../fixtures/tsconfig.json", import.meta.url))
const main = readFileSync(new URL("../fixtures/main.ts", import.meta.url), "utf8")
const options = { tsconfig, entry: "main.ts" }

test("从入口解析路径映射和重导出，按实际绑定区分同名参数与两处外层读取", async () => {
  await using compiler = new Compiler(options)
  const { facts, diagnostics } = await compiler.analyze({ revision: "first" })
  assert.deepEqual(diagnostics, [])
  assert.deepEqual(facts.declarations.map(item => item.name), ["echo", "read", "sum", "input"])
  const input = facts.declarations.find(item => item.name === "input")
  const parameter = facts.declarations.find(item => item.name === "read")
  const uses = facts.references.filter(ref => ref.span.file === "main.ts")
  assert.deepEqual(uses.map(ref => ref.target), [input.id, parameter.id, input.id, input.id])
  assert.deepEqual(uses.map(({ span }) => span.start), [
    main.indexOf("read"), main.indexOf("read\n"), main.indexOf("read +"), main.lastIndexOf("read"),
  ])
  assert.ok(uses.every(({ span }) => main.slice(span.start, span.end) === "read"))
  assert.deepEqual(JSON.parse(JSON.stringify(facts)), facts)
})

test("同版编辑被拒绝且不污染基线，包括已经被替换的旧版本", async () => {
  await using compiler = new Compiler(options)
  const initial = await compiler.analyze({ revision: "first" })
  const edits = [{ file: "source.ts", text: null }]
  await assert.rejects(compiler.analyze({ revision: "first", edits }), /已发布/)
  const unchanged = await compiler.analyze({ revision: "next" })
  assert.deepEqual(unchanged.facts.references, initial.facts.references)
  await assert.rejects(compiler.analyze({ revision: "first", edits }), /已发布/)
})

test("项目不能通过 strict 子选项放宽参数、空值、可选属性和数组下标检查", async () => {
  await using compiler = new Compiler(options)
  const text = [
    '/*🌈*/ function id(input) { return input }',
    'const name: string = null',
    'const data: { id?: number } = { id: undefined }',
    'const first: number = [1][0]',
  ].join("\n")
  const { diagnostics } = await compiler.analyze({ revision: "strict", edits: [{ file: "main.ts", text }] })
  assert.deepEqual(diagnostics.map(item => item.code), ["TS7006", "TS2322", "TS2375", "TS2322"])
  assert.deepEqual(diagnostics.map(({ span }) => text.slice(span.start, span.end)), ["input", "name", "data", "first"])
})
