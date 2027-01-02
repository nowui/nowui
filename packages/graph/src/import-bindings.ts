import type { Declaration, SourceFacts, SourceSpan } from "@nowui/compiler"
import { ordered, spanKey } from "./locations.js"
import { copySpan, type AddLink, type SourcePlan } from "./source-links.js"

type Group = NonNullable<SourceFacts["importBindings"]>[number]
type Hop = Omit<Group, "uses">
type Use = Group["uses"][number]

export type ImportBinding = { kind: "importBinding"; binding: Hop; use?: Use }

export function importSites(groups: readonly Group[], add: AddLink,
  reference: (span: SourceSpan) => Declaration | null | undefined,
  moduleAt?: SourcePlan["moduleAt"]) {
  const hops = new Map<string, Hop | null>()
  const seen = new Set<string>()
  const conflicts = new Set<string>()
  function claim(span: SourceSpan) {
    const key = spanKey(span)
    if (seen.has(key)) conflicts.add(key)
    seen.add(key)
  }
  for (const { span, originalSpan, moduleSpan, reexport, viaSpan, uses } of groups) {
    const key = spanKey(span)
    const hop = Object.freeze({ span: copySpan(span), reexport,
      ...(originalSpan && { originalSpan: copySpan(originalSpan) }),
      ...(moduleSpan && { moduleSpan: copySpan(moduleSpan) }), ...(viaSpan && { viaSpan: copySpan(viaSpan) }) })
    hops.set(key, hops.has(key) ? null : hop)
    for (const use of uses) {
      claim(use.span)
      if (use.fieldSpan) claim(use.fieldSpan)
    }
  }

  // 只沿原符号的下一跳核对。共享同一终点的两条路径不能互相补证。
  function route(first: Hop, target: Declaration) {
    const chain = new Set<Hop>()
    let hop = first
    while (!chain.has(hop)) {
      const { span, originalSpan, moduleSpan, viaSpan, reexport } = hop
      if (reference(span) !== target || typeof reexport !== "boolean" ||
        originalSpan && !ordered(originalSpan, span)) return
      const nextFile = (viaSpan ?? target.span).file
      if (moduleSpan) {
        if (!ordered(span, moduleSpan)) return
        if (moduleAt) {
          const site = moduleAt(moduleSpan)
          if (site?.target !== nextFile || site.reexport !== reexport) return
        }
      } else if (!reexport || nextFile !== span.file) return
      chain.add(hop)
      if (!viaSpan) return chain
      const next = hops.get(spanKey(viaSpan))
      if (!next || moduleSpan && !next.reexport) return
      hop = next
    }
  }

  for (const group of groups) {
    const binding = hops.get(spanKey(group.span))
    if (!binding) continue
    const target = reference(binding.span)
    if (!target) continue
    const chain = route(binding, target)
    if (!chain) continue
    const files = new Set([target.span.file])
    for (const hop of chain) files.add(hop.span.file)
    const current = () => {
      for (const hop of chain) if (reference(hop.span) !== target) return false
      return true
    }
    const link = Object.freeze({ kind: "importBinding", binding } as const)
    const positions = [binding.span]
    if (binding.originalSpan) positions.push(binding.originalSpan)
    if (binding.moduleSpan) positions.push(binding.moduleSpan)
    // 在转出处反查上一跳，按上一跳的本地名分页查各次使用。
    if (binding.viaSpan) add([binding.viaSpan], files, () => current() ? link : undefined)
    if (!group.uses.length) add(positions, files, () => current() ? link : undefined)
    for (const item of group.uses) {
      const span = copySpan(item.span)
      const key = spanKey(span)
      if (binding.reexport || hops.has(key) || conflicts.has(key) ||
        span.file !== binding.span.file || reference(span) !== target) continue
      const fieldSpan = item.fieldSpan && copySpan(item.fieldSpan)
      const field = fieldSpan && ordered(span, fieldSpan) && !conflicts.has(spanKey(fieldSpan)) && reference(fieldSpan)
      const receiver = Object.freeze({ ...link, use: Object.freeze({ span }) })
      const sites = [...positions, span]
      const member = fieldSpan && field && field !== target && field.span.file === target.span.file
        ? Object.freeze({ ...link, use: Object.freeze({ span, fieldSpan }) }) : undefined
      if (member) sites.push(member.use.fieldSpan)
      add(sites, files, at => {
        if (!current() || reference(span) !== target) return
        if (member && reference(member.use.fieldSpan) === field) return member
        // 字段撤下时还可独立证明接收者，不能再从旧字段位置查到它。
        if (!member || at !== spanKey(member.use.fieldSpan)) return receiver
      })
    }
  }
}
