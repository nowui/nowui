#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { open, readdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { ApiGraph, SourceGraph } from "./index.js"
import { checkReportKeys, count, exactNumber, flag, list, location, record, text } from "./evidence.js"
import { bindFileReader, digest } from "./locations.js"
import { generatedFiles } from "./consumer.js"

const usage = [
  "nowui lint --tsconfig <文件> --entry <入口> --revision <版本> [--edits <草稿 JSON>]",
  "nowui lint --api --tsconfig <文件> --entry <入口>",
  "nowui lint --plan <编译计划> --scope <独立批准范围> --candidate <实际候选>",
  "nowui graph --facts <SourceFacts 文件> --query <JSON>",
  "nowui graph --facts <提供方 SourceFacts> --plan <同版 ApiPlan> --query <JSON>",
  "nowui graph --plan <ApiPlan 文件> [--traces <服务端 JSONL>] [--reports <核对报告 JSONL>] [--samples <独立采样 JSONL>] --query <JSON>",
  "nowui graph --plan <编译计划> --candidate-check <候选核对结果> [--facts <消费 SourceFacts> --generated <生成目录>] --query <JSON>",
]

class CliError extends Error {}

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new CliError(`缺少 --${name}`)
  return value
}

async function readBytes(path: string) {
  await using file = await open(path)
  const stat = await file.stat()
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) {
    throw new RangeError("请提供不超过 16 MiB 的本地证据文件")
  }
  return await file.readFile()
}

async function readArtifact(path: string) {
  return (await readBytes(path)).toString("utf8")
}

async function consumerEvidence(factsPath: string, directory?: string) {
  const facts = parseJson(await readArtifact(required(factsPath, "facts")), true)
  if (directory === undefined) return { facts }
  const generated = required(directory, "generated")
  try {
    const declaration = await readBytes(join(generated, "index.d.ts"))
    const map = await readBytes(join(generated, "api-map.json"))
    const files = await generatedEvidence(generated).catch(() => undefined)
    return { facts, declaration, map, ...(files && { files }) }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { facts }
    throw error
  }
}

async function generatedEvidence(directory: string) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = entry.name
    if (!entry.isFile()) return
    if (name === "index.d.ts" || name === "api-map.json") continue
    if (!generatedFiles.includes(name)) return
    files.push({ name, bytes: await readBytes(join(directory, name)) })
  }
  return files
}

function parseJson(text: string, exact = false) {
  try {
    return JSON.parse(text, exact ? exactNumber : undefined)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new CliError("无法解析 JSON，请检查输入是否完整")
  }
}

// API 和候选共用正式编译器的结构化诊断。配置问题可能没有源码位置。
function runCompiler(...args: string[]) {
  const result = spawnSync("nowui-compiler", ["--diagnostics=json", ...args], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
  })
  if (result.error) throw result.error
  if (result.status === 0 && result.stderr) throw new CliError("编译器成功退出但含错误输出")
  return result
}

// 只转交正式诊断字段，工具和配置异常可能包含本地路径或输入片段。
function diagnostic(raw: unknown, source: boolean): object {
  const item = record(raw)
  const related = item.related === undefined ? undefined : list(item.related).map(info => diagnostic(info, source))
  return {
    code: text(item.code), severity: text(item.severity),
    span: item.span === null ? null : location(item.span),
    message: source ? text(item.message) : "编译器未能完成检查，请核对工具和工程配置。",
    suggestion: text(item.suggestion), related,
  }
}

function compilerFailure(scope: "api" | "candidate", result: ReturnType<typeof runCompiler>) {
  if (result.stdout || !result.stderr || result.signal) throw new CliError("编译器未返回有效诊断")
  const report = record(parseJson(result.stderr))
  const { kind } = report
  const source = kind === "source" && result.status === 1
  const failure = (kind === "configuration" || kind === "tool") && result.status === 2
  if (!source && !failure) throw new CliError("编译器的诊断种类与退出状态不一致")
  const diagnostics = list(report.diagnostics).map(item => diagnostic(item, source))
  const truncated = flag(report.truncated)
  const omitted = count(report.omitted)
  if (truncated !== (omitted > 0) || !diagnostics.length && !truncated) {
    throw new CliError("编译器未返回完整的诊断状态")
  }
  process.exitCode = result.status
  return { scope, complete: false, kind, diagnostics, truncated, omitted }
}

