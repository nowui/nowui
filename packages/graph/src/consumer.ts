import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { ConsumerCall, SourceFacts } from "@nowui/compiler"
import { branchesByName } from "./candidate-command.js"
import type { candidateIndex } from "./candidate.js"
import { checkReportKeys, list, location, only, record, text } from "./evidence.js"
import { digest, page, spanKey } from "./locations.js"

/** 使用同次生成的原始文件。安装位置和摘要由编译器按消费工程实际解析结果确定。 */
export interface ConsumerEvidence {
  facts: SourceFacts
  declaration?: Uint8Array
  map?: Uint8Array
  files?: readonly { name: string; bytes: Uint8Array }[]
}

type Candidate = ReturnType<typeof candidateIndex>
type Operations = ReadonlyMap<string, { origin: { name: string } }>

function checkPaths(raw: unknown, approved: readonly { path: string }[]) {
  const remaining = new Set(approved.map(item => item.path))
  const paths = list(raw)
  if (paths.length !== remaining.size || paths.some(path => !remaining.delete(text(path)))) {
    throw new Error("消费映射中的公开路径缺失、重复或未获批准")
  }
}

function checkMap(bytes: Uint8Array, buildId: string, candidate: Candidate, operations: Operations) {
  const mapping = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)))
  only(mapping, ["buildId", "operations", ...Object.keys(candidate.identity)])
  if (mapping.buildId !== buildId || Object.entries(candidate.identity).some(([key, id]) => mapping[key] !== id)) {
    throw new Error("消费映射与获准候选的工程、应用、目标或版本不符")
  }
  const remaining = new Map(candidate.links)
  const names = new Set<string>()
  for (const raw of list(mapping.operations)) {
    const entry = record(raw)
    only(entry, ["operationId", "name", "kind", "input", "output", "branches"])
    const id = text(entry.operationId)
    const name = text(entry.name)
    const link = remaining.get(id)
    if (!link || operations.get(id)?.origin.name !== name || names.has(name)) {
      throw new Error("消费映射中的操作重复或与获准的根操作不符")
    }
    if (link.contract.kind === "command" ? entry.kind !== "command" : "kind" in entry) {
      throw new Error("消费映射的操作种类不符")
    }
    checkPaths(entry.input, link.input)
    checkPaths(entry.output, link.output)
    if (link.branches) {
      const branches = branchesByName(entry.branches, link.branches.length)
      for (const branch of link.branches) {
        const mapped = branches.get(branch.name)
        if (!mapped) throw new Error("消费映射缺少获准分支")
        checkPaths(mapped.input, branch.input)
      }
    } else if ("branches" in entry) throw new Error("消费映射不能增加分支")
    names.add(name)
    remaining.delete(id)
  }
  if (remaining.size) throw new Error("消费映射缺少获准操作")
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

// 以已核准的公开合同确定本包文件，不按安装记录提供的路径读盘。
const baseFiles = ["README.md", "package.json", "index.js", "authorization.js", "body.js", "client.js", "json.js", "wire.js"]
export const generatedFiles = [...baseFiles, "submit.js", "error-codes.js", "calendar.js", "decimal.js"]

function expectedFiles(candidate: Candidate) {
  const names = new Set(baseFiles)
  function fields(raw: unknown) {
    for (const item of list(raw)) {
      const { kind } = record(item)
      if (kind === "decimal") names.add("decimal.js")
      if (kind === "instant" || kind === "dateOnly" || kind === "timeOnly" || kind === "localDateTime") {
        names.add("calendar.js")
      }
    }
  }
  for (const { contract } of candidate.links.values()) {
    if (contract.kind === "command") {
      names.add("submit.js")
      names.add("error-codes.js")
      const input = contract.input
      if (input.kind === "variantUpdate") {
        for (const branch of list(input.branches)) fields(record(record(branch).input).fields)
      } else fields(input.fields)
    } else {
      fields(contract.output.fields)
      if (contract.output.kind === "cursorPage") fields(record(contract.output.preview).fields)
    }
  }
  return names
}

function manifestDigest(bytes: Uint8Array, core: boolean) {
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const manifest = JSON.parse(raw)
  checkReportKeys(raw)
  const expected = {
    name: "@project/api", version: "0.0.1", private: true, type: "module",
    exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
    peerDependencies: { "@nowui/api-host": "0.0.1", ...(core && { "@nowui/core": "0.0.1" }) },
    peerDependenciesMeta: { "@nowui/api-host": { optional: true } },
  }
  if (!isDeepStrictEqual(manifest, expected)) return
  // 与安装侧一致，去掉格式空白但保留对象键序。
  return sha256(Buffer.from(JSON.stringify(manifest)))
}

