#!/usr/bin/env node
import { copyFile, lstat, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { calendarDeclarations, candidate, isCalendarKind } from "./candidate.js"
import { errors, type Field, type Input, type Output } from "./client.js"
import { maxBytes } from "./json.js"

type Candidate = ReturnType<typeof candidate>
const types = {
  uuid: "string", text: "string", integer: "number", boolean: "boolean", version: "bigint", int64: "bigint",
  ...calendarDeclarations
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
  const type = field.kind === "enum"
    ? field.values.map(value => JSON.stringify(value)).join(" | ")
    : types[field.kind]
  return `readonly ${field.name}: ${type}${field.nullable ? " | null" : ""}`
}

function outputType(output: Output) {
  const row = `{ ${output.fields.map(fieldType).join("; ")} }`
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
  const contracts = operations.map(({ name, input, output }) => `  ${name}: {
    input: ${inputType(input)}
    output: ${outputType(output)}
  }`)
  const members = operations.map(({ name }, index) =>
    `declare const op${index}: Operation<"${name}">\nexport { op${index} as ${name} }`)
  const codes = Object.keys(errors).map(code => JSON.stringify(code)).join(" | ")
  return `declare const identity: unique symbol
type Contracts = {
${contracts.join("\n")}
}
type Operation<K extends keyof Contracts = keyof Contracts> = { readonly [identity]: K }
export type InputOf<O extends Operation> = Contracts[O[typeof identity]]["input"]
export type OutputOf<O extends Operation> = Contracts[O[typeof identity]]["output"]
export type ErrorOf<O extends Operation> = { readonly code: ${codes} }
export declare function request<O extends Operation, const I extends InputOf<NoInfer<O>>>(
  operation: O, input: I & Record<Exclude<keyof I, keyof InputOf<NoInfer<O>>>, never>
): Promise<OutputOf<O>>

${members.join("\n")}
`
}

function entry({ context, operations }: Candidate, needsCalendar: boolean) {
  const members = operations.map(({ name, ...query }, index) =>
    `const op${index} = client.operation(${JSON.stringify(query)})\nexport { op${index} as ${name} }`)
  const calendarImport = needsCalendar ? 'import { decodeCalendar } from "./calendar.js"\n' : ""
  return `${calendarImport}import { bind } from "@nowui/api-host"
import { createClient } from "./client.js"

const context = Object.freeze(${JSON.stringify(context)})
const client = createClient(context.buildId, bind(context)${needsCalendar ? ", decodeCalendar" : ""})
export const request = client.request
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

  const needsCalendar = projection.operations.some(op => op.output.fields.some(field => isCalendarKind(field.kind)))
  const peers: Record<string, string> = { "@nowui/api-host": "0.0.1" }
  const files = ["client.js", "wire.js", "json.js"]
  if (needsCalendar) {
    peers["@nowui/core"] = "0.0.1"
    files.push("calendar.js")
  }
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
    await writeFile(join(temp, "index.js"), entry(projection, needsCalendar))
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
