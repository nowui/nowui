import { isDeepStrictEqual, types } from "node:util"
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

// 最后逐项核对期间不再执行宿主代码，避免后一项的读取撤销已核过的前项。
function data(value: object) {
  return !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).every(key => typeof key === "string" &&
      "value" in Object.getOwnPropertyDescriptor(value, key)!)
}

function selection(grant: Grant) {
  if (!data(grant)) return
  const { query, signal } = grant
  if (!data(query) || types.isProxy(signal) || !(signal instanceof AbortSignal)) return
  AbortSignal.prototype.throwIfAborted.call(signal)
  if ("span" in query) {
    if (!data(query.span)) return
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
    const { signal, ...original } = snapshot
    if (!(signal instanceof AbortSignal) || signal.aborted) return
    const basis = structuredClone(original)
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
        const live = Map.prototype.get.call(scope, ref) === item.grant ? selection(item.grant) : undefined
        allowed = live?.signal === item.signal && isDeepStrictEqual(item.query, live.query)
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
      // 最后一次 current 也可能原地切换构建或安装，不能只比对快照对象身份。
      try {
        const { signal: live, ...now } = snapshot
        valid = live === signal && isDeepStrictEqual(now, basis) && !signal.aborted
      } catch {
        valid = false
      }
      if (!valid) return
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