// 只证明受信生成目录与实装包一致。缺件或不符仍保留声明、映射与调用位置。
function artifacts(candidate: Candidate, installed: unknown, generated: ConsumerEvidence["files"]) {
  const gap = (reason: string) => ({ kind: "gap" as const, reason })
  if (installed === undefined) return gap("installation-files-unrecorded")
  if (!generated) return gap("generated-files-missing")
  const names = expectedFiles(candidate)
  const core = names.has("calendar.js") || names.has("decimal.js")
  const hashes = new Map<string, string>()
  for (const { name, bytes } of generated) {
    if (!names.has(name) || hashes.has(name)) return gap("generated-files-mismatch")
    if (!bytes.byteLength) return gap("generated-files-missing")
    if (name === "package.json") {
      try {
        const hash = manifestDigest(bytes, core)
        if (!hash) return gap("manifest-mismatch")
        hashes.set(name, hash)
      } catch {
        return gap("manifest-mismatch")
      }
    } else hashes.set(name, sha256(bytes))
  }
  if (hashes.size !== names.size) return gap("generated-files-missing")
  const files = []
  for (const value of list(installed)) {
    const file = record(value)
    const name = text(file.name)
    const hash = hashes.get(name)
    if (!hash || hash !== file.sha256) return gap("installation-files-mismatch")
    hashes.delete(name)
    files.push({ name, sha256: hash })
  }
  if (hashes.size) return gap("installation-files-missing")
  return { kind: "matched" as const, files }
}

// 只接收编译器已绑定的直接调用，保留原导出名和各个本地位置，不读取参数值。
function indexCalls(raw: unknown, candidate: Candidate, operations: Operations) {
  const byOperation = new Map<string, ConsumerCall[]>()
  const seen = new Set<string>()
  for (const value of list(raw)) {
    const call = record(value)
    const operationId = text(call.operationId)
    const name = text(call.name)
    if (!candidate.links.has(operationId) || operations.get(operationId)?.origin.name !== name) {
      throw new Error("消费调用与同版候选的操作身份或原导出名不符")
    }
    const span = location(call.span)
    const requestSpan = location(call.requestSpan)
    const operationSpan = location(call.operationSpan)
    const inputSpan = location(call.inputSpan)
    const key = spanKey(span)
    if (seen.has(key) || [requestSpan, operationSpan, inputSpan].some(part =>
      part.file !== span.file || part.start >= part.end) || requestSpan.start !== span.start ||
      requestSpan.end >= operationSpan.start || operationSpan.end >= inputSpan.start || inputSpan.end >= span.end) {
      throw new Error("消费调用位置重复或与请求及参数位置不符")
    }
    seen.add(key)
    const calls = byOperation.get(operationId) ?? []
    calls.push({ operationId, name, span, requestSpan, operationSpan, inputSpan })
    byOperation.set(operationId, calls)
  }
  return byOperation
}

export function consumerIndex(evidence: ConsumerEvidence, buildId: string, candidate: Candidate, operations: Operations) {
  const { facts, declaration, map } = evidence
  const revision = text(facts.revision)
  const source = facts.consumer
  const gap = (reason: string) => (_id: string, offset?: string) =>
    offset === undefined ? { kind: "gap" as const, revision, reason } : undefined
  if (!source) return gap("consumer-unrecorded")
  if (source.revision !== revision || source.status !== "checked" && source.status !== "incomplete") {
    throw new Error("消费事实与消费源码修订或覆盖状态不符")
  }
  if (!source.installation) return gap("installation-unrecorded")
  if (!declaration?.byteLength || !map?.byteLength) return gap("generated-files-missing")
  const { consumerProjectId, declarationSha256, mapSha256 } = source.installation
  if (consumerProjectId !== candidate.identity.consumerProjectId || declarationSha256 !== sha256(declaration) ||
    mapSha256 !== sha256(map)) throw new Error("消费工程或已安装声明、映射的摘要与候选生成件不符")
  checkMap(map, buildId, candidate, operations)

  const installation = { consumerProjectId, declarationSha256, mapSha256 }
  // checked 的范围仅为本次入口加载的源码中的直接调用。
  const info = { kind: "installation", scope: "entry-direct-calls", revision, status: source.status, installation,
    artifacts: artifacts(candidate, source.installation.files, evidence.files) } as const
  const calls = indexCalls(source.calls, candidate, operations)
  const stamps = new Map(Array.from(calls, ([id, sites]) => [id, digest(sites)]))
  return (operationId: string, offset?: string) => {
    const basis = [candidate.evidenceId, operationId, info, stamps.get(operationId)]
    const part = page(calls.get(operationId) ?? [], offset, basis)
    if (part) return { ...info, calls: part.items, ...part.next }
  }
}

export type ConsumerPage = NonNullable<ReturnType<ReturnType<typeof consumerIndex>>>
