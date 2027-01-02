import { clientSites, type ClientBinding } from "./client.js"
import { apiPageSites, type ApiPageBinding } from "./api-pages.js"
import { bindSourceQuery, type CurrentSourceQuery, type SourceReader } from "./source-query.js"
import { importSites, type ImportBinding } from "./import-bindings.js"
import { copySpan, sourceChanges, sourceLinks, sourcePlans } from "./source-links.js"
import type { ApiGraph } from "./api.js"
import { collectionReferences } from "./lists.js"
import { requestTargets } from "./requests.js"
import { digest, maxRoots, page, pageKey, pageSize, readerKey, slicePage, spanKey, type Page } from "./locations.js"
import { count, sourceFile, text } from "./evidence.js"
import type { Declaration, Reference, ReferenceCoverage, SourceFacts, SourceSpan } from "@nowui/compiler"

/** id 查逐次引用，file 限定引用所在文件。span 查该精确区间的所有绑定。 */
export type SourceRoot = ({ id: string; file?: string } | { span: SourceSpan }) & { offset?: string }

export interface SourceQuery {
  revision: string
  /** 每次 1 到 32 个起点，每个起点最多返回 32 项。用 nextOffset 续查该起点。 */
  roots: readonly SourceRoot[]
}

export type Binding = ClientBinding | ApiPageBinding | ImportBinding
  | { kind: "declaration" | "reference"; declaration: Declaration }
  | { kind: "missing-declaration"; target: string }

type Coverage =
  | { file: string; status: "unrecorded" }
  | { file: string; producer: string; version: number; status: "pending" | "incomplete" | "checked" }

export type SourceResult =
  | (Page & { kind: "references"; declaration: Declaration; references: readonly SourceSpan[]
      scope?: Coverage; pending?: true; verifiedZero: boolean })
  | (Page & { kind: "bindings"; bindings: readonly Binding[] })
  | { kind: "gap"; reason: "revision-mismatch" | "declaration-not-found" | "span-not-found" |
      "coverage-pending" | "stale-offset" }

export interface SourceAnswer {
  /** 实际索引版本。空页不能证明全工程无人使用。 */
  revision: string
  coverage: "provided-facts"
  results: readonly SourceResult[]
}

interface SymbolEntry {
  declaration: Declaration
  references: SourceSpan[]
  ranges: Map<string, { start: number; end: number; stamp: string }>
  stamp: string
}

function copyCoverage(raw: ReferenceCoverage, revision: string): ReferenceCoverage {
  const { status, replaces } = raw
  if (raw.revision !== revision || status !== "checked" && status !== "pending" && status !== "incomplete") {
    throw new Error("引用覆盖记录与源码版本或处理状态不符")
  }
  const version = count(raw.version)
  if (replaces !== undefined && count(replaces) >= version) throw new Error("覆盖修订必须前进")
  return {
    revision, producer: text(raw.producer), file: sourceFile(raw.file), version, status,
    referenceCount: count(raw.referenceCount), ...(replaces !== undefined && { replaces }),
  }
}

function partition(file: string, refs: readonly Reference[], byId: Map<string, SymbolEntry>,
  triggers: ReturnType<typeof requestTargets>, report?: ReferenceCoverage) {
  const watched = triggers.capture(file)
  const bindings = new Map<string, Binding[]>()
  const targets = new Map<string, SourceSpan[]>()
  const edges = report?.status === "checked" ? new Set<string>() : undefined
  let resolved = true
  for (const ref of refs) {
    const target = text(ref.target)
    const span = copySpan(ref.span)
    const key = spanKey(span)
    if (span.file !== file) throw new Error("更正不能混入其他文件的引用")
    // 同一位置可指向多个声明。重复边仍保留歧义，但不能补足文件的覆盖数。
    edges?.add(`${span.start}:${span.end}:${target}`)
    watched?.add(span, target)
    const entry = byId.get(target)
    const sites = bindings.get(key) ?? []
    if (entry) {
      const uses = targets.get(target) ?? []
      uses.push(span)
      targets.set(target, uses)
      sites.push(Object.freeze({ kind: "reference", declaration: entry.declaration }))
    } else {
      resolved = false
      sites.push(Object.freeze({ kind: "missing-declaration", target }))
    }
    bindings.set(key, sites)
  }
  if (report?.status === "pending" && refs.length) throw new Error("待核范围不能继续交付存疑的引用")
  watched?.publish()
  const consistent = resolved && refs.length === report?.referenceCount
  const scope: Coverage = report ? {
    file, producer: report.producer, version: report.version,
    status: report.status !== "checked" ? report.status
      : consistent && edges?.size === refs.length ? "checked" : "incomplete",
  } : { file, status: "unrecorded" }
  return { targets, published: { bindings, report, consistent, scope: Object.freeze(scope), targets: new Set(targets.keys()) } }
}

