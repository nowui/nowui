#!/usr/bin/env node
import { lstat, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { CalendarKind } from "./calendar.js"
import { calendarNames, candidate, isCalendarKind } from "./candidate.js"
import type { Field, Input, Output } from "./client.js"
import { description } from "./description.js"
import { maxBytes } from "./json.js"
import type { Batch, CommandInput, Result } from "./submit.js"

type Candidate = ReturnType<typeof candidate>
const types = {
  uuid: "string", text: "string", integer: "number", boolean: "boolean", version: "bigint", int64: "bigint",
  currency: "string", decimal: 'import("@nowui/core").Decimal'
}

function inputField(field: Field & { optional: boolean }) {
  return `readonly ${field.name}${field.optional ? "?" : ""}: ${fieldType(field)}${field.nullable ? " | null" : ""}`
}

function batchType(input: Batch) {
  const fields = input.fields.map(inputField)
  const item = input.fields.some(field => field.optional)
    ? `{ ${fields.slice(0, 2).join("; ")} } & Changes<{ ${fields.slice(2).join("; ")} }>`
    : `{ ${fields.join("; ")} }`
  return `readonly ${input.name}: readonly (${item})[]`
}

function inputType(input: Input | CommandInput) {
  if (input.kind === "none") return "Readonly<Record<string, never>>"
  if (input.kind === "cursorPage") return "{ readonly cursor?: string; readonly pageSize?: number }"
  if (input.kind === "variantUpdate") {
    const choices = input.branches.map(branch =>
      `{ readonly ${input.tag}: ${JSON.stringify(branch.name)}; ${batchType(branch.input)} }`)
    return `{ readonly ${input.name}: ${choices.join(" | ")} }`
  }
  if (input.kind === "batchUpdate" || input.kind === "batchDelete") return `{ ${batchType(input)} }`
  if (input.kind === "page") {
    const filters = input.fields.map(inputField)
    return "{ " + ["readonly pageIndex?: number", "readonly pageSize?: number", ...filters].join("; ") + " }"
  }
  const type = input.kind === "uuid" ? "string" : "readonly string[]"
  return `{ readonly ${input.name}: ${type} }`
}

function fieldType(field: Field) {
  if (field.kind === "enum") return field.values.map(value => JSON.stringify(value)).join(" | ")
  if (isCalendarKind(field.kind)) return 'import("@nowui/core").' + calendarNames[field.kind]
  return types[field.kind]
}

function columnTypes(fields: Field[]) {
  return fields.map(field =>
    `readonly ${field.name}: ${fieldType(field)}${field.nullable ? " | null" : ""}`)
}

function outputType(output: Output | Result) {
  if (output.kind === "void") return "void"
  const columns = columnTypes(output.fields)
  if (output.kind === "cursorPage") {
    const { count, sum, preview, hasMore } = output
    const item = `{ ${columnTypes(preview.fields).join("; ")} }`
    columns.push(`readonly ${count.name}: bigint`, `readonly ${sum.name}: bigint`,
      `readonly ${preview.name}: readonly ${item}[]`, `readonly ${hasMore.name}: boolean`)
    return `{ readonly list: readonly { ${columns.join("; ")} }[]; readonly next: string | null }`
  }
  const row = `{ ${columns.join("; ")} }`
  if (output.kind === "object" || output.kind === "nullableObject") {
    const nullable = output.kind === "nullableObject" ? " | null" : ""
    return `{ readonly ${output.name}: ${row}${nullable} }`
  }
  const total = output.kind === "page" ? "; readonly total: bigint" : ""
  return `{ readonly ${output.name}: readonly ${row}[]${total} }`
}

function inputs(input: Input | CommandInput) {
  if (input.kind === "none") return []
  if (input.kind === "cursorPage") return ["cursor", "pageSize"]
  if (input.kind === "variantUpdate") return [input.name + "." + input.tag]
  if (input.kind === "batchUpdate" || input.kind === "batchDelete") {
    return input.fields.map(field => input.name + "." + field.name)
  }
  if (input.kind === "page") return ["pageIndex", "pageSize", ...input.fields.map(field => field.name)]
  return [input.name]
}

function errorType({ kind, errors }: Candidate["operations"][number]) {
  const codes = errors.map(code => JSON.stringify(code)).join(" | ")
  if (kind === "query") return `{ readonly code: ${codes} }`
  return `{ readonly code: ${codes}; readonly outcome?: never } | { readonly code: "EXECUTION_FAILED"; readonly outcome: "committed" }`
}

function declarations({ operations }: Candidate) {
  const contracts = operations.map(op => `  ${op.name}: {
    input: ${inputType(op.input)}
    output: ${outputType(op.output)}
    error: ${errorType(op)}
  }`)
  const members = operations.map(({ name }, index) =>
    `declare const op${index}: Operation<"${name}">\nexport { op${index} as ${name} }`)
  const hasCommand = operations.some(op => op.kind === "command")
  const changes = hasCommand ? `type Changes<T> = { [K in keyof T]-?: T & Required<Pick<T, K>> }[keyof T]
type Keys<T> = T extends unknown ? keyof T : never
type RowKeys<V> = V extends readonly (infer Row extends object)[] ? Keys<Row> : never
type ExtraColumns<I, T> = Exclude<RowKeys<I[keyof I]>, RowKeys<T[keyof T]>>
type ExtraInBranch<I, T> = T extends readonly unknown[] ? never : T extends object
  ? I extends T ? Exclude<keyof I, keyof T> | ExtraColumns<I, T> : never : never
type KnownColumns<I, T> = ExtraColumns<I, T> | ExtraInBranch<I[keyof I], T[keyof T]> extends never ? unknown : never
` : ""
  const check = hasCommand ? " & KnownColumns<I, InputOf<NoInfer<O>>>" : ""
  return `${changes}declare const identity: unique symbol
type Contracts = {
${contracts.join("\n")}
}
type Operation<K extends keyof Contracts = keyof Contracts> = { readonly [identity]: K }
export type InputOf<O extends Operation> = Contracts[O[typeof identity]]["input"]
export type OutputOf<O extends Operation> = Contracts[O[typeof identity]]["output"]
export type ErrorOf<O extends Operation> = Contracts[O[typeof identity]]["error"]
export declare function isApiError<O extends Operation>(operation: O, error: unknown): error is ErrorOf<O>
export declare function request<O extends Operation, const I extends InputOf<NoInfer<O>>>(
  operation: O, input: I & Record<Exclude<keyof I, keyof InputOf<NoInfer<O>>>, never>${check}
): Promise<OutputOf<O>>

${members.join("\n")}
`
}

// 同一个包可以包含两种操作。查询只绑定返回值解码，命令只绑定输入编码。
function entry({ context, operations }: Candidate) {
  const imports = []
  const bindings = []
  const calendar = new Set<CalendarKind>()
  const files = new Set(["authorization.js", "body.js", "client.js", "wire.js", "json.js"])
  for (const kind of ["query", "command"] as const) {
    const selected = operations.filter(op => op.kind === kind)
    if (!selected.length) continue
    const fields = selected.flatMap(op => {
      if (op.input.kind === "variantUpdate") return op.input.branches.flatMap(b => b.input.fields)
      if (op.kind === "command") return op.input.fields
      if (op.output.kind === "cursorPage") return [...op.output.fields, ...op.output.preview.fields]
      return op.output.fields
    })
    const options = []
    const reading = kind === "query"
    const bind = reading ? "bind" : "bindCommand"
    const factory = reading ? "queries" : "commands"
    const runtime = reading ? "client.js" : "submit.js"
    files.add(runtime)
    if (!reading) files.add("error-codes.js")
    imports.push(`import { ${bind} } from "@nowui/api-host"`, `import { ${factory} } from "./${runtime}"`)
    const times = fields.map(f => f.kind).filter(isCalendarKind)
    if (times.length) {
      for (const value of times) calendar.add(value)
      const codec = reading ? "calendarDecoder" : "calendarEncoder"
      imports.push(`import { ${codec} } from "./calendar.js"`)
      options.push(`calendar: ${codec}(times)`)
      files.add("calendar.js")
    }
    if (fields.some(f => f.kind === "decimal")) {
      const codec = reading ? "decodeDecimal" : "encodeDecimal"
      imports.push(`import { ${codec} } from "./decimal.js"`)
      options.push(`decimal: ${codec}`)
      files.add("decimal.js")
    }
    const args = options.length ? `, { ${options.join(", ")} }` : ""
    bindings.push(`const ${kind} = ${factory}(context, ${bind}(context)${args})`)
  }
  if (calendar.size) {
    const names = [...calendar].map(kind => calendarNames[kind])
    imports.push(`import { ${names.join(", ")} } from "@nowui/core"`)
    const types = [...calendar].map(kind => kind + ": " + calendarNames[kind])
    bindings.unshift(`const times = { ${types.join(", ")} }`)
  }
  const members = operations.map(({ name, kind, errors, ...contract }, index) =>
    `const op${index} = client.operation(${kind}(${JSON.stringify(contract)}))\nexport { op${index} as ${name} }`)
  const source = `import { createClient } from "./client.js"
${imports.join("\n")}

const context = Object.freeze(${JSON.stringify(context)})
${bindings.join("\n")}
const client = createClient()
export const request = client.request
export const isApiError = client.isApiError
${members.join("\n")}
`
  return { files, source, core: calendar.size > 0 || files.has("decimal.js") }
}

function examples({ operations }: Candidate) {
  const samples = operations.map(({ name, input }) => {
    const types = input.kind === "none" ? "" : ", type InputOf"
    const lines = [`import { request, ${name}${types} } from "@project/api"`]
    if (input.kind !== "none") lines.push(`declare const values: InputOf<typeof ${name}>`)
    lines.push(`await request(${name}, ${input.kind === "none" ? "{}" : "values"})`)
    return ["```ts", ...lines, "```"].join("\n")
  })
  return "# 调用示例\n\n未装配受信宿主时只能检查类型。运行需要与候选绑定的宿主。\n\n" +
    samples.join("\n\n") + "\n"
}

async function readCandidate(source: string) {
  const file = await open(source, "r")
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxBytes) throw new Error("候选文件必须在 256 KiB 以内")
    return candidate(new TextDecoder("utf-8", { fatal: true }).decode(await file.readFile()))
  } finally {
    await file.close()
  }
}

