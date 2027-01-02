import { isDeepStrictEqual } from "node:util"
import type { ApiPageSite, Declaration, ReferenceCoverage, SourceFacts, SourceSpan } from "@nowui/compiler"
import type { ApiGraph } from "./api.js"
import type { Binding } from "./index.js"
import type { operation } from "./operation.js"
import { digest, ordered, spanKey } from "./locations.js"

// 仅借用提供方已核构建的根索引。编写图只保留用到的位置和页长。
export const pagePlans = new WeakMap<ApiGraph, {
  revision: string
  buildId: string
  operations: ReadonlyMap<string, ReturnType<typeof operation>>
}>()

export interface ApiPageBinding {
  kind: "apiPage"
  planRevision: string
  buildId: string
  /** 只记录可定位的配置。缺项不能证明采用了公共默认值。 */
  page: ApiPageSite
  effective: { defaultPageSize: number; maxPageSize: number }
}

type Site = {
  links: { binding: ApiPageBinding; current: () => ReferenceCoverage[] | undefined }[]
  snapshot?: { bindings: Binding[]; stamp: string }
}

function copy({ file, start, end }: SourceSpan) {
  return Object.freeze({ file, start, end })
}

export function apiPageSites(facts: SourceFacts, api: ApiGraph | undefined,
  available: (file: string) => ReferenceCoverage | undefined, declaration: (span: SourceSpan) => Declaration | null | undefined,
  reference: (span: SourceSpan) => Declaration | null | undefined) {
  const source = facts.apiPages
  const plan = api && pagePlans.get(api)
  if (!source || !plan || facts.client || source.revision !== facts.revision || source.planRevision !== plan.revision) return
  const sites = new Map<string, Site>()
  const affected = new Map<string, Set<Site>>()
  const shared = new Map<Declaration, { source: unknown; conflict: boolean }>()
  const pages = new Map<string, ApiPageSite | null>()
  for (const site of source.pages) pages.set(site.operationId, pages.has(site.operationId) ? null : site)
  for (const raw of pages.values()) {
    if (!raw) continue
    const { operationId, operationSpan, executeSpan, kind, requestSpan, requestReferenceSpan } = raw
    const entry = plan.operations.get(operationId)
    if (!entry?.paging || !operationSpan || !executeSpan || !requestSpan ||
      kind !== (entry.origin.kind === "groupedQuery" ? "cursorPage" : "page") ||
      spanKey(operationSpan) !== spanKey(entry.origin.span) || spanKey(executeSpan) !== spanKey(entry.origin.execute) ||
      declaration(operationSpan)?.name !== entry.origin.name) continue
    const { defaultPageSize, maxPageSize } = entry.paging
    const origin = { operationId, operationSpan: copy(operationSpan), executeSpan: copy(executeSpan), kind }
    const factory = copy(requestSpan)
    const positions = [origin.operationSpan, origin.executeSpan, factory]
    const targets = new Map<SourceSpan, Declaration | undefined>()
    const use = requestReferenceSpan && copy(requestReferenceSpan)
    const target = use && reference(use)
    if (use) {
      if (!target || kind !== "page" || declaration(target.span) !== target || !ordered(operationSpan, use, executeSpan) ||
        !ordered(target.span, requestSpan)) continue
      positions.push(use, target.span)
      targets.set(use, target)
    } else if (!ordered(operationSpan, requestSpan, executeSpan)) continue

    // 显式表达式也可能引用常量，必须仍指向本次原声明。
    const option = (name: "maxPageSize" | "defaultPageSize", expected: number) => {
      const item = raw[name]
      if (!item?.span) return
      const span = copy(item.span)
      if (item.value !== expected || span.file !== requestSpan.file || span.start <= requestSpan.start ||
        span.end >= requestSpan.end) return
      const constant = reference(span)
      const key = declaration(span)
      // 简写同时声明键并引用常量。单独的属性名不能作为值的位置。
      if (constant === null || key !== undefined && (!constant || key?.name !== name)) return
      targets.set(span, constant)
      positions.push(span)
      if (constant) positions.push(constant.span)
      return Object.freeze({ value: expected, span })
    }
    const initial = option("defaultPageSize", defaultPageSize)
    const maximum = option("maxPageSize", maxPageSize)
    if (raw.defaultPageSize !== undefined && !initial || raw.maxPageSize !== undefined && !maximum ||
      initial && (!maximum || !(ordered(initial.span, maximum.span) || ordered(maximum.span, initial.span)))) continue
    const request = { requestSpan: factory,
      ...(initial && { defaultPageSize: initial }), ...(maximum && { maxPageSize: maximum }) }
    const page = Object.freeze({ ...origin, ...request, ...(use && { requestReferenceSpan: use }) })
    const binding = Object.freeze({ kind: "apiPage", planRevision: plan.revision, buildId: plan.buildId, page,
      effective: Object.freeze({ defaultPageSize, maxPageSize }) } as const)
    // 同一个请求声明只能有一处工厂和一组配置。相互矛盾时不能按操作顺序选真。
    const evidence = { request, effective: binding.effective }
    const group = target && (shared.get(target) ?? { source: evidence, conflict: false })
    if (target && group) {
      if (!isDeepStrictEqual(group.source, evidence)) group.conflict = true
      shared.set(target, group)
    }
    const files = new Set(positions.map(span => span.file))
    function current() {
      if (group?.conflict) return
      for (const [span, target] of targets) if (reference(span) !== target) return
      const reports = []
      for (const file of files) {
        const report = available(file)
        if (!report) return
        reports.push(report)
      }
      return reports
    }
    const link = { binding, current }
    for (const key of new Set(positions.map(spanKey))) {
      const site: Site = sites.get(key) ?? { links: [] }
      site.links.push(link)
      sites.set(key, site)
      for (const file of files) {
        const set = affected.get(file) ?? new Set<Site>()
        set.add(site)
        affected.set(file, set)
      }
    }
  }
  return {
    // 共享工厂的多个根只在首次读取和相关文件更正后重连，续页不重算全部根。
    at(key: string, base: Binding[]) {
      const site = sites.get(key)
      if (site && !site.snapshot) {
        const coverage = new Set<ReferenceCoverage>()
        for (const link of site.links) {
          const reports = link.current()
          if (!reports) continue
          base.push(link.binding)
          for (const report of reports) coverage.add(report)
        }
        site.snapshot = { bindings: base, stamp: digest([base, ...coverage]) }
      }
      return site?.snapshot
    },
    replace(file: string) {
      for (const site of affected.get(file) ?? []) delete site.snapshot
    },
  }
}
