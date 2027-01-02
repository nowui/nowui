import assert from "node:assert/strict"
import { mkdir, mkdtempDisposable, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Compiler } from "@nowui/compiler"

test("独立消费入口按实际绑定诊断逐行请求，保留单次批量发送和仅注册的回调", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "nowui-consumer-"))
  const root = temp.path
  const api = join(root, "node_modules/@project/api")
  const id = "00000000-0000-4000-8000-000000000001"
  const operationId = "00000000-0000-4000-8000-000000000002"
  const entry = "main.ts"
  const tsconfig = join(root, "tsconfig.json")
  await mkdir(api, { recursive: true })
  await writeFile(tsconfig, JSON.stringify({ files: [entry], compilerOptions: { module: "NodeNext", types: [] } }))
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module", nowui: { id }, dependencies: { "@project/api": "*" } }))
  await writeFile(join(api, "package.json"), JSON.stringify({ name: "@project/api", version: "1.0.0", types: "index.d.ts" }))
  await writeFile(join(api, "api-map.json"), JSON.stringify({ consumerProjectId: id, operations: [{ name: "save", operationId }] }))
  await writeFile(join(api, "index.d.ts"), `
    type Operation<T> = { readonly name: T }
    export declare const save: Operation<"save">
    export declare function request(op: typeof save, input: number[]): void
  `)
  const source = `
    import { request as send, save } from "@project/api"
    function write(n: number) { send(save, [n]) }
    function each(rows: number[], f: typeof write) { rows.map(f) }
    function unused(rows: number[]) { each(rows, write) }
    export type { unused }
  `
  await using compiler = new Compiler({ tsconfig, entry })
  const check = async (revision, body) => {
    const text = source + "export function run(rows: number[]) { " + body + " }"
    const { facts, diagnostics } = await compiler.analyze({ revision, edits: [{ file: entry, text }] })
    assert.equal(facts.client, undefined)
    assert.equal(facts.consumer.calls[0].operationId, operationId)
    const cut = d => text.slice(d.span.start, d.span.end)
    if (!diagnostics.length) {
      assert.equal(facts.consumer.status, "checked")
      return []
    }
    assert.equal(facts.consumer.status, "incomplete")
    assert.equal(diagnostics.length, 1)
    const [error] = diagnostics
    assert.equal(error.code, "NUI1001")
    assert.equal(error.span.file, entry)
    assert(facts.consumer.calls.some(call => call.span.start === error.span.start && call.span.end === error.span.end))
    return [cut(error), ...error.related.map(cut)]
  }
  assert.deepEqual(await check("direct", "rows.map(row => send(save, [row]))"),
    ["send(save, [row])", "rows.map", "rows.map(row => send(save, [row]))"])
  assert.deepEqual(await check("forward", "each(rows, write)"),
    ["send(save, [n])", "rows.map", "each(rows, write)", "rows.map(f)"])
  assert.deepEqual(await check("batch", "send(save, rows.map(n => n + 1))"), [])
  assert.deepEqual(await check("register", "return rows.map(n => () => write(n))"), [])
  assert.deepEqual(await check("after", "for (const n of rows) void n; send(save, rows)"), [])

  const helper = source + "declare const rows: number[]; for (const n of rows) write(n)"
  const { diagnostics: [error] } = await compiler.analyze({
    revision: "module", edits: [{ file: entry, text: 'import "./calls.js"' }, { file: "calls.ts", text: helper }],
  })
  assert.equal(error.code, "NUI1001")
  assert.equal(error.span.file, "calls.ts")
  assert.equal(helper.slice(error.span.start, error.span.end), "send(save, [n])")
  assert.deepEqual(error.related.map(d => helper.slice(d.span.start, d.span.end)), ["for (const n of rows) write(n)", "write(n)"])
  const type = await compiler.analyze({
    revision: "type", edits: [{ file: entry, text: 'import type { unused } from "./calls.js"' }],
  })
  assert.deepEqual(type.diagnostics, [])
  assert.equal(type.facts.consumer.calls.length, 1)
})
