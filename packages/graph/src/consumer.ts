import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { ConsumerCall, SourceFacts, SourceSpan } from "@nowui/compiler"
import { branchesByName } from "./candidate-command.js"
import type { candidateIndex } from "./candidate.js"
import { queryErrors, commandErrors } from "./error-codes.js"
import { checkReportKeys, count, exactNumber, list, location, only, record, sourceFile, text } from "./evidence.js"
import { digest, page, spanKey } from "./locations.js"

/** 使用同次生成的原始文件。安装位置和摘要由编译器按消费工程实际解析结果确定。 */
export interface ConsumerEvidence {
  facts: SourceFacts
  declaration?: Uint8Array
  map?: Uint8Array
  files?: readonly { name: string; bytes: Uint8Array }[]
}

type Candidate = Omit<ReturnType<typeof candidateIndex>, "evidenceId">
type Operations = ReadonlyMap<string, { origin: { name: string } }>

function checkPaths(raw: unknown, approved: readonly { path: string }[]) {
  const remaining = new Set(approved.map(item => item.path))
  const paths = list(raw)
  if (paths.length !== remaining.size || paths.some(path => !remaining.delete(text(path)))) {
    throw new Error("消费映射中的公开路径缺失、重复或未获批准")
  }
}

function checkMap(bytes: Uint8Array, buildId: string, candidate: Candidate, operations: Operations) {
  const rawMap = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const mapping = record(JSON.parse(rawMap))
  checkReportKeys(rawMap)
  only(mapping, ["buildId", "operations", ...Object.keys(candidate.identity)])
  if (mapping.buildId !== buildId || Object.entries(candidate.identity).some(([key, id]) => mapping[key] !== id)) {
    throw new Error("消费映射与获准候选的工程、应用、目标或版本不符")
  }
  const mapped = list(mapping.operations)
  if (mapped.length !== candidate.links.size) throw new Error("消费映射的操作数量与候选不符")
  const names = new Set<string>()
  let position = 0
  for (const [id, link] of candidate.links) {
    const entry = record(mapped[position++])
    only(entry, ["operationId", "name", "kind", "input", "output", "branches"])
    const name = text(entry.name)
    if (entry.operationId !== id || operations.get(id)?.origin.name !== name || names.has(name)) {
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
  }
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

// 以已核准的公开合同确定本包文件，不按安装记录提供的路径读盘。
const baseFiles = ["README.md", "api-contract.json", "package.json", "index.js", "authorization.js", "body.js", "client.js", "json.js", "wire.js"]
export const generatedFiles = [...baseFiles, "submit.js", "receipt.js", "creation.js", "error-codes.js", "calendar.js", "decimal.js"]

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
      if (contract.recovery === "receipt") {
        names.add("receipt.js")
        if (contract.input.kind === "batchCreate") names.add("creation.js")
      }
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

// 仅从已核准的公开输入推导表单约束。不同分支分别核对，禁止按字段并集放行。
function controls(input: Record<string, unknown>, output: Record<string, unknown>): unknown {
  const required = { optional: false, nullable: false }
  const columnLimit = { maxColumnGroups: 16 }
  switch (input.kind) {
    case "none": return input
    case "uuid":
    case "uuidArray": return { ...input, ...required }
    case "batchCreate":
      return { ...input, ...required, ...columnLimit, child: { ...record(input.child), ...required } }
    case "batchUpdate":
    case "batchDelete": {
      const fields = list(input.fields).map(record)
      const changes = fields.filter(field => field.optional).map(field => field.name)
      return { ...input, ...required, uniqueBy: fields[0]!.name, ...(input.kind === "batchUpdate" && columnLimit),
        ...(changes.length && { atLeastOneOf: changes }) }
    }
    case "variantUpdate":
      return { ...input, ...required, branches: list(input.branches).map(value => {
        const branch = record(value)
        return { name: branch.name, input: controls(record(branch.input), output) }
      }) }
    case "page":
    case "cursorPage": {
      const size = { name: "pageSize", kind: "integer", optional: true, nullable: false,
        min: input.minPageSize, max: input.maxPageSize, default: input.defaultPageSize }
      if (input.kind === "cursorPage") {
        const cursor = { name: "cursor", kind: "text", optional: true, nullable: false,
          maxLength: record(output.next).maxLength }
        return { kind: input.kind, fields: [cursor, size] }
      }
      const index = { name: "pageIndex", kind: "integer", optional: true, nullable: false,
        min: input.minPageIndex, max: input.maxPageIndex, default: input.defaultPageIndex }
      return { kind: input.kind, fields: [index, size, ...list(input.fields)], maxOffset: input.maxOffset }
    }
    default: throw new Error("静态合同的输入类型未核准")
  }
}

function verifiedOperations(bytes: Uint8Array, candidate: Candidate, operations: Operations) {
  if (!candidate.limits) return
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const view = JSON.parse(raw, exactNumber)
  checkReportKeys(raw)
  const expected = Array.from(candidate.links, ([id, { contract }]) => {
    const { kind, input, output, errors } = contract
    const common = kind === "query" ? queryErrors : commandErrors
    const declaredError = errors[common.length]
    return { name: operations.get(id)!.origin.name, kind, input: controls(input, output), output,
      errors: common, ...(declaredError && { declaredError }) }
  })
  return isDeepStrictEqual(view, { formatVersion: 1, candidateId: candidate.identity.candidateId,
    ...candidate.limits, operations: expected }) ? expected : undefined
}

type PublicOperation = NonNullable<ReturnType<typeof verifiedOperations>>[number]
// 只取生成器的完整示例块。说明文字、顺序或调用不符时，其他用途仍可独立使用已核合同。
function verifiedExamples(readme: string, views: PublicOperation[]) {
  const header = "# 调用示例\n\n未装配受信宿主时只能检查类型。运行需要与候选绑定的宿主。\n\n"
  if (!readme.startsWith(header) || !readme.endsWith("\n")) return
  const blocks = readme.slice(header.length, -1).split("\n\n")
  if (blocks.length !== views.length) return
  const snippets = []
  for (const [index, { name, input }] of views.entries()) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) return
    const none = record(input).kind === "none"
    const lines = blocks[index]!.split("\n")
    if (lines.shift() !== "```ts" || lines.pop() !== "```" || lines.length !== (none ? 2 : 3) ||
      lines[0] !== `import { request, ${name}${none ? "" : ", type InputOf"} } from "@project/api"` ||
      !none && lines[1] !== `declare const values: InputOf<typeof ${name}>` ||
      lines.at(-1) !== `await request(${name}, ${none ? "{}" : "values"})`) return
    snippets.push(lines.join("\n"))
  }
  return snippets
}