function lintApi(tsconfig: string, entry: string) {
  const result = runCompiler(tsconfig, entry)
  if (result.status !== 0) return compilerFailure("api", result)
  const plan = record(parseJson(result.stdout, true))
  return {
    scope: "api", complete: true, revision: text(plan.revision), buildId: text(plan.buildId),
    diagnostics: [], truncated: false, omitted: 0,
  }
}

// 仅在构建侧调用正式的候选投影。Graph 离线复核这次核对的输入，不启动编译器。
async function lintCandidate(planPath: string, scopePath: string, candidatePath: string) {
  const plan = await readArtifact(planPath)
  const scope = await readArtifact(scopePath)
  const actual = await readArtifact(candidatePath)
  const result = runCompiler("candidate", planPath, scopePath)
  if (result.status !== 0) return compilerFailure("candidate", result)
  if (await readArtifact(planPath) !== plan || await readArtifact(scopePath) !== scope ||
    await readArtifact(candidatePath) !== actual) {
    throw new CliError("核对期间编译计划、批准范围或候选发生了变化")
  }
  if (result.stdout !== actual.trim()) {
    process.exitCode = 1
    return { scope: "candidate", kind: "mismatch", complete: false, diagnostics: [],
      error: "实际候选与本次编译计划、批准范围生成的正式候选不一致" }
  }
  const approval = record(parseJson(scope, true))
  const candidate = record(parseJson(result.stdout, true))
  return { scope: "candidate", complete: true, diagnostics: [], approval, candidate,
    evidenceId: digest([parseJson(plan, true), approval, candidate]) }
}

function failedCheck(scope: string, error: unknown) {
  process.exitCode = 2
  return {
    scope, kind: "tool", complete: false, diagnostics: [],
    error: error instanceof CliError ? error.message : "检查未完成，请核对参数、输入文件和编译器是否可用",
  }
}

async function lint(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      tsconfig: { type: "string" }, entry: { type: "string" },
      revision: { type: "string" }, api: { type: "boolean" }, edits: { type: "string" },
      plan: { type: "string" }, scope: { type: "string" }, candidate: { type: "string" },
    },
  })
  if (values.plan !== undefined || values.scope !== undefined || values.candidate !== undefined) {
    if (values.api || values.tsconfig !== undefined || values.entry !== undefined ||
      values.revision !== undefined || values.edits !== undefined) throw new CliError("候选核对仅接收计划、批准范围和实际候选")
    return lintCandidate(required(values.plan, "plan"), required(values.scope, "scope"), required(values.candidate, "candidate"))
  }
  const tsconfig = required(values.tsconfig, "tsconfig")
  const entry = required(values.entry, "entry")
  if (values.api) {
    if (values.revision !== undefined || values.edits !== undefined) {
      throw new CliError("正式 API 版本由编译器按磁盘输入确定，检查草稿请用 --revision 和 --edits")
    }
    return lintApi(tsconfig, entry)
  }
  const revision = required(values.revision, "revision")
  const edits = values.edits === undefined ? [] : list(parseJson(await readArtifact(values.edits))).map(raw => {
    const edit = record(raw)
    if (edit.text !== null && typeof edit.text !== "string") throw new TypeError("草稿须提供文件全文或 null")
    return { file: text(edit.file), text: edit.text }
  })
  const { Compiler } = await import("@nowui/compiler")
  await using compiler = new Compiler({ tsconfig, entry })
  // 跨包草稿只能改入口已加载的源码。先让同一会话建立文件范围，诊断只交付草稿版。
  if (edits.some(edit => edit.file.startsWith("../"))) {
    await compiler.analyze({ revision: revision === "disk" ? "base" : "disk" })
  }
  const { diagnostics } = await compiler.analyze({ revision, edits })
  const failed = diagnostics.some(item => item.severity === "error")
  if (failed) process.exitCode = 1
  return {
    revision, scope: "source", complete: !failed, ...(failed ? { kind: "source" } : {}),
    diagnostics: diagnostics.map(item => diagnostic(item, true)), truncated: false, omitted: 0,
  }
}

// CLI 只查询给定原件。不能悄悄丢弃请求中的范围，也不回显任意输入。
function queryFields(value: unknown, allowed: string[]) {
  const data = record(value)
  for (const key of Object.keys(data)) {
    if (key === "snapshot" || key === "targets") throw new CliError(`当前本地查询不支持 ${key}，请核对所选原件`)
    if (!allowed.includes(key)) throw new CliError("本地查询包含不支持的字段，请核对查询和起点")
  }
  return data
}

