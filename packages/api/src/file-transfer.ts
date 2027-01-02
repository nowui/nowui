import { authorizeCall, waitForHost, type Authorize, type Context, type Ticket } from "./authorization.js"
import { pauseEmptyRead } from "./body.js"
import { integer } from "./wire.js"

type FileVersion = Readonly<{
  file: string, binding: string, version: string, length: number, digest: string
}>
type Block = Readonly<{ start: number, end: number, digest: string }>
type Read = { purpose: "download" | "preview", range: Block | null }
type Write = { purpose: "upload" | "inspectUpload", upload: string, part: number | null, range: Block | null }
type Scope = Readonly<{ context: Context, source: FileVersion } & (Read | Write)>
type Limits = Readonly<{
  blockBytes: number, totalBytes: number, calls: number, slots: number, inFlightBytes: number, timeoutMs: number
}>
type Transfer = { authorizeFile: Authorize<Scope> }
type Proof = { ticket: Ticket<Scope>, actual: FileVersion }
type Reader = Transfer & {
  read(ticket: Ticket<Scope>, stop: AbortSignal): Promise<Proof & { response: Response }>
}

function requireValue(ok: boolean): asserts ok {
  if (!ok) throw new TypeError("文件合同不符")
}

function token(value: string) {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && value.isWellFormed()
}

function digest(value: string) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}

async function matches(bytes: Uint8Array<ArrayBuffer>, expected: string) {
  const value = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(value), b => b.toString(16).padStart(2, "0")).join("") === expected
}

function block(input: Block, length: number) {
  const { start, end, digest: hash } = input
  integer(start, "start", 0, length - 1)
  integer(end, "end", start, length - 1)
  requireValue(digest(hash))
  return Object.freeze({ start, end, digest: hash })
}

// 宿主必须按真实对象取回版本和完整性依据。不能从 URL、ETag 或默认绑定推断。
function verify(ticket: Ticket<Scope>, proof: Proof) {
  const { source } = ticket.context
  const { actual } = proof
  requireValue(proof.ticket === ticket && actual.file === source.file && actual.binding === source.binding &&
    actual.version === source.version && actual.length === source.length && actual.digest === source.digest)
}

function transfer(context: Context, file: FileVersion, limits: Limits, host: Transfer) {
  const { file: ref, binding, version, length, digest: hash } = file
  const source = Object.freeze({ file: ref, binding, version, length, digest: hash })
  requireValue(Object.isFrozen(context) && token(source.file) && token(source.binding) &&
    token(source.version) && digest(source.digest))
  integer(source.length, "length", 0)
  const { blockBytes, totalBytes, calls, slots, inFlightBytes, timeoutMs } = limits
  for (const limit of [blockBytes, totalBytes, inFlightBytes]) integer(limit, "bytes", 0)
  for (const limit of [slots, calls, timeoutMs]) integer(limit, "limit", 1, 2_147_483_647)

  let remaining = totalBytes, available = inFlightBytes, busy = 0, left = calls
  const cancelled = new AbortController()
  async function run<T>(action: Read | Write, size: number,
    work: (ticket: Ticket<Scope>, signal: AbortSignal, check: () => void) => Promise<T>) {
    const access = authorizeCall(Object.freeze({ context, source, ...action }), source.file, host.authorizeFile)
    if (!access || cancelled.signal.aborted) throw new Error("文件用途未获准")
    if (!left || busy >= slots || size > blockBytes || size > remaining || size > available) {
      throw new Error("文件传输超限")
    }
    const { active, ticket } = access
    const timer = new AbortController()
    const signal = AbortSignal.any([access.signal, cancelled.signal, timer.signal])
    const end = performance.now() + timeoutMs
    const stop = setTimeout(() => timer.abort(), timeoutMs)
    function check() {
      requireValue(active() && !signal.aborted && performance.now() < end)
    }
    busy++
    left--
    remaining -= size
    available -= size
    // 取消只结束本次等待。宿主尚未退出的工作仍占用在途预算。
    async function execute() {
      try {
        check()
        return await work(ticket, signal, check)
      } finally {
        busy--
        available += size
      }
    }
    try {
      const value = await waitForHost(execute(), signal)
      check()
      return value
    } catch {
      throw new Error("文件传输未确认")
    } finally {
      clearTimeout(stop)
    }
  }
  return { source, run, cancel: () => cancelled.abort() }
}