type Partition = ReturnType<typeof partition>["published"]

// 每个声明只有一份有序位置表。文件起止位置使按文件续查无需扫描其余引用。
function arrange(entry: SymbolEntry, files: Map<string, Partition>) {
  entry.references.sort((a, b) => {
    if (a.file !== b.file) return a.file < b.file ? -1 : 1
    return a.start - b.start || a.end - b.end
  })
  entry.ranges.clear()
  for (const [i, span] of entry.references.entries()) {
    const range = entry.ranges.get(span.file)
    if (range) range.end++
    else entry.ranges.set(span.file, { start: i, end: i + 1, stamp: "" })
  }
  for (const [file, range] of entry.ranges) {
    range.stamp = digest([files.get(file)?.report, entry.references.slice(range.start, range.end)])
  }
  entry.stamp = digest([entry.declaration, [...entry.ranges.values()].map(range => range.stamp)])
}

function buildIndex(graph: SourceGraph, facts: SourceFacts, api?: ApiGraph) {
  const revision = text(facts.revision)
  const byId = new Map<string, SymbolEntry>()
  const declarations = new Map<string, Binding[]>()
  for (const { id, name, span } of facts.declarations) {
    if (byId.has(text(id))) throw new Error("声明标识重复")
    if (typeof name !== "string") throw new TypeError("声明名称应为字符串")
    const declaration = Object.freeze({ id, name, span: copySpan(span) })
    byId.set(id, { declaration, references: [], ranges: new Map(), stamp: "" })
    const key = spanKey(span)
    const sites = declarations.get(key) ?? []
    sites.push(Object.freeze({ kind: "declaration", declaration }))
    declarations.set(key, sites)
  }
  const reports = new Map<string, ReferenceCoverage>()
  const inputs = new Map<string, Reference[]>()
  for (const raw of facts.coverage ?? []) {
    const report = copyCoverage(raw, revision)
    if (reports.has(report.file)) throw new Error("同一文件有多份覆盖记录")
    reports.set(report.file, report)
    inputs.set(report.file, [])
  }
  // 固定树或单个索引独占一页。更正引用后仍要核对原读取的唯一目标。
  const { trees, indexLists } = facts.client ?? {}
  const scope = trees?.length === 1 ? trees[0]!.callbackSpan : indexLists?.length === 1 ? indexLists[0]!.span : undefined
  const reads = scope && new Map<string, string | null>()
  for (const ref of facts.references) {
    const file = text(ref.span.file)
    if (reads && scope.file === file && scope.start <= ref.span.start && ref.span.end <= scope.end) {
      const key = spanKey(ref.span)
      reads.set(key, reads.has(key) ? null : ref.target)
    }
    const refs = inputs.get(file) ?? []
    refs.push(ref)
    inputs.set(file, refs)
  }
  const files = new Map<string, Partition>()
  const pending = new Set<string>()
  const triggers = requestTargets(facts.client?.requests)
  for (const [file, refs] of inputs) {
    const { targets, published } = partition(file, refs, byId, triggers, reports.get(file))
    files.set(file, published)
    if (published.scope.status === "pending") pending.add(file)
    for (const [id, spans] of targets) {
      const entry = byId.get(id)!
      for (const span of spans) entry.references.push(span)
    }
  }
  for (const entry of byId.values()) arrange(entry, files)
  // 局部覆盖仍可使用已解析的位置。缺记录、待核、数量不符或悬空目标均不关联。
  function available(file: string) {
    const part = files.get(file)
    return part?.consistent && (part.scope.status === "checked" || part.scope.status === "incomplete") ? part.report : undefined
  }
  function reference(span: SourceSpan) {
    const refs = files.get(span.file)?.bindings.get(spanKey(span))
    if (!refs) return
    const ref = refs[0]
    return refs.length === 1 && ref?.kind === "reference" ? ref.declaration : null
  }
  const links = sourceLinks(available)
  const plan = api && sourcePlans.get(api)
  const pages = facts.apiPages
  const same = plan && pages && !facts.client && pages.revision === revision && pages.planRevision === plan.revision
  if (same) apiPageSites(pages.pages, plan, links.add, span => {
    const matches = declarations.get(spanKey(span))
    if (!matches) return
    const site = matches[0]
    return matches.length === 1 && site?.kind === "declaration" ? site.declaration : null
  }, reference)
  if (facts.importBindings) importSites(facts.importBindings, links.add, reference, same ? plan.moduleAt : undefined)
  // 同版只更正引用。保留本次编译的客户端依据，避免重新关联时读取调用方后来改过的对象。
  const source = facts.client && structuredClone({ client: facts.client, consumer: facts.consumer })
  const originalTargets = new Map<SourceSpan, Declaration | null>()
  // 赋值只提供终点，没有中间常量和展开的完整依赖。文件引用变化后保留调用，直到原绑定恢复。
  const assignmentFiles = new Map<string, string>()
  const changed = new Set<string>()
  const stamp = (refs: readonly Reference[]) => digest(refs.map(r => [r.span.start, r.span.end, r.target]))
  for (const { span, assignments } of source?.consumer?.calls ?? []) {
    if (assignments && !assignmentFiles.has(span.file)) assignmentFiles.set(span.file, stamp(inputs.get(span.file) ?? []))
  }
  function linkClient(change?: SourceFacts) {
    if (!source) return
    // 导航转交必须有明确目标。内联展开前后可均无引用，首次补出的目标不能证明旧属性的来源。
    function currentBinding(span: SourceSpan, required = false) {
      const target = reference(span)
      if (required && !target) return false
      if (change) return target !== null && target === originalTargets.get(span)
      if (target !== undefined) originalTargets.set(span, target)
      return true
    }
    const file = change?.coverage?.[0]?.file
    if (change && file && assignmentFiles.has(file)) {
      if (assignmentFiles.get(file) === stamp(change.references)) changed.delete(file)
      else changed.add(file)
    }
    // 重复边使覆盖不全，不能确认整条赋值来源。已解析的独立调用和触发路径仍逐处核对。
    const parts = source.consumer && [...files.values()]
    const consumer = parts?.every(part => part.consistent && part.report?.status === "checked")
      ? source.consumer : undefined
    const withheld = assignmentFiles.size && parts?.some(part => part.scope.status !== "checked")
      ? new Set(assignmentFiles.keys()) : changed
    const sites = clientSites(source.client, revision, file => !!available(file),
      span => {
        const site = declarations.get(spanKey(span))?.[0]
        return site?.kind === "declaration" ? site.declaration : undefined
      },
      id => byId.get(id)?.references ?? [],
      reference, currentBinding, !!change, triggers.matches, consumer, withheld)
    // 成员读取由普通引用指向声明键。只在同版唯一原声明上复用整项的页面、等待和返回位置。
    for (const page of source.client.pages) for (const field of page.route?.result ?? []) {
      const key = spanKey(field.nameSpan)
      const matches = declarations.get(key)
      const positions = sites.get(spanKey(field.span))
      if (positions && !sites.has(key) && matches?.length === 1 && matches[0]?.kind === "declaration" &&
        matches[0].declaration.name === (field.rawName ?? field.name)) sites.set(key, positions)
    }
    // 调用与触发点可能分属不同文件，联合查询依赖本次消费入口的完整覆盖。
    const coverage = consumer && digest(Array.from(files.values(), part => part.report))
    return { sites, coverage }
  }
  const client = linkClient()
  if (reads) collectionReferences.set(graph, reads)
  else collectionReferences.delete(graph)
  const wide = new Map<string, { reader: string; stamp: string; bindings: readonly Binding[] }>()
  return { revision, byId, declarations, files, pending, triggers, linkClient, client, links, wide }
}