function checkQueryFields(value: unknown, api: boolean) {
  const query = queryFields(value, api
    ? ["revision", "buildId", "targetDigest", "candidate", "roots"]
    : ["revision", "roots"])
  if (query.candidate !== undefined) queryFields(query.candidate, ["consumerProjectId", "target", "candidateId"])
  if (!Array.isArray(query.roots)) return // 起点数量及各字段含义由原查询核对。
  for (const item of query.roots) {
    const root = record(item)
    if ("span" in root) {
      queryFields(root, ["span", "offset"])
      queryFields(root.span, ["file", "start", "end"])
    } else if (!api) {
      queryFields(root, ["id", "file", "offset"])
    } else if ("operationId" in root) {
      queryFields(root, "sampleId" in root
        ? ["operationId", "sampleId", "verificationId", "offset"]
        : ["operationId", "traceId", "inputPath", "callOffset", "offset"])
    } else if ("modelId" in root) {
      queryFields(root, ["modelId", "fieldId", "enumKey", "verificationId", "offset"])
    } else {
      queryFields(root, ["serviceId", "lockId", "moduleId", "offset"])
    }
  }
}

async function graph(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      facts: { type: "string" }, plan: { type: "string" },
      "candidate-check": { type: "string" }, generated: { type: "string" },
      samples: { type: "string" },
      traces: { type: "string" }, reports: { type: "string" }, query: { type: "string" },
    },
  })
  const input = required(values.query, "query")
  if (Buffer.byteLength(input) > 256 * 1024) throw new RangeError("查询超过 256 KiB")
  const query = parseJson(input)
  const checked = values["candidate-check"]
  const provider = values.plan !== undefined && values.facts !== undefined && checked === undefined
  const hasRecords = values.traces !== undefined || values.reports !== undefined || values.samples !== undefined
  checkQueryFields(query, values.plan !== undefined && !provider)
  if (values.generated !== undefined && (!values.plan || !values.facts || !values["candidate-check"])) {
    throw new CliError("核对生成件需要计划、候选核对结果和消费源码事实")
  }
  if (values.plan !== undefined && !provider) {
    if (checked !== undefined && hasRecords) {
      throw new CliError("候选不能与执行记录、独立采样或准入报告混用")
    }
    const consumer = values.facts === undefined ? undefined : await consumerEvidence(values.facts, values.generated)
    const index = new ApiGraph(parseJson(await readArtifact(required(values.plan, "plan")), true),
      checked === undefined ? undefined : parseJson(await readArtifact(required(checked, "candidate-check")), true),
      consumer)
    bindFileReader(index, [values.plan, checked, values.facts, values.generated, values.traces, values.reports, values.samples]
      .map(path => path && resolve(path)))
    const logs = values.traces ? await readArtifact(values.traces) : ""
    const reports = values.reports ? await readArtifact(values.reports) : ""
    const samples = values.samples ? await readArtifact(values.samples) : ""
    return index.query(query, records(logs, "trace"), records(reports, "report"), records(samples, "sample"))
  }
  if (hasRecords || checked !== undefined) {
    if (provider) throw new CliError("分页源码联查不接收执行记录、独立采样或核对报告")
    throw new CliError("查询候选、执行记录、独立采样或核对报告需要 --plan")
  }
  const file = required(values.facts, "facts")
  const facts = parseJson(await readArtifact(file), provider)
  if (provider && (!facts.apiPages || facts.client || facts.consumer)) {
    throw new CliError("分页联查需要提供方的分页编写事实")
  }
  const plan = provider ? required(values.plan, "plan") : undefined
  const index = new SourceGraph(facts, plan ? new ApiGraph(parseJson(await readArtifact(plan), true)) : undefined)
  bindFileReader(index, plan ? [resolve(file), resolve(plan)] : [resolve(file)])
  return index.query(query)
}

function* records(logs: string, kind: "trace" | "report" | "sample") {
  for (const [line] of logs.matchAll(/[^\r\n]+/g)) {
    const data = parseJson(line, kind === "trace")
    if (kind === "report") checkReportKeys(line)
    yield data
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  if (command === "lint") {
    try {
      return await lint(args)
    } catch (error) {
      const candidate = args.some(arg => /^--(plan|scope|candidate)(=|$)/.test(arg))
      return failedCheck(candidate ? "candidate" : args.includes("--api") ? "api" : "source", error)
    }
  }
  if (command === "graph") return graph(args)
  if (command === "--help") return { usage }
  throw new CliError("请使用 nowui --help 查看调用方式")
}

try {
  console.log(JSON.stringify(await main()))
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof Error && !("code" in error) ? error.message : "请核对参数和本地文件" }))
  process.exitCode = 2
}
