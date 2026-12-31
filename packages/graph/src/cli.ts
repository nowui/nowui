#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { open } from "node:fs/promises"
import { parseArgs } from "node:util"
import { ApiGraph, SourceGraph } from "./index.js"
import { record, text } from "./evidence.js"

const usage = [
  "nowui lint --tsconfig <文件> --entry <入口> --revision <版本>",
  "nowui lint --api --tsconfig <文件> --entry <入口>",
  "nowui graph --facts <SourceFacts 文件> --query <JSON>",
  "nowui graph --plan <ApiPlan 文件> [--traces <服务端 JSONL>] --query <JSON>",
]

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`缺少 --${name}`)
  return value
}

async function readArtifact(path: string) {
  await using file = await open(path)
  const stat = await file.stat()
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) {
    throw new RangeError("请提供不超过 16 MiB 的本地证据文件")
  }
  return file.readFile("utf8")
}

function parseJson(text: string) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error("无法解析 JSON，请检查输入是否完整")
  }
}

// 只调用正式编译入口。源码解析、API 子集和语义诊断均由编译器负责。
function lintApi(tsconfig: string, entry: string) {
  const result = spawnSync("nowui-compiler", [tsconfig, entry], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
  })
  if (result.error) throw result.error
  if (result.status === 1 && result.stderr.trim()) {
    process.exitCode = 1
    return { scope: "api", diagnostics: [{ severity: "error", message: result.stderr.trim() }] }
  }
  if (result.status !== 0) throw new Error("API 编译未正常结束")
  const plan = record(parseJson(result.stdout))
  return { scope: "api", revision: text(plan.revision), buildId: text(plan.buildId), diagnostics: [] }
}

async function lint(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      tsconfig: { type: "string" }, entry: { type: "string" },
      revision: { type: "string" }, api: { type: "boolean" },
    },
  })
  const tsconfig = required(values.tsconfig, "tsconfig")
  const entry = required(values.entry, "entry")
  if (values.api) {
    if (values.revision !== undefined) throw new Error("API 版本由编译器按实际输入确定")
    return lintApi(tsconfig, entry)
  }
  const revision = required(values.revision, "revision")
  const { Compiler } = await import("@nowui/compiler")
  await using compiler = new Compiler({ tsconfig, entry })
  const { diagnostics } = await compiler.analyze({ revision })
  if (diagnostics.some(item => item.severity === "error")) process.exitCode = 1
  return { revision, scope: "typescript", diagnostics }
}

async function graph(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      facts: { type: "string" }, plan: { type: "string" },
      traces: { type: "string" }, query: { type: "string" },
    },
  })
  const input = required(values.query, "query")
  if (Buffer.byteLength(input) > 256 * 1024) throw new RangeError("查询超过 256 KiB")
  const query = parseJson(input)
  if (values.plan) {
    if (values.facts) throw new Error("请仅选用一种编译产物")
    const index = new ApiGraph(parseJson(await readArtifact(values.plan)))
    const logs = values.traces ? await readArtifact(values.traces) : ""
    return index.query(query, traceRecords(logs))
  }
  if (values.traces) throw new Error("查询执行记录需要 --plan")
  const facts = parseJson(await readArtifact(required(values.facts, "facts")))
  return new SourceGraph(facts).query(query)
}

function* traceRecords(logs: string) {
  for (const line of logs.matchAll(/[^\r\n]+/g)) yield parseJson(line[0])
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === "lint") return lint(args)
  if (command === "graph") return graph(args)
  if (command === "--help") return { usage }
  throw new Error("请使用 nowui --help 查看调用方式")
}

try {
  console.log(JSON.stringify(await main()))
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof Error ? error.message : "执行失败" }))
  process.exitCode = 2
}