type Index = ReturnType<typeof buildIndex>

/** 同一源码只接收原生产方明确替代一个文件的引用，不允许趁机改写声明。 */
function correct(index: Index, facts: SourceFacts) {
  if (facts.client || facts.consumer || facts.apiPages || facts.importBindings ||
    facts.declarations.length || facts.coverage?.length !== 1) return false
  const change = copyCoverage(facts.coverage[0]!, index.revision)
  const file = change.file
  const old = index.files.get(file)
  if (!old?.report || old.report.producer !== change.producer || old.report.version !== change.replaces) {
    return false
  }
  const { targets, published } = partition(file, facts.references, index.byId, index.triggers, change)
  // 先校验完整个输入。同步切换正反向关系，保留同一声明在其他文件的引用。
  index.files.set(file, published)
  index.links.replace(file)
  // 跨文件的客户端关联会随更正重建。原游标仍按新依据逐页校验。
  index.wide.clear()
  if (change.status === "pending") index.pending.add(file)
  else index.pending.delete(file)
  for (const id of new Set([...old.targets, ...targets.keys()])) {
    const entry = index.byId.get(id)!
    entry.references = entry.references.filter(span => span.file !== file).concat(targets.get(id) ?? [])
    arrange(entry, index.files)
  }
  try {
    index.client = index.linkClient(facts)
  } catch {
    // 更正后可能不再有原路由等必需引用。独立声明和引用仍可查，旧关联不能继续使用。
    index.client = undefined
  }
  return true
}

