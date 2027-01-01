import { authorizeCall, waitForHost, type Authorize, type Context, type Ticket } from "./authorization.js"
import { maxBytes, maxResponseItems } from "./json.js"

// 仅供可信宿主在完整分帧、来源与可见范围核验之后使用。位置只能比较是否相同。
type Change<T> = Readonly<{ id: string, revision: bigint, value: T | null }>
type Batch<T> = Readonly<{
  kind: "snapshot" | "page" | "changes"
  at: string
  rows: readonly Change<T>[]
}>
type Input<T> = { kind: "hint" } | (Batch<T> & (
  { kind: "changes", previous: string } | { kind: "snapshot" | "page", previous?: never }
))
type Scope = Readonly<{ purpose: "realtime", context: Context, revision: string, generation: string }>
type Host<T> = {
  authorizeStream: Authorize<Scope>
  // 只交付可连续应用的完整消息。断档、排序或筛选不可合并时返回 null。
  decode(ticket: Ticket<Scope>, bytes: Uint8Array, connection: AbortSignal): Input<T> | null
  // 准备期间不能发布。同步应用整批后返回 true，不能应用时不改变可见内容。
  prepare(ticket: Ticket<Scope>, batch: Batch<T>, signal: AbortSignal): Promise<() => boolean>
  isolate(ticket: Ticket<Scope>): void
  timeoutMs: number
}

function token(value: string) {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && value.isWellFormed()
}

type Stamp = { revision: bigint, removed: boolean }
type Position = {
  at: string, previous: string | undefined, snapshot: string
  stamps: Map<string, Stamp>, identityBytes: number
}
const utf8 = new TextEncoder()

function merge<T>(current: Position | undefined, input: Input<T> | null) {
  if (!input) return
  if (input.kind === "hint") return "refresh"
  const { kind, at, rows, previous } = input
  if (!token(at) || !Array.isArray(rows) || rows.length > maxResponseItems) return
  if (kind === "changes") {
    if (!current || !previous || previous === at) return
    // 宿主核实同一对位置只指向同一批内容，重复交付不再调用消费者。
    if (at === current.at && previous === current.previous) return "duplicate"
    if (previous !== current.at || at === current.snapshot || at === current.previous) return
  } else if (kind === "snapshot") {
    if (current || previous !== undefined) return
  } else if (kind !== "page" || !current || at !== current.snapshot || previous !== undefined) return

  // 只保留身份和修订，删除同样占用预算，不能逐出删除依据后继续并入旧页。
  const stamps = new Map(current?.stamps)
  let identityBytes = current?.identityBytes ?? 0
  const accepted: Change<T>[] = []
  for (const { id, revision, value } of rows) {
    if (!token(id) || value === undefined) return
    if (typeof revision !== "bigint" || revision < 1n || revision > 9223372036854775807n) return
    if (kind !== "changes" && value === null) return
    const seen = stamps.get(id)
    if (seen && kind === "page") {
      if (revision > seen.revision || (revision === seen.revision && seen.removed)) return
      continue
    }
    if (seen && (kind === "snapshot" || revision <= seen.revision)) return
    if (!seen) identityBytes += utf8.encode(id).length
    if (identityBytes > maxBytes) return
    stamps.set(id, { revision, removed: value === null })
    if (stamps.size > maxResponseItems) return
    accepted.push(Object.freeze({ id, revision, value }))
  }
  const position = kind === "page" && current ? { ...current, stamps, identityBytes } :
    { at, previous, snapshot: current?.snapshot ?? at, stamps, identityBytes }
  return { position, batch: Object.freeze({ kind, at, rows: Object.freeze(accepted) }) }
}

// 授权修订、安装代次和流由宿主提供并独立核准。换范围须新建实例。
export function visibleStream<T>(
  context: Context, stream: string, revision: string, generation: string, host: Host<T>
) {
  const { timeoutMs } = host
  if (!token(stream) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) return
  if (!Object.isFrozen(context) || !token(revision) || !token(generation)) return
  if ([host.decode, host.prepare, host.isolate].some(method => typeof method !== "function")) return
  const scope: Scope = Object.freeze({ purpose: "realtime", context, revision, generation })
  const access = authorizeCall(scope, stream, host.authorizeStream)
  if (!access) return
  const { ticket, active, signal } = access
  let current: Position | undefined
  let connection: AbortController | undefined
  let closed = false

  function clear() {
    current = undefined
    connection?.abort()
    try {
      host.isolate(ticket)
    } catch {
      closed = true
      signal.removeEventListener("abort", close)
    }
  }
  function close() {
    if (closed) return
    closed = true
    signal.removeEventListener("abort", close)
    clear()
  }
  function valid() {
    if (!closed && active() && !signal.aborted) return true
    close()
    return false
  }
  signal.addEventListener("abort", close, { once: true })

  function connect() {
    if (!valid()) return
    const previous = connection
    const link = new AbortController()
    connection = link
    previous?.abort()
    const attached = () => !link.signal.aborted && valid() && connection === link && !link.signal.aborted
    let busy = false
    async function receive(bytes: Uint8Array) {
      if (!attached()) return "closed"
      if (busy || !(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > maxBytes) {
        link.abort()
        return "disconnected"
      }
      busy = true
      const deadline = performance.now() + timeoutMs
      const timer = setTimeout(() => link.abort(), timeoutMs)
      try {
        const next = merge(current, host.decode(ticket, bytes, link.signal))
        if (!attached()) return "closed"
        if (!next) {
          clear()
          return "resnapshot"
        }
        if (typeof next === "string") return next
        const commit = await waitForHost(host.prepare(ticket, next.batch, link.signal), link.signal)
        if (!attached()) return "closed"
        if (performance.now() >= deadline) {
          link.abort()
          return "disconnected"
        }
        const applied = commit()
        if (!attached()) return "closed"
        if (applied !== true) {
          clear()
          return "resnapshot"
        }
        current = next.position
        return "applied"
      } catch {
        if (!attached()) return "closed"
        clear()
        return "resnapshot"
      } finally {
        clearTimeout(timer)
        busy = false
      }
    }
    return Object.freeze({
      signal: link.signal, receive, disconnect: () => link.abort(),
      resume: () => attached() ? current?.at : undefined
    })
  }
  return Object.freeze({ connect, close })
}