interface VerifiedView { operationId: string; operation: PublicOperation; example: string | undefined }
export type VerifiedViews = Map<string, VerifiedView>

// 只证明受信生成目录与实装包一致。缺件或不符仍保留声明、映射与调用位置。
function artifacts(candidate: Candidate, operations: Operations, installed: unknown, generated: ConsumerEvidence["files"]) {
  const gap = (reason: string) => ({ kind: "gap" as const, reason })
  if (installed === undefined) return gap("installation-files-unrecorded")
  if (!generated) return gap("generated-files-missing")
  const names = expectedFiles(candidate)
  const core = names.has("calendar.js") || names.has("decimal.js")
  const hashes = new Map<string, string>()
  let views: PublicOperation[] | undefined
  let readme = ""
  for (const { name, bytes } of generated) {
    if (!names.has(name) || hashes.has(name)) return gap("generated-files-mismatch")
    if (!bytes.byteLength) return gap("generated-files-missing")
    if (name === "README.md") readme = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)
    if (name === "api-contract.json") {
      try {
        views = verifiedOperations(bytes, candidate, operations)
        if (!views) return gap("contract-mismatch")
      } catch {
        return gap("contract-mismatch")
      }
    }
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
  return { kind: "matched" as const, files, views, examples: views && verifiedExamples(readme, views) }
}

type Assignment = NonNullable<ConsumerCall["assignments"]>[number]
type NameAt = (span: SourceSpan) => string | undefined

export function withoutAssignments(call: ConsumerCall): ConsumerCall {
  if (!call.assignments) return call
  const { assignments, ...direct } = call
  return Object.freeze(direct)
}

