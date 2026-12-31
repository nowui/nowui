// 在已安装客户端包的消费工程中核对。编辑只对当前 TypeScript 快照生效。
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { Compiler } from "@nowui/compiler"

const root = process.env.NOWUI_PROJECT_DIR
if (!root?.trim()) throw new Error("请设置 NOWUI_PROJECT_DIR，指向已安装客户端包的消费工程。")
const entry = "consumer.ts"
const options = { tsconfig: join(root, "tsconfig.json"), entry }
const installed = join(root, "node_modules/@project/api")
const map = JSON.parse(readFileSync(join(installed, "api-map.json")))
const { name, operationId } = map.operations[0]
const digest = file => createHash("sha256").update(readFileSync(join(installed, file))).digest("hex")

test("具名导入别名按安装声明定位，同名形参和依赖声明不计入调用", async () => {
  await using compiler = new Compiler(options)
  const text = [
    `import { request as send, ${name} as selected, type InputOf } from "@project/api"`,
    "declare const input: InputOf<typeof selected>",
    "function local(send: (op: unknown, value: unknown) => void) { send(selected, input) }",
    "/* 😀 */ await send(selected, input)",
  ].join("\n")
  const revision = "alias"
  const { facts, diagnostics } = await compiler.analyze({ revision, edits: [{ file: entry, text }] })
  assert.deepEqual(diagnostics, [])
  const span = part => {
    const start = text.lastIndexOf(part)
    return { file: entry, start, end: start + part.length }
  }
  assert.deepEqual(facts.consumer, {
    revision, status: "checked",
    installation: {
      consumerProjectId: map.consumerProjectId,
      declarationSha256: digest("index.d.ts"),
      mapSha256: digest("api-map.json"),
    },
    calls: [{
      operationId, name, span: span("send(selected, input)"), requestSpan: span("send"),
      operationSpan: span("selected"), inputSpan: span("input"),
    }],
  })
  assert.ok(facts.declarations.every(d => d.span.file === entry))
  const local = new Set(facts.declarations.map(d => d.id))
  assert.ok(facts.references.every(r => local.has(r.target)))
})

test("间接调用、抑制检查和未解析的操作不能证明查全，修复后重新定位", async () => {
  await using compiler = new Compiler(options)
  const source = [
    `import { request, ${name} as selected, type InputOf } from "@project/api"`,
    "declare const input: InputOf<typeof selected>",
  ].join("\n")
  async function inspect(revision, body) {
    const text = source + "\n" + body
    const { facts } = await compiler.analyze({ revision, edits: [{ file: entry, text }] })
    return facts.consumer
  }
  for (const [revision, body] of [
    ["indirect", "const other = selected; await request(other, input)"],
    ["suppressed", "// @ts-expect-error 输入不能为 null\nawait request(selected, null)"],
    ["unknown", "await request(unknownOperation, input)"],
  ]) {
    const facts = await inspect(revision, body)
    assert.equal(facts.status, "incomplete")
    assert.deepEqual(facts.calls, [])
  }
  const restored = await inspect("restored", "await request(selected, input)")
  assert.equal(restored.status, "checked")
  assert.deepEqual(restored.calls.map(c => c.operationId), [operationId])
})
