import type { ReferenceCoverage, SourceSpan } from "@nowui/compiler"
import type { ApiGraph } from "./api.js"
import type { Binding, SourceGraph } from "./index.js"
import type { operation } from "./operation.js"
import { sourceFile } from "./evidence.js"
import { digest, spanKey } from "./locations.js"

// 编写图仅在构造时借用同版提供方的根和模块导入索引。
export interface SourcePlan {
  revision: string
  buildId: string
  operations: ReadonlyMap<string, ReturnType<typeof operation>>
  moduleAt(span: SourceSpan): { target: string; reexport: boolean } | undefined
}

export const sourcePlans = new WeakMap<ApiGraph, SourcePlan>()

// 同一图的成功发布次数。宿主取件期间若有换版或同版更正，不能交付此前核过的关联。
export const sourceChanges = new WeakMap<SourceGraph, number>()

export function copySpan({ file, start, end }: SourceSpan) {
  sourceFile(file)
  return Object.freeze({ file, start, end })
}

type Link = {
  files: ReadonlySet<string>
  current: (key: string) => Binding | undefined
}

type Site = {
  links: Link[]
  snapshot?: { prefix: number; bindings: Binding[]; stamp: string }
}

export type AddLink = (positions: SourceSpan[], files: Link["files"], current: Link["current"]) => void

// 一个位置可能属于多个分页根，也可能有多处使用。只在首次读取和相关文件更正后重连。
export function sourceLinks(available: (file: string) => ReferenceCoverage | undefined) {
  const sites = new Map<string, Site>()
  const affected = new Map<string, Set<Site>>()
  const add: AddLink = (positions, files, current) => {
    const link = { files, current }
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
    add,
    at(key: string, base: Binding[]) {
      const site = sites.get(key)
      if (!site) return
      // 其他文件更正后，同位的客户端事实也可能改变。
      const prior = site.snapshot
      if (prior && prior.prefix === base.length && base.every((b, i) => b === prior.bindings[i])) return prior
      const prefix = base.length
      const coverage = new Set<ReferenceCoverage>()
      for (const link of site.links) {
        const binding = link.current(key)
        if (!binding) continue
        const reports = Array.from(link.files, available)
        if (!reports.every(report => report !== undefined)) continue
        for (const report of reports) coverage.add(report)
        base.push(binding)
      }
      site.snapshot = { prefix, bindings: base, stamp: digest([base, ...coverage]) }
      return site.snapshot
    },
    replace(file: string) {
      for (const site of affected.get(file) ?? []) delete site.snapshot
    },
  }
}