// 原项按数组中的使用位置区分。赋值可以来自前面的常量或展开，简写属性的键和值同位。
function assignments(raw: unknown, call: SourceSpan, input: SourceSpan, nameAt: NameAt) {
  const result: Assignment[] = []
  const paths = new Set<string>()
  const values = new Map<string, string>()
  for (const value of list(raw)) {
    const item = record(value)
    only(item, ["inputIndex", "fieldPath", "itemSpan", "nameSpan", "valueSpan"])
    const inputIndex = count(item.inputIndex)
    const fieldPath = text(item.fieldPath)
    const itemSpan = Object.freeze(location(item.itemSpan))
    const nameSpan = Object.freeze(location(item.nameSpan))
    const valueSpan = Object.freeze(location(item.valueSpan))
    const inline = input.start < itemSpan.start && itemSpan.end < input.end
    const member = itemSpan.start < nameSpan.start && valueSpan.end < itemSpan.end
    if ([itemSpan, nameSpan, valueSpan].some(s => s.file !== call.file || s.start >= s.end) ||
      !inline && itemSpan.end > call.start || !member && valueSpan.end > itemSpan.start ||
      nameSpan.end >= valueSpan.start && spanKey(nameSpan) !== spanKey(valueSpan)) {
      throw new Error("消费赋值与原项或属性位置不符")
    }
    const previous = result.at(-1)
    if (inputIndex !== previous?.inputIndex) {
      if (inputIndex >= 100 || previous && (inputIndex < previous.inputIndex || itemSpan.start < previous.itemSpan.end)) {
        throw new Error("消费赋值的原项越界或次序不符")
      }
      paths.clear()
    } else if (spanKey(itemSpan) !== spanKey(previous.itemSpan)) throw new Error("同一原项的使用位置不一致")
    // 字符串键可能没有独立的符号。已有声明时不得与字段路径冲突。
    const [batch, field, extra] = fieldPath.split(".")
    const name = nameAt(nameSpan)
    const key = spanKey(valueSpan)
    if (!batch || !field || extra !== undefined || paths.has(fieldPath) || paths.size >= 34 ||
      field.length > nameSpan.end - nameSpan.start || name !== undefined && field !== name ||
      values.has(key) && values.get(key) !== fieldPath) {
      throw new Error("消费赋值的字段路径重复或与原属性不符")
    }
    values.set(key, fieldPath)
    paths.add(fieldPath)
    result.push(Object.freeze({ inputIndex, fieldPath, itemSpan, nameSpan, valueSpan }))
  }
  if (!result.length) throw new Error("缺少可定位的消费赋值")
  return Object.freeze(result)
}

// 只接收编译器已绑定的直接调用，保留原导出名和各个本地位置，不读取参数值。
export function* consumerCalls(raw: unknown, nameAt: NameAt): Generator<ConsumerCall> {
  const seen = new Set<string>()
  for (const value of list(raw)) {
    const call = record(value)
    const operationId = text(call.operationId)
    const name = text(call.name)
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
    yield Object.freeze({ operationId, name, span: Object.freeze(span), requestSpan: Object.freeze(requestSpan),
      operationSpan: Object.freeze(operationSpan), inputSpan: Object.freeze(inputSpan),
      ...(call.assignments === undefined ? {} : { assignments: assignments(call.assignments, span, inputSpan, nameAt) }) })
  }
}

// 独立 TS 入口只认编译器同次交付的完整覆盖。页面也能调用 .ts 帮助函数，不能只看调用文件后缀。
function standaloneCoverage(facts: SourceFacts, calls: readonly ConsumerCall[]) {
  if (!facts.coverage?.length || !facts.declarations || !facts.references) return false
  const remaining = new Map<string, number>()
  for (const report of facts.coverage) {
    const file = sourceFile(report.file)
    if (report.producer !== "@nowui/compiler" || report.revision !== facts.revision ||
      report.status !== "checked" || report.version !== 1 || report.replaces !== undefined ||
      !/\.[cm]?ts$/i.test(file) || remaining.has(file)) return false
    remaining.set(file, count(report.referenceCount))
  }
  const ids = new Set<string>()
  for (const d of facts.declarations) {
    const id = text(d.id)
    if (typeof d.name !== "string") throw new TypeError("声明名称应为字符串")
    if (!remaining.has(d.span.file) || ids.has(id)) return false
    ids.add(id)
  }
  const edges = new Set<string>()
  for (const ref of facts.references) {
    const target = text(ref.target)
    const edge = `${target.length}:${target}${spanKey(ref.span)}`
    const left = remaining.get(ref.span.file)
    if (!left || !ids.has(target) || edges.has(edge)) return false
    edges.add(edge)
    remaining.set(ref.span.file, left - 1)
  }
  for (const left of remaining.values()) if (left !== 0) return false
  return calls.every(call => remaining.has(call.span.file))
}

function indexCalls(source: NonNullable<SourceFacts["consumer"]>, facts: SourceFacts, candidate: Candidate,
  operations: Operations, verified: boolean) {
  const byOperation = new Map<string, ConsumerCall[]>()
  const { client } = facts
  const names = new Map<string, string>()
  let includeAssignments = verified && !!client
  if (source.calls.some(call => call.assignments)) {
    if (client && (client.revision !== facts.revision || client.target !== candidate.identity.target ||
      client.application.id !== candidate.identity.consumerProjectId)) throw new Error("消费赋值与客户端修订、端或工程不符")
    if (client === undefined && verified) includeAssignments = standaloneCoverage(facts, source.calls)
    for (const d of facts.declarations ?? []) {
      const key = spanKey(d.span)
      if (names.has(key) && names.get(key) !== d.name) throw new Error("同一消费位置的声明名称冲突")
      names.set(key, d.name)
    }
  }
  for (const call of consumerCalls(source.calls, span => names.get(spanKey(span)))) {
    const { operationId, name } = call
    const link = candidate.links.get(operationId)
    if (!link || operations.get(operationId)?.origin.name !== name) {
      throw new Error("消费调用与同版候选的操作身份或原导出名不符")
    }
    const calls = byOperation.get(operationId) ?? []
    if (call.assignments) {
      const { input, kind } = link.contract
      if (kind !== "command" || input.kind !== "batchUpdate") throw new Error("消费赋值须来自直接批量更新")
      const maximum = count(input.maxItems)
      // 候选按原操作核过整组输入路径，包含主键、旧版本和全部已选赋值。
      const fields = new Set(link.input.map(member => member.path))
      if (call.assignments.some(a => a.inputIndex >= maximum || !fields.has(a.fieldPath))) {
        throw new Error("消费赋值与本次候选输入字段或批量上限不符")
      }
    }
    calls.push(includeAssignments ? call : withoutAssignments(call))
    byOperation.set(operationId, calls)
  }
  return byOperation
}

