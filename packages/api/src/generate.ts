#!/usr/bin/env node
import { copyFile, lstat, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { CalendarKind } from "./calendar.js"
import { calendarNames, candidate, isCalendarKind } from "./candidate.js"
import type { Field, Input, Output } from "./client.js"
import { maxBytes } from "./json.js"

type Candidate = ReturnType<typeof candidate>
const types = {
  uuid: "string", text: "string", integer: "number", boolean: "boolean", version: "bigint", int64: "bigint",
  currency: "string", decimal: 'import("@nowui/core").Decimal'
}

function inputType(input: Input) {
  if (input.kind === "none") return "Readonly<Record<string, never>>"
  if (input.kind === "page") {
    const filters = input.fields.map(field =>
      `readonly ${field.name}?: ${field.kind === "boolean" ? "boolean" : "string"}`)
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

function outputType(output: Output) {
  const columns = output.fields.map(field =>
    `readonly ${field.name}: ${fieldType(field)}${field.nullable ? " | null" : ""}`)
  const row = `{ ${columns.join("; ")} }`
  const type = output.kind === "nullableObject" ? `${row} | null` : `readonly ${row}[]`
  const total = output.kind === "page" ? "; readonly total: bigint" : ""
  return `{ readonly ${output.name}: ${type}${total} }`
}

function inputs(input: Input) {
  if (input.kind === "none") return []
  if (input.kind === "page") return ["pageIndex", "pageSize", ...input.fields.map(field => field.name)]
  return [input.name]
}

function declarations({ operations }: Candidate) {
  const contracts = operations.map(({ name, input, output, errors }) => `  ${name}: {
    input: ${inputType(input)}
    output: ${outputType(output)}
    error: { readonly code: ${errors.map(code => JSON.stringify(code)).join(" | ")} }
  }`)
  const members = operations.map(({ name }, index) =>
    `declare const op${index}: Operation<"${name}">\nexport { op${index} as ${name} }`)
  return `declare const identity: unique symbol
type Contracts = {
${contracts.join("\n")}
}
type Operation<K extends keyof Contracts = keyof Contracts> = { readonly [identity]: K }
export type InputOf<O extends Operation> = Contracts[O[typeof identity]]["input"]
export type OutputOf<O extends Operation> = Contracts[O[typeof identity]]["output"]
export type ErrorOf<O extends Operation> = Contracts[O[typeof identity]]["error"]
export declare function isApiError<O extends Operation>(operation: O, error: unknown): error is ErrorOf<O>
export declare function request<O extends Operation, const I extends InputOf<NoInfer<O>>>(
  operation: O, input: I & Record<Exclude<keyof I, keyof InputOf<NoInfer<O>>>, never>
): Promise<OutputOf<O>>

${members.join("\n")}
`
}

function entry({ context, operations }: Candidate, calendar: CalendarKind[], decimal: boolean) {
  const members = operations.map(({ name, errors, ...query }, index) =>
    `const op${index} = client.operation(${JSON.stringify(query)})\nexport { op${index} as ${name} }`)
  const imports = []
  const decoders = []
  if (calendar.length) {
    const names = calendar.map(kind => calendarNames[kind])
    const bindings = calendar.map(kind => kind + ": " + calendarNames[kind])
    imports.push(`import { ${names.join(", ")} } from "@nowui/core"`, 'import { calendarDecoder } from "./calendar.js"')
    decoders.push(`calendar: calendarDecoder({ ${bindings.join(", ")} })`)
  }
  if (decimal) {
    imports.push('import { decodeDecimal } from "./decimal.js"')
    decoders.push("decimal: decodeDecimal")
  }
  const decoder = decoders.length ? `, { ${decoders.join(", ")} }` : ""
  return `import { bind } from "@nowui/api-host"
import { createClient } from "./client.js"
${imports.join("\n")}

const context = Object.freeze(${JSON.stringify(context)})
const client = createClient(context.buildId, bind(context)${decoder})
export const request = client.request
export const isApiError = client.isApiError
${members.join("\n")}
`
}

function examples({ operations }: Candidate) {
  const samples = operations.map(({ name, input }) => {
    const types = input.kind === "none" ? "" : ", type InputOf"
    const lines = [`import { request, ${name}${types} } from "@project/api"`]
    if (input.kind !== "none") lines.push(`declare const values: InputOf<typeof ${name}>`)
    lines.push(`await request(${name}, ${input.kind === "none" ? "{}" : "values"})`)
    return ["```ts", ...lines, "```"].join("\n")
  })
  return "# 查询调用示例\n\n未装配受信宿主时只能检查类型。运行需要与候选绑定的宿主。\n\n" +
    samples.join("\n\n") + "\n"
}

async function generate(source: string, destination: string) {
  const file = await open(source, "r")
  let projection: Candidate
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxBytes) throw new Error("候选文件必须在 256 KiB 以内")
    projection = candidate(new TextDecoder("utf-8", { fatal: true }).decode(await file.readFile()))
  } finally {
    await file.close()
  }
  const output = resolve(destination)
  if (await lstat(output).catch(error => {
    if (error.code !== "ENOENT") throw error
  })) throw new Error("目标已存在，请为新候选使用独立目录")

  const calendar = new Set<CalendarKind>()
  let decimal = false
  for (const { output } of projection.operations) {
    for (const { kind } of output.fields) {
      if (isCalendarKind(kind)) calendar.add(kind)
      if (kind === "decimal") decimal = true
    }
  }
  const peers: Record<string, string> = { "@nowui/api-host": "0.0.1" }
  const files = ["client.js", "wire.js", "json.js"]
  if (calendar.size || decimal) peers["@nowui/core"] = "0.0.1"
  if (calendar.size) files.push("calendar.js")
  if (decimal) files.push("decimal.js")
  const manifest = {
    name: "@project/api", version: "0.0.1", private: true, type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
    peerDependencies: peers,
    peerDependenciesMeta: { "@nowui/api-host": { optional: true } }
  }
  const operations = projection.operations.map(({ operationId, name, input, output }) => {
    const paths = output.fields.map(field => output.name + "." + field.name)
    if (output.kind === "page") paths.push(output.total.name)
    return { operationId, name, input: inputs(input), output: paths }
  })
  const mapping = { ...projection.context, operations }
  const temp = await mkdtemp(join(dirname(output), ".nowui-api-"))
  try {
    await writeFile(join(temp, "package.json"), JSON.stringify(manifest, null, 2) + "\n")
    await writeFile(join(temp, "index.js"), entry(projection, [...calendar], decimal))
    await writeFile(join(temp, "index.d.ts"), declarations(projection))
    await writeFile(join(temp, "api-map.json"), JSON.stringify(mapping, null, 2) + "\n")
    await writeFile(join(temp, "README.md"), examples(projection))
    for (const name of files) {
      await copyFile(new URL(name, import.meta.url), join(temp, name))
    }
    await rename(temp, output)
  } catch (error) {
    await rm(temp, { recursive: true, force: true })
    throw error
  }
}

const [source, destination, ...extra] = process.argv.slice(2)
try {
  if (!source || !destination || extra.length) throw new Error("用法：nowui-generate-api candidate.json 新目录")
  await generate(source, destination)
} catch (error) {
  console.error(error instanceof Error && !(error instanceof SyntaxError) ? error.message : "候选 JSON 无效")
  process.exitCode = 2
}