export function fileReader(context: Context, file: FileVersion, purpose: Read["purpose"], limits: Limits, host: Reader) {
  requireValue(purpose === "download" || purpose === "preview")
  const { source, run, cancel } = transfer(context, file, limits, host)
  async function read(request?: Block) {
    const range = request === undefined ? null : block(request, source.length)
    const size = range ? range.end - range.start + 1 : source.length
    return run({ purpose, range }, size, async (ticket, signal, check) => {
      const proof = await host.read(ticket, signal)
      const { response } = proof
      const reader = response.body?.getReader()
      requireValue(!!reader)
      // 取消会立即结束挂起的 read，底层清理可能更晚完成。始终等待第一次取消。
      let cleanup: Promise<void> | undefined
      const abort = () => { cleanup ??= reader.cancel().catch(() => {}) }
      signal.addEventListener("abort", abort, { once: true })
      try {
        check()
        verify(ticket, proof)
        const headers = response.headers
        const length = headers.get("content-length")
        requireValue(!response.redirected && (length === null || length === String(size)) &&
          (!headers.has("content-encoding") || headers.get("content-encoding") === "identity"))
        const expected = range ? `bytes ${range.start}-${range.end}/${source.length}` : null
        requireValue(response.status === (range ? 206 : 200) && headers.get("content-range") === expected)
        const bytes = new Uint8Array(size)
        let offset = 0
        let emptyAt = -1
        for (;;) {
          const part = await reader.read()
          check()
          if (part.done) break
          requireValue(part.value instanceof Uint8Array && part.value.length <= size - offset)
          if (part.value.length === 0) {
            if (emptyAt === offset) {
              await pauseEmptyRead(signal)
              check()
            }
            emptyAt = offset
          }
          bytes.set(part.value, offset)
          offset += part.value.length
        }
        requireValue(offset === size && await matches(bytes, range?.digest ?? source.digest))
        return bytes
      } catch (error) {
        abort()
        throw error
      } finally {
        signal.removeEventListener("abort", abort)
        if (cleanup) await cleanup
        reader.releaseLock()
      }
    })
  }
  return Object.freeze({ read, cancel })
}

type UploadLimits = Limits & { readonly maxParts: number }
type Upload = Readonly<{ upload: string, partBytes: number, digests: readonly string[] }>
type Evidence = Proof & { upload: string, part: number | null, digest: string }
type Inspector = Transfer & {
  inspect(ticket: Ticket<Scope>, signal: AbortSignal): Promise<Evidence | null>
}
type Writer = Inspector & {
  // 宿主先持久占用原上传和片号（null 为完成）。旧占用或不明一律不能再次提交。
  reserve(ticket: Ticket<Scope>, signal: AbortSignal): Promise<Ticket<Scope> | null>
  send(ticket: Ticket<Scope>, bytes: Uint8Array | null, signal: AbortSignal): Promise<Evidence | null>
}

function uploadPlan(source: FileVersion, input: Upload, maxParts: number) {
  const { upload, partBytes, digests } = input
  requireValue(token(upload))
  integer(partBytes, "partBytes", 1)
  const count = Math.ceil(source.length / partBytes)
  integer(maxParts, "maxParts", 0)
  requireValue(count <= maxParts && Array.isArray(digests) && digests.length === count)
  const hashes = Array.from({ length: count }, (_, index) => digests[index]!)
  requireValue(hashes.every(digest))
  function action(purpose: Write["purpose"], part: number | null): Write {
    if (part === null) return { purpose, upload, part, range: null }
    integer(part, "part", 0, count - 1)
    const start = part * partBytes
    const end = Math.min(source.length, start + partBytes) - 1
    return { purpose, upload, part, range: block({ start, end, digest: hashes[part]! }, source.length) }
  }
  return { action, count }
}

function inspection(context: Context, file: FileVersion, plan: Upload, limits: UploadLimits, host: Inspector) {
  const { source, run, cancel } = transfer(context, file, limits, host)
  requireValue(typeof host.inspect === "function")
  const { action, count } = uploadPlan(source, plan, limits.maxParts)
  const confirmed = new Set<number | null>()
  function accept(ticket: Ticket<Scope>, item: Write, proof: Evidence | null) {
    if (!proof) return "unknown"
    verify(ticket, proof)
    requireValue(proof.upload === item.upload && proof.part === item.part &&
      proof.digest === (item.range?.digest ?? source.digest))
    confirmed.add(item.part)
    return "confirmed"
  }
  async function inspect(part: number | null) {
    const item = action("inspectUpload", part)
    return run(item, 0, async (ticket, signal, check) => {
      const proof = await host.inspect(ticket, signal)
      check()
      return accept(ticket, item, proof)
    })
  }
  return { run, action, count, confirmed, accept, inspect, cancel }
}

// 重启核对仅需原件和独立读取资格，不能从查询发起上传。
export function fileInspector(context: Context, file: FileVersion, plan: Upload, limits: UploadLimits, host: Inspector) {
  const { inspect, cancel } = inspection(context, file, plan, limits, host)
  return Object.freeze({ inspect, cancel })
}

export function fileUpload(context: Context, file: FileVersion, plan: Upload, limits: UploadLimits, host: Writer) {
  const { run, action, count, confirmed, accept, inspect, cancel } = inspection(context, file, plan, limits, host)
  const pending = new Set<number | null>()
  async function submit(part: number | null, data: Uint8Array | null) {
    const item = action("upload", part)
    const { range } = item
    const size = range ? range.end - range.start + 1 : 0
    requireValue(range ? data instanceof Uint8Array && data.length === size : data === null)
    if (part === null && !confirmed.has(null)) requireValue(confirmed.size === count)
    return run(item, size, async (ticket, signal, check) => {
      const bytes = data && new Uint8Array(data)
      if (bytes && range) requireValue(await matches(bytes, range.digest))
      check()
      if (pending.has(part) || confirmed.has(part) || confirmed.has(null)) return "inspect"
      pending.add(part)
      if (await host.reserve(ticket, signal) !== ticket) return "inspect"
      check()
      let proof
      try {
        proof = await host.send(ticket, bytes, signal)
      } catch {
        return "unknown"
      }
      check()
      return accept(ticket, item, proof)
    })
  }
  return Object.freeze({ submit, inspect, cancel })
}
