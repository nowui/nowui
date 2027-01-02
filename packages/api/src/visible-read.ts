import type { Authorize, Context, Ticket } from "./authorization.js"
import { readBody } from "./body.js"
import { checkSize, maxBytes } from "./json.js"

type Generation = Readonly<{ signal: AbortSignal }>
type Page = Readonly<{ instance: AbortSignal, display: AbortSignal, record: AbortSignal }>
type Owner = Readonly<{
  context: Context, operationId: string
  session: Generation, permission: Generation, window: Readonly<{ current(): unknown }>, page: Page
}>
type Sharing = Readonly<{ allowed: true, scope: object, organization: string, freshness: Generation }>
type Host = {
  // 原查询授权另核本次操作、安装与发起者，返回在动作开始时绑定的同一作用域。
  authorize(ticket: Ticket): ReturnType<Authorize> & {
    owner: Owner, kind: "query", requiresSession: true
    /** @internal 原票已核准的范围与新鲜度。scope 是同一任职、资源和用途的冻结引用。 */
    sharing?: Sharing
  }
  // 按发起任务绑定原窗口与任职、资源权限。复核时返回同一冻结引用，不能改取前台窗口。
  owner(ticket: Ticket): Owner | undefined
  // 只认已实际接管的代次。换代未决返回 undefined，退出或撤销时同步中止原资格。
  confirmedSession(): Generation | undefined
  send(ticket: Ticket, body: string, owner: Owner, signal: AbortSignal): Promise<Response>
}

function denied(): never {
  throw new Error("页面读取资格失效")
}

// 冻结对象上的访问器仍可能改指后继。缺少稳定的同版依据时沿用单次发送。
function fixed(value: object, ...keys: string[]) {
  return !!value && typeof value === "object" && Object.isFrozen(value) &&
    keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, "value"))
}

function sharingOf(context: Context, source: Owner, proof?: Sharing) {
  if (!proof || !fixed(proof, "allowed", "scope", "organization", "freshness") ||
      proof.allowed !== true || !fixed(proof.scope) || !fixed(proof.freshness, "signal") ||
      !(proof.freshness.signal instanceof AbortSignal) ||
      !fixed(source, "context", "operationId", "session", "permission") ||
      !fixed(source.session, "signal") || !fixed(source.permission, "signal") ||
      !fixed(context, "providerApplicationId", "consumerProjectId", "target", "buildId", "candidateId")) return
  if ([context.providerApplicationId, context.consumerProjectId, context.target, context.buildId, context.candidateId,
    source.operationId, proof.organization].every(value => typeof value === "string" && value.length > 0)) return proof
}

type Reply = { status: number, text: string }
type Reader = { current(): boolean, finish(reply?: Reply): void }
type Flight = {
  session: Generation, permission: Generation, operationId: string, body: string, proof: Sharing
  stop: AbortController, readers: Set<Reader>
}

