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
  const beforeMapping = async (revision, text) => {
    const { facts, diagnostics } = await compiler.analyze({ revision, edits: [{ file: entry, text }] })
    assert.equal(facts.consumer.status, "incomplete")
    assert.equal(facts.consumer.installation, null)
    assert.deepEqual(facts.consumer.calls, [])
    return diagnostics
  }
  const missing = await beforeMapping("missing", source)
  assert.equal(missing.length, 1)
  assert.match(missing[0].suggestion, /api-map\.json/)
  assert.equal(missing[0].span.start, source.indexOf("send(save"))
  assert.equal(missing[0].span.end, missing[0].span.start + "send".length)
  assert.deepEqual(await beforeMapping("only-type", 'import type { request } from "@project/api"; type T = typeof request'), [])
  assert.deepEqual(await beforeMapping("shadow", `
    import { request } from "@project/api"
    function local(request: (a: number, b: number) => void) { request(1, 2) }
  `), [])
  await writeFile(join(api, "api-map.json"), JSON.stringify({ consumerProjectId: id, operations: [{ name: "save", operationId }] }))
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
  assert.deepEqual(await check("from", "Array.from(rows, write)"),
    ["send(save, [n])", "Array.from", "Array.from(rows, write)"])
  assert.deepEqual(await check("from-forward", `
    function copy(f: typeof write) { Array["from"](rows, f) }
    copy(write)
  `), ["send(save, [n])", 'Array["from"]', "copy(write)", 'Array["from"](rows, f)'])
  assert.deepEqual(await check("from-deferred", `
    Array.from([write, write])
    Array.from(rows, n => () => write(n), write)
    function local(Array: Pick<ArrayConstructor, "from">) { Array.from(rows, write) }
    local({ from: () => [] })
  `), [])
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

async function installation(root) {
  const api = join(root, "node_modules/@project/api")
  const entry = "main.ts"
  const tsconfig = join(root, "tsconfig.json")
  const id = "00000000-0000-4000-8000-000000000001"
  await mkdir(api, { recursive: true })
  await writeFile(tsconfig, JSON.stringify({ files: [entry], compilerOptions: { module: "NodeNext", types: [] } }))
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module", nowui: { id }, dependencies: { "@project/api": "*" } }))
  await writeFile(join(api, "package.json"), JSON.stringify({ name: "@project/api", version: "1.0.0", type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.js" } } }))
  const context = { consumerProjectId: id, providerApplicationId: "00000000-0000-4000-8000-000000000002",
    target: "web", candidateId: "a".repeat(64), buildId: "b".repeat(64) }
  await writeFile(join(api, "README.md"), "test")
  const scripts = ["body", "client", "wire", "authorization", "json"]
  for (const name of scripts) await writeFile(join(api, name + ".js"), "export {}")
  const index = join(api, "index.js")
  const imports = scripts.map(name => `import "./${name}.js"`).join("\n")
  return { api, entry, tsconfig, context, index, imports }
}

test("独立入口仅按同次完整实装定位批量更新的原项、守卫和赋值", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "nowui-inputs-"))
  const { api, entry, tsconfig, context, index, imports } = await installation(temp.path)
  const { candidateId } = context
  const fields = ["id", "version", "x"]
  const operation = { name: "save", kind: "command" }
  await writeFile(join(api, "api-map.json"), JSON.stringify({ ...context, operations: [{
    ...operation, operationId: "00000000-0000-4000-8000-000000000003", input: fields.map(n => "rows." + n), output: [],
  }] }))
  const input = { kind: "batchUpdate", name: "rows", minItems: 1, maxItems: 2, fields: fields.map(name => ({ name })) }
  await writeFile(join(api, "api-contract.json"), JSON.stringify({ formatVersion: 1, candidateId, operations: [{ ...operation, input }] }))
  await writeFile(join(api, "index.d.ts"), `
    type Operation<T> = { readonly name: T }
    export declare const save: Operation<"save">
    export declare function request(op: typeof save, input: { rows: { id: string, version: bigint, x: number }[] }): void
  `)
  await writeFile(index, imports)
  const text = `import { request as send, save } from "@project/api"
    const row = { id: "a", version: 1n, x: 0 }
    send(save, { rows: [row, { id: "b", version: 2n, x: 0 }] })`
  await using compiler = new Compiler({ tsconfig, entry })
  const analyze = async revision => {
    const { facts, diagnostics } = await compiler.analyze({ revision, edits: [{ file: entry, text }] })
    assert.deepEqual(diagnostics, [])
    assert.equal(facts.client, undefined)
    return facts.consumer.calls[0]
  }
  const call = await analyze("whole")
  const cut = s => text.slice(s.start, s.end)
  assert.deepEqual(call.assignments.map(a => [a.inputIndex, a.fieldPath, cut(a.nameSpan), cut(a.valueSpan)]), [
    [0, "rows.id", "id", '"a"'], [0, "rows.version", "version", "1n"], [0, "rows.x", "x", "0"],
    [1, "rows.id", "id", '"b"'], [1, "rows.version", "version", "2n"], [1, "rows.x", "x", "0"],
  ])
  await writeFile(index, 'import "./missing.js"')
  const after = await analyze("broken")
  assert.deepEqual(after.span, call.span)
  assert.equal(after.assignments, undefined)
})

