import { isDeepStrictEqual } from "node:util"
import { count, location, only, record, text } from "./evidence.js"
import type { GeneratedQuery } from "./generated.js"
import { maxRoots, spanKey } from "./locations.js"
import type { CurrentShow, showBatch } from "./show.js"

// 宿主为同一读者、用途和本批范围独立签发。引用只按进程内对象身份匹配。
type Grant = Readonly<{ query: GeneratedQuery; signal: AbortSignal }>
type Session = Readonly<{
  reader: object
  purpose: "showGenerated"
  snapshot: NonNullable<ReturnType<CurrentShow>>
  scope: ReadonlyMap<object, Grant>
}>
export type CurrentShowQuery = () => Session | undefined

function selection(grant: Grant) {
  const { query, signal } = grant
  if (!(signal instanceof AbortSignal) || signal.aborted) return
  if ("span" in query) {
    only(record(query), ["span"])
    only(record(query.span), ["file", "start", "end"])
    spanKey(query.span)
    return { grant, signal, query: { span: location(query.span) } }
  }
  only(record(query), ["path", "offset"])
  return { grant, signal, query: { path: text(query.path), offset: count(query.offset) } }
}

/** 仅交给受信宿主。未知引用和未获准引用同答，整次绑定失效时停止交付。 */
export function bindShowQuery(current: CurrentShowQuery, bind: (current: CurrentShow) => ReturnType<typeof showBatch>) {
  try {
    const session = current()
    if (!session || session.purpose !== "showGenerated") return
    const { reader, scope, snapshot } = session
    if (!reader || typeof reader !== "object" || !(scope instanceof Map) || scope.size > maxRoots) return
    const { signal } = snapshot
    if (!(signal instanceof AbortSignal) || signal.aborted) return
    let valid = true
    const active = () => {
      try {
        valid = valid && !signal.aborted && current() === session && session.reader === reader &&
          session.purpose === "showGenerated" && session.scope === scope && session.snapshot === snapshot &&
          snapshot.signal === signal && !signal.aborted
      } catch {
        valid = false
      }
      return valid
    }
    const selected = new Map<object, NonNullable<ReturnType<typeof selection>>>()
    for (const [ref, grant] of scope) {
      if (!ref || typeof ref !== "object") continue
      try {
        const item = selection(grant)
        if (item) selected.set(ref, item)
      } catch {
        // 无法固定本项的原位置，其他引用仍各自核对。
        continue
      }
    }
    function approved(ref: object) {
      const item = selected.get(ref)
      if (!item) return
      let allowed = false
      try {
        allowed = scope.get(ref) === item.grant && item.grant.signal === item.signal &&
          isDeepStrictEqual(item.query, item.grant.query) && !item.signal.aborted
      } catch {
        allowed = false
      }
      if (allowed) return item.query
      selected.delete(ref)
    }
    const read = bind(() => active() ? snapshot : undefined)
    if (!active()) return
    return (request: { roots: readonly object[] }) => {
      if (!active()) return
      const roots = request?.roots
      if (!request || !Object.hasOwn(request, "roots") || Object.keys(request).length !== 1 ||
        !Array.isArray(roots) || !roots.length || roots.length > maxRoots) {
        throw new RangeError(`只接受 roots，需 1 到 ${maxRoots} 个获准引用`)
      }
      const refs = Array.from({ length: roots.length }, (_, i) => roots[i])
      const queries: GeneratedQuery[] = []
      const indexes = refs.map(ref => {
        const query = approved(ref)
        if (query) return queries.push(query) - 1
      })
      const found = queries.length ? read?.(queries) : undefined
      if (!active()) return
      return { results: refs.map((ref, i) => {
        const index = indexes[i]
        if (index === undefined || !approved(ref)) return { kind: "denied" as const }
        const sites = found?.[index]
        if (!sites) return { kind: "gap" as const }
        return sites.length ? { kind: "matched" as const, sites } : { kind: "empty" as const }
      }) }
    }
  } catch {
    return
  }
}
