import { isDeepStrictEqual } from "node:util"
import type { ApiPageSite, Declaration, SourceSpan } from "@nowui/compiler"
import { copySpan, type AddLink, type SourcePlan } from "./source-links.js"
import { ordered, spanKey } from "./locations.js"

export interface ApiPageBinding {
  kind: "apiPage"
  planRevision: string
  buildId: string
  /** 只记录可定位的配置。缺项不能证明采用了公共默认值。 */
  page: ApiPageSite
  effective: { defaultPageSize: number; maxPageSize: number }
}

export function apiPageSites(source: readonly ApiPageSite[], plan: SourcePlan,
  add: AddLink, declaration: (span: SourceSpan) => Declaration | null | undefined,
  reference: (span: SourceSpan) => Declaration | null | undefined) {
  const shared = new Map<Declaration, { source: unknown; conflict: boolean }>()
  const pages = new Map<string, ApiPageSite | null>()
  for (const site of source) pages.set(site.operationId, pages.has(site.operationId) ? null : site)
  for (const raw of pages.values()) {
    if (!raw) continue
    const { operationId, operationSpan, executeSpan, kind, requestSpan, requestReferenceSpan } = raw
    const entry = plan.operations.get(operationId)
    if (!entry?.paging || !operationSpan || !executeSpan || !requestSpan ||
      kind !== (entry.origin.kind === "groupedQuery" ? "cursorPage" : "page") ||
      spanKey(operationSpan) !== spanKey(entry.origin.span) || spanKey(executeSpan) !== spanKey(entry.origin.execute) ||
      declaration(operationSpan)?.name !== entry.origin.name) continue
    const { defaultPageSize, maxPageSize } = entry.paging
    const origin = { operationId, operationSpan: copySpan(operationSpan), executeSpan: copySpan(executeSpan), kind }
    const factory = copySpan(requestSpan)
    const positions = [origin.operationSpan, origin.executeSpan, factory]
    const targets = new Map<SourceSpan, Declaration | undefined>()
    const use = requestReferenceSpan && copySpan(requestReferenceSpan)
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
      const span = copySpan(item.span)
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
    add(positions, new Set(positions.map(span => span.file)), () => {
      if (group?.conflict) return
      for (const [span, target] of targets) if (reference(span) !== target) return
      return binding
    })
  }
}