async function verifyFile(path: string, expected: Buffer) {
  const bytes = await readFile(path)
  if (!bytes.length || !bytes.equals(expected)) throw new Error(`生成文件内容不完整 ${path}`)
}

async function generate(source: string, destination: string, projection: Candidate) {
  const output = resolve(destination)
  if (await lstat(output).catch(error => {
    if (error.code !== "ENOENT") throw error
  })) throw new Error("目标已存在，请为新候选使用独立目录")

  const { files, source: entrySource, core } = entry(projection)
  const peers: Record<string, string> = { "@nowui/api-host": "0.0.1" }
  if (core) peers["@nowui/core"] = "0.0.1"
  const manifest = {
    name: "@project/api", version: "0.0.1", private: true, type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
    peerDependencies: peers,
    peerDependenciesMeta: { "@nowui/api-host": { optional: true } }
  }
  const operations = projection.operations.map(({ operationId, name, kind, input, output }) => {
    const paths = output.kind === "void" ? [] : output.fields.map(field => output.name + "." + field.name)
    if (output.kind === "page") paths.push(output.total.name)
    if (output.kind === "cursorPage") {
      const { count, sum, preview, hasMore } = output
      paths.push("list." + count.name, "list." + sum.name)
      for (const field of preview.fields) paths.push("list." + preview.name + "." + field.name)
      paths.push("list." + hasMore.name, "next")
    }
    const operation = { operationId, name, ...(kind === "command" ? { kind } : {}), input: inputs(input), output: paths }
    if (input.kind !== "variantUpdate") return operation
    const branches = input.branches.map(branch => ({
      name: branch.name,
      input: inputs(branch.input).map(path => input.name + "." + path)
    }))
    return { ...operation, branches }
  })
  const mapping = { ...projection.context, operations }
  const content = new Map([
    ["index.js", Buffer.from(entrySource)],
    ["index.d.ts", Buffer.from(declarations(projection))],
    ["api-map.json", Buffer.from(JSON.stringify(mapping, null, 2) + "\n")],
    ["api-contract.json", Buffer.from(JSON.stringify(description(projection), null, 2) + "\n")],
    ["README.md", Buffer.from(examples(projection))]
  ])
  for (const name of files) content.set(name, await readFile(new URL(name, import.meta.url)))

  const temp = await mkdtemp(join(dirname(output), ".nowui-api-"))
  try {
    for (const [name, bytes] of content) await writeFile(join(temp, name), bytes)
    for (const [name, bytes] of content) await verifyFile(join(temp, name), bytes)
    const current = await readCandidate(source)
    if (current.context.candidateId !== projection.context.candidateId) {
      throw new Error(`生成期间输入已改为候选 ${current.context.candidateId}`)
    }
    // 所有入口和依赖核对后才写包清单，中断的临时目录不能被当成完整包。
    const file = join(temp, "package.json")
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n")
    await writeFile(file, bytes)
    await verifyFile(file, bytes)
    await rename(temp, output)
  } catch (error) {
    await rm(temp, { recursive: true, force: true })
    throw error
  }
}

const [source, destination, ...extra] = process.argv.slice(2)
let projection: Candidate | undefined
try {
  if (!source || !destination || extra.length) throw new Error("用法：nowui-generate-api candidate.json 新目录")
  projection = await readCandidate(source)
  await generate(source, destination, projection)
} catch (error) {
  if (projection) console.error(`候选 ${projection.context.candidateId} 未交付，构建 ${projection.context.buildId}`)
  console.error(error instanceof Error && !(error instanceof SyntaxError) ? error.message : "候选 JSON 无效")
  process.exitCode = 2
}