function bindingPage(graph: SourceGraph, index: Index, generation: number, key: string,
  file: Partition | undefined, offset: string | undefined) {
  const cached = index.wide.get(key)
  if (cached && cached.reader === readerKey(graph)) return slicePage(cached.stamp, cached.bindings, offset)

  const client = index.client?.sites.get(key) ?? []
  const coverage = client.some(b => b.kind === "clientCall" || b.kind === "clientAssignment" ||
    b.kind === "clientRequest" || b.kind === "clientListUpdate")
    ? index.client?.coverage : undefined
  const declarations = index.declarations.get(key) ?? []
  const references = file?.bindings.get(key) ?? []
  const base = [...declarations, ...references, ...client]
  const site = index.links.at(key, base)
  const bindings = site?.bindings ?? base
  const stamp = pageKey(graph, [index.revision, "bindings", key, file?.report, coverage,
    site ? [generation, site.stamp] : bindings])
  // 转出等关联已有独立快照。普通位置只在跨页时保留摘要，单一来源直接借原数组。
  if (!site && bindings.length > pageSize) {
    const items = [declarations, references, client].find(group => group.length === bindings.length) ?? bindings
    index.wide.set(key, { reader: readerKey(graph), stamp, bindings: items })
  }
  return slicePage(stamp, bindings, offset)
}

/** 每个实例仅接收宿主已经授权的输入。源码查询不会启动编译器。 */
export class SourceGraph {
  #index: Index
  #generation = 0

  constructor(facts: SourceFacts, api?: ApiGraph) {
    this.#index = buildIndex(this, facts, api)
  }

