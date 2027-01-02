import { randomUUID } from "node:crypto"
import { addAbortListener } from "node:events"
import { artifactData, bindArtifact } from "./artifact.js"
import { maxRoots } from "./locations.js"
import type { SourceGraph, SourceQuery, SourceResult } from "./index.js"

type Request = SourceQuery & { signal: AbortSignal; deadline: number; maxPages: number; maxBytes: number }

export type CurrentSourceQuery = () => Readonly<{
  reader: object
  call: object
  graph: SourceGraph
  query: Request
}> | undefined

type Result<T> = T extends SourceResult ? Omit<T, "offset" | "nextOffset"> & { index: number } : never

export interface SourcePage {
  revision: string
  coverage: "provided-facts"
  results: readonly Result<SourceResult>[]
  /** 还有未读位置的原起点下标。无 next 时本次额度已不足。 */
  unfinished: readonly number[]
  next?: string
}

export interface SourceReader {
  prepare(cursor?: string): object | undefined
  deliver(handle: object): SourcePage | undefined
  close(): void
}

type Position = { index: number; offset?: string }
type Pending = { handle: object; page: SourcePage; bytes: number; change: number }

// 调用身份由宿主在首次派发前签发。丢失原读取器不能重新受理同一调用。
const accepted = new WeakSet<object>()

function jsonBytes(value: object) {
  return Buffer.byteLength(JSON.stringify(value))
}

export function bindSourceQuery(graph: SourceGraph, revision: string, change: () => number | undefined,
  current: CurrentSourceQuery, now: () => number): SourceReader | undefined {
  try {
    const initial = change()
    const session = current()
    if (!session || !artifactData(session) || session.graph !== graph) return
    const { reader, call, query } = session
    if (!reader || typeof reader !== "object" || !call || typeof call !== "object" || accepted.has(call)) return
    accepted.add(call)
    const lifetime = { closed: false }
    let previous = -Infinity
    function active() {
      const live = current()
      const time = now()
      if (lifetime.closed || !live || live !== session || !artifactData(live) || live.reader !== reader || live.call !== call ||
        live.graph !== graph || live.query !== query || !artifactData(query) || change() === undefined ||
        !Number.isFinite(time) || time < previous || time >= query.deadline) return
      previous = time
      return query
    }
    const guard = bindArtifact(active, basis => pending && pending.change === change() ? pending : read(basis))
    if (!guard || revision !== query.revision || !Number.isFinite(query.deadline) ||
      ![query.maxPages, query.maxBytes].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Array.isArray(query.roots) || !query.roots.length || query.roots.length > maxRoots ||
      query.roots.some(root => "offset" in root)) return

    const limit = query.maxPages
    let turns = limit, remaining = query.maxBytes
    let cursor: string | undefined, next: string | undefined
    let positions: Position[] = query.roots.map((_, index) => ({ index })), following: Position[] = []
    let pending: Pending | undefined
    let delivered = false
    function read({ roots }: SourceQuery) {
      const stamp = change()
      if (stamp === undefined || !turns || !remaining || !positions.length) return
      // 首次读取还没有可重验的游标，不能改接受理后的记录。
      if (turns === limit && stamp !== initial) return
      turns--
      const answer = graph.query({ revision, roots: positions.map(({ index, offset }) =>
        offset === undefined ? roots[index]! : { ...roots[index]!, offset }) })
      const results: Result<SourceResult>[] = []
      const offsets: Position[] = [], tail: Position[] = []
      const minimum = []
      for (const [i, result] of answer.results.entries()) {
        const { index, offset } = positions[i]!
        if (result.kind === "gap") {
          if (delivered || offset || result.reason === "revision-mismatch" || result.reason === "stale-offset") return
          results.push({ index, ...result })
        } else {
          if (offset && offset !== result.offset) return
          offsets.push({ index, offset: result.offset })
          const { offset: _at, nextOffset: _next, ...item } = result
          if (result.nextOffset) {
            tail.push({ index, offset: result.nextOffset })
            // 续页每个未读起点至少有一项。只计必需结构与固定信息，不预读下一页。
            minimum.push(item.kind === "bindings"
              ? { index, kind: item.kind, bindings: [{ kind: "" }] }
              : { index, ...item, references: [{ file: item.scope?.file ?? "", start: 0, end: 1 }] })
          }
          results.push({ index, ...item })
        }
      }
      // 只有整页都有原位才允许重取。缺证项不因重试或交付前更正变成新答案。
      positions = offsets.length === positions.length ? offsets : []
      following = tail
      const base = { revision, coverage: answer.coverage }
      const page: SourcePage = { ...base, results, unfinished: tail.map(p => p.index) }
      if (tail.length && turns) page.next = next ?? randomUUID()
      let bytes = jsonBytes(page)
      if (page.next && remaining - bytes < jsonBytes({ ...base, results: minimum, unfinished: [] })) {
        delete page.next
        bytes = jsonBytes(page)
      }
      // 尚未交付的页可耗尽最后一次额度并标明剩余位置。已交付的页不能改答。
      if (bytes > remaining || delivered && page.next !== next) return
      next = page.next
      return { handle: pending?.handle ?? Object.freeze({}), page, bytes, change: stamp }
    }

    // 等待期间只有更正才须沿原游标重查。末次核权本身也可能同步发布更正。
    const ready = () => {
      pending = guard()
      if (pending && pending.change === change()) return pending
    }
    return readerFor(query.signal, lifetime, {
      prepare(key) {
        if (key !== cursor) {
          if (!next || key !== next || pending) return null
          cursor = next
          next = undefined
          positions = following
          delivered = false
        }
        return ready()?.handle
      },
      deliver(handle) {
        if (!pending || handle !== pending.handle) return null
        const result = ready()
        if (!result) return
        delivered = true
        remaining -= result.bytes
        // 同页重试必须原样交付。余量不足时仍可凭已发游标前进。
        if (remaining < result.bytes) positions = []
        pending = undefined
        return result.page
      },
    })
  } catch {
    return
  }
}

// 错用其他调用的游标或句柄不影响本次读取。失效或关闭则释放当前页、宿主和原图。
type Actions = {
  prepare(cursor?: string): object | null | undefined
  deliver(handle: object): SourcePage | null | undefined
}
function readerFor(signal: AbortSignal, lifetime: { closed: boolean }, actions: Actions | undefined): SourceReader {
  let busy = false
  function close() {
    lifetime.closed = true
    actions = undefined
    listener?.[Symbol.dispose]()
    listener = undefined
  }
  let listener: Disposable | undefined = addAbortListener(signal, close)
  function use<T>(action: (active: Actions) => T | null | undefined): T | undefined {
    if (!actions) return
    if (!busy) {
      busy = true
      try {
        const result = action(actions)
        if (result !== undefined && actions) return result ?? undefined
      } finally { busy = false }
    }
    close()
  }
  return { prepare: cursor => use(r => r.prepare(cursor)), deliver: handle => use(r => r.deliver(handle)), close }
}