test("分页按实装查询检查最终页长，换入旧入口时撤下上限并保留调用", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "nowui-page-"))
  const { api, entry, tsconfig, context, index, imports } = await installation(temp.path)
  const operationId = "00000000-0000-4000-8000-000000000003"
  const operation = { name: "read", operationId, input: ["pageIndex", "pageSize"], output: ["list.id", "total"] }
  const input = { kind: "page", fields: operation.input.map(name => ({
    name, kind: "integer", optional: true, nullable: false, min: 1, max: 4, default: 1
  })) }
  const output = { kind: "page", maxItems: 4 }
  await writeFile(join(api, "api-map.json"), JSON.stringify({ ...context, operations: [operation] }))
  await writeFile(join(api, "api-contract.json"), JSON.stringify({ formatVersion: 1, candidateId: context.candidateId,
    operations: [{ name: operation.name, kind: "query", input, output }] }))
  await writeFile(join(api, "index.d.ts"), `
    type Operation<T> = { readonly name: T }
    export declare const read: Operation<"read">
    export declare function request(op: typeof read, input: { pageSize?: number }): void
  `)
  const query = { operationId, input: { kind: "page", minPageSize: 1, defaultPageSize: 1, maxPageSize: 4 }, output }
  await writeFile(join(api, "client.js"), "export function queries() {}\nexport function createClient() {}")
  const script = `${imports}
    import { queries as pages, createClient as make } from "./client.js"
    import { bind } from "@nowui/api-host"
    const context = Object.freeze(${JSON.stringify(context)})
    const lookup = pages(context, bind(context))
    const instance = make()
    export const request = instance.request
    const handle = instance.operation(lookup(${JSON.stringify(query)}))
    export { handle as read }`
  await writeFile(index, script)
  await using compiler = new Compiler({ tsconfig, entry })
  const analyze = async (revision, arg) => {
    const text = `import { request, read as load } from "@project/api"
      declare const other: { pageSize?: number }
      const pageSize = 5
      const params = { pageSize }
      request(load, ${arg})`
    const { facts, diagnostics } = await compiler.analyze({ revision, edits: [{ file: entry, text }] })
    assert.equal(facts.consumer.calls.length, 1)
    const cut = d => text.slice(d.span.start, d.span.end)
    return { status: facts.consumer.status, at: diagnostics.flatMap(d => [cut(d), ...(d.related?.map(cut) ?? [])]) }
  }
  assert.deepEqual(await analyze("bad", "params"), { status: "checked", at: ["5", "load"] })
  assert.deepEqual((await analyze("covered", "{ ...params, pageSize: 4 }")).at, [])
  assert.deepEqual((await analyze("dynamic", "{ ...params, ...other }")).at, [])
  for (const [revision, changed] of [
    ["build", script.replace(context.buildId, "c".repeat(64))],
    ["operation", script.replace(operationId, context.providerApplicationId)],
    ["limit", script.replace('"maxPageSize":4', '"maxPageSize":9')],
    ["missing", script.replace("queries as pages, ", "")],
    ["factory", script.replace("queries as pages", "createClient as pages")],
    ["client", script.replace("createClient as make", "queries as make")],
    ["receiver", script.replace("const handle = instance.", "const other = make()\nconst handle = other.")],
  ]) {
    await writeFile(index, changed)
    assert.deepEqual(await analyze(revision, "params"), { status: "incomplete", at: ["load"] })
  }
})