  /** 换版整体发布。同版更正仅替换指定文件的引用，旧任务不能覆盖新修订。 */
  update(expectedRevision: string, facts: SourceFacts, api?: ApiGraph): boolean {
    if (this.#index.revision !== expectedRevision) return false
    if (facts.revision === expectedRevision) {
      if (api || !correct(this.#index, facts)) return false
    } else {
      this.#index = buildIndex(this, facts, api)
      this.#generation++
    }
    sourceChanges.set(this, (sourceChanges.get(this) ?? 0) + 1)
    return true
  }

  /** 仅由可信本地宿主绑定本次可见起点。使用原图和原游标，交付前复核同版更正。 */
  bindQuery(current: CurrentSourceQuery, now: () => number = () => performance.now()): SourceReader | undefined {
    const generation = this.#generation
    return bindSourceQuery(this, this.#index.revision,
      () => this.#generation === generation ? sourceChanges.get(this) ?? 0 : undefined, current, now)
  }

  query({ revision, roots }: SourceQuery): SourceAnswer {
    text(revision)
    if (!Array.isArray(roots) || roots.length === 0 || roots.length > maxRoots) {
      throw new RangeError(`一次查询需要 1 到 ${maxRoots} 个起点`)
    }
    const index = this.#index
    const results = roots.map((root): SourceResult => {
      if (("id" in root) === ("span" in root)) throw new TypeError("每个起点应指定 id 或 span 其中之一")
      if (revision !== index.revision) return { kind: "gap", reason: "revision-mismatch" }
      const stale = { kind: "gap" as const, reason: "stale-offset" as const }
      if ("id" in root) {
        const entry = index.byId.get(text(root.id))
        if (!entry) return { kind: "gap", reason: "declaration-not-found" }
        const { file } = root
        const part = file === undefined ? undefined : index.files.get(sourceFile(file))
        const scope: Coverage | undefined = file === undefined ? undefined : part?.scope ?? { file, status: "unrecorded" }
        const range = file === undefined ? undefined : entry.ranges.get(file)
        const start = range?.start ?? 0
        const end = file === undefined ? entry.references.length : range?.end ?? 0
        const pending = !scope && index.pending.size > 0
        const basis = scope ? [entry.declaration, scope, part?.report, range?.stamp] : [entry.stamp, pending]
        const result = page(this, entry.references, root.offset, [revision, "references", basis], start, end)
        if (!result) return stale
        if (scope?.status === "pending") return { kind: "gap", reason: "coverage-pending" }
        return { kind: "references", declaration: entry.declaration, references: result.items, ...result.next,
          ...(scope && { scope }), ...(pending && { pending: true as const }),
          verifiedZero: scope?.status === "checked" && start === end }
      }

      const key = spanKey(root.span)
      const file = index.files.get(root.span.file)
      const result = bindingPage(this, index, this.#generation, key, file, root.offset)
      if (!result) return stale
      if (file?.scope.status === "pending") return { kind: "gap", reason: "coverage-pending" }
      if (!result.items.length) return { kind: "gap", reason: "span-not-found" }
      return { kind: "bindings", bindings: result.items, ...result.next }
    })
    return { revision: index.revision, coverage: "provided-facts", results }
  }
}

export type { CurrentSourceQuery, SourceReader, SourcePage } from "./source-query.js"
export { ApiGraph, type ApiQuery } from "./api.js"
export type { CurrentShow, ShowFiles } from "./show.js"
export type { CurrentShowQuery } from "./show-query.js"
export type { AuthorizeView, ConsumerEvidence, ViewPurpose } from "./consumer.js"
export type { ApiUse } from "./operation.js"
export type { MigrationEvidence, SwitchEvidence } from "./migration.js"
export type { ReceiptAuthority, ReceiptInstallation } from "./receipt-candidate.js"
export type { CacheScope, BindCacheObservation } from "./cache-observation.js"
export type { AuditScope, BindAuditObservation } from "./audit-observation.js"
export type { BindLoginSession, LoginSessionScope } from "./login-session.js"
export type { BindSmsAttempt, BindSmsDelivery, SmsDeliveryScope, SmsScope } from "./sms-attempt.js"
export type { BindPasswordBatch } from "./password-batch.js"
export type { BindPasswordAttempt, PasswordScope } from "./password-attempt.js"
export type { BindStoreObservation } from "./store-observation.js"
export type { BindPageObservation, BindRelatedPageObservation, PageScope } from "./page-observation.js"
export { bindWorkerObservation, type BindWorkerObservation } from "./worker-observation.js"
export { bindMessageObservation, type BindMessageObservation } from "./message-observation.js"
export { bindScheduleObservation, type BindScheduleObservation } from "./schedule-observation.js"