// 每次宿主装配独立。最多保留八次传输，每次最多八个仍在等待的使用者，不排队或缓存。
function inFlight(send: Host["send"]) {
  const live = new Set<Flight>()
  let busy = 0

  async function run(flight: Flight, ticket: Ticket, source: Owner) {
    const { readers, stop, body } = flight
    let reply: Reply | undefined, draining: Promise<void> | undefined
    function active() {
      for (const reader of [...readers]) if (!reader.current()) reader.finish()
      return !stop.signal.aborted && readers.size > 0
    }
    try {
      // 物理传输只听本次共用信号。第一张票离开后，其他原票仍须逐次核实。
      const response = await send(ticket, body, source, stop.signal)
      const text = await readBody(response, maxBytes, value => value, {
        signal: stop.signal, active, drain(done) { draining = done }
      })
      if (typeof text === "string") reply = { status: response.status, text }
    } catch {
      // 交给原查询入口区分失去资格和执行失败。
    } finally {
      live.delete(flight)
      for (const reader of readers) reader.finish(reply)
      if (draining) await draining
      busy--
    }
  }

  return function join(ticket: Ticket, body: string, source: Owner, proof: Sharing,
    signal: AbortSignal, current: () => boolean) {
    checkSize(body)
    const { session, permission, operationId } = source
    const found = [...live].find(f => f.session === session && f.permission === permission &&
      f.operationId === operationId && f.body === body && f.proof.scope === proof.scope &&
      f.proof.organization === proof.organization && f.proof.freshness === proof.freshness)
    if (found ? found.readers.size >= 8 : busy >= 8) throw new Error("查询在途超限")
    const flight = found ?? { session, permission, operationId, body, proof,
      stop: new AbortController(), readers: new Set<Reader>() }
    const result = Promise.withResolvers<Reply>()
    const reader = { current, finish }
    function leave() { finish() }
    function finish(reply?: Reply) {
      if (!flight.readers.delete(reader)) return
      signal.removeEventListener("abort", leave)
      if (!flight.readers.size && live.delete(flight)) flight.stop.abort()
      if (reply && current()) result.resolve(reply)
      else result.reject()
    }
    flight.readers.add(reader)
    signal.addEventListener("abort", leave, { once: true })
    if (!found) {
      busy++
      live.add(flight)
      void run(flight, ticket, source)
    }
    // 原文只读一次。每人独立读流，继续走原查询的 JSON、状态码及字段检查。
    return result.promise.then(({ status, text }) => new Response(text, { status }))
  }
}

// 仅供已核准的会话查询宿主使用。由原查询入口核对编码、等待、分块读取和交付。
// 宿主更换作用域时须中止旧信号。页面在异步恢复后仍须按原任务复核采纳资格。
export function visibleRead(context: Context, host: Host) {
  const { authorize, owner, confirmedSession, send } = host
  if (!context || !Object.isFrozen(context) || [authorize, owner, confirmedSession, send].some(fn => typeof fn !== "function")) {
    throw new TypeError("缺少页面读取宿主")
  }

  const pending = new WeakMap<Ticket, ((body: string) => Promise<Response>) | undefined>()
  const join = inFlight(send)
  function grant(ticket: Ticket) {
    if (ticket.context !== context || !Object.isFrozen(ticket) || pending.has(ticket)) denied()
    pending.set(ticket, undefined)
    const source = owner(ticket)
    if (!source || !Object.isFrozen(source) || source.context !== context || source.operationId !== ticket.operationId) denied()
    const { session, permission, window, page } = source
    if (!session || !permission || !window || !page || !Object.isFrozen(session) || !Object.isFrozen(permission) ||
        !Object.isFrozen(window) || !Object.isFrozen(page) || window.current() !== page || confirmedSession() !== session) denied()
    const signals = [session.signal, permission.signal, page.instance, page.display, page.record]
    if (signals.some(s => !(s instanceof AbortSignal) || s.aborted)) denied()

    const access = authorize(ticket)
    if (access.ticket !== ticket || access.owner !== source || access.kind !== "query" ||
        access.requiresSession !== true || !(access.signal instanceof AbortSignal)) denied()
    const proof = sharingOf(context, source, Object.getOwnPropertyDescriptor(access, "sharing")?.value)
    if (proof) signals.push(proof.freshness.signal)
    const signal = AbortSignal.any([access.signal, ...signals])
    let valid = true
    function current(): boolean {
      if (!valid || signal.aborted) return false
      valid = false
      try {
        valid = access.current() === true && access.owner === source && owner(ticket) === source &&
          window.current() === page && confirmedSession() === session && !signal.aborted
      } catch { /* 此票失效，不影响同次传输的其他使用者。 */ }
      return valid
    }

    pending.set(ticket, body => {
      if (!current()) denied()
      if (proof) return join(ticket, body, source, proof, signal, current)
      return send(ticket, body, source, signal)
    })
    return { ticket, signal, current }
  }

  return {
    authorize: grant,
    send(ticket: Ticket, body: string) {
      const dispatch = pending.get(ticket)
      if (!dispatch) denied()
      pending.set(ticket, undefined)
      return dispatch(body)
    }
  }
}