export function checkInstallation(evidence: ConsumerEvidence, buildId: string, candidate: Candidate, operations: Operations) {
  const { facts, declaration, map } = evidence
  const revision = text(facts.revision)
  const source = facts.consumer
  const gap = (reason: string) => ({ kind: "gap" as const, revision, reason })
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
  const checked = artifacts(candidate, operations, source.installation.files, evidence.files)
  return { kind: "installation" as const, revision, source, installation, checked }
}

export function consumerIndex(evidence: ConsumerEvidence, buildId: string, candidate: ReturnType<typeof candidateIndex>,
  operations: Operations, views?: VerifiedViews, reader: object = {}) {
  const result = checkInstallation(evidence, buildId, candidate, operations)
  if (result.kind === "gap") return (_id: string, offset?: string) => offset === undefined ? result : undefined
  const { revision, source, installation, checked } = result
  // 只在整包一致后保留已经核准的单项合同，不向源码反查结果附加其他操作。
  if (views && checked.kind === "matched" && checked.views) {
    let index = 0
    for (const operationId of candidate.links.keys()) {
      const operation = checked.views[index]!
      views.set(operation.name, { operationId, operation, example: checked.examples?.[index] })
      index++
    }
  }
  // checked 的范围仅为本次入口加载的源码中的直接调用。
  const info = { kind: "installation", scope: "entry-direct-calls", revision, status: source.status, installation,
    artifacts: checked.kind === "gap" ? checked : { kind: checked.kind, files: checked.files } } as const
  const calls = indexCalls(source, evidence.facts, candidate, operations, source.status === "checked" && checked.kind === "matched")
  const stamps = new Map(Array.from(calls, ([id, sites]) => [id, digest(sites)]))
  return (operationId: string, offset?: string) => {
    const basis = [candidate.evidenceId, operationId, info, stamps.get(operationId)]
    const part = page(reader, calls.get(operationId) ?? [], offset, basis)
    if (part) return { ...info, calls: part.items, ...part.next }
  }
}

export type ConsumerPage = NonNullable<ReturnType<ReturnType<typeof consumerIndex>>>

export type ViewPurpose = "suggestion" | "form" | "ai" | "example"
type ViewTicket = Readonly<{
  context: Readonly<Candidate["identity"] & { buildId: string }>
  operationId: string
  purpose: ViewPurpose
}>
export type AuthorizeView = (ticket: ViewTicket) => {
  ticket: ViewTicket
  signal: AbortSignal
  current: () => boolean
}

/** 宿主以本次票据核实用途和当前批准代次，旧实例失效后不再取新授权。 */
export function bindView<P extends ViewPurpose>(view: VerifiedView | undefined, candidate: Candidate | undefined,
  buildId: string, purpose: P, authorize: AuthorizeView): (() => (P extends "example" ? string : PublicOperation) | undefined) | undefined
export function bindView(view: VerifiedView | undefined, candidate: Candidate | undefined,
  buildId: string, purpose: ViewPurpose, authorize: AuthorizeView) {
  if (!view || !candidate) return
  if (purpose === "example" ? !view.example : !["suggestion", "form", "ai"].includes(purpose)) return
  const context = Object.freeze({ ...candidate.identity, buildId })
  const ticket = Object.freeze({ context, operationId: view.operationId, purpose })
  try {
    const grant = authorize(ticket)
    if (grant.ticket !== ticket) return
    const { signal, current } = grant
    if (!(signal instanceof AbortSignal) || typeof current !== "function") return
    let valid = true
    function active() {
      try {
        if (!valid || signal.aborted || current() !== true || signal.aborted) valid = false
      } catch {
        valid = false
      }
      return valid
    }
    if (!active()) return
    return () => {
      if (!active()) return
      const result = purpose === "example" ? view.example : structuredClone(view.operation)
      if (active()) return result
    }
  } catch {
    return
  }
}
