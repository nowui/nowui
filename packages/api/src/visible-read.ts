import type { Authorize, Context, Ticket } from "./authorization.js"

type Generation = Readonly<{ signal: AbortSignal }>
type Page = Readonly<{ instance: AbortSignal, display: AbortSignal, record: AbortSignal }>
type Owner = Readonly<{
  context: Context, operationId: string
  session: Generation, permission: Generation, window: Readonly<{ current(): unknown }>, page: Page
}>
type Host = {
  // 原查询授权另核本次操作、安装与发起者，返回在动作开始时绑定的同一作用域。
  authorize(ticket: Ticket): ReturnType<Authorize> & { owner: Owner, kind: "query", requiresSession: true }
  // 按发起任务绑定原窗口与任职、资源权限。复核时返回同一冻结引用，不能改取前台窗口。
  owner(ticket: Ticket): Owner | undefined
  // 只认已实际接管的代次。换代未决返回 undefined，退出或撤销时同步中止原资格。
  confirmedSession(): Generation | undefined
  send(ticket: Ticket, body: string, owner: Owner, signal: AbortSignal): Promise<Response>
}

function denied(): never {
  throw new Error("页面读取资格失效")
}

// 仅供已核准的会话查询宿主使用。由原查询入口核对编码、等待、分块读取和交付。
// 宿主更换作用域时须中止旧信号。页面在异步恢复后仍须按原任务复核采纳资格。
export function visibleRead(context: Context, host: Host) {
  const { authorize, owner, confirmedSession, send } = host
  if (!context || !Object.isFrozen(context) || [authorize, owner, confirmedSession, send].some(fn => typeof fn !== "function")) {
    throw new TypeError("缺少页面读取宿主")
  }

  const pending = new WeakMap<Ticket, ((body: string) => Promise<Response>) | undefined>()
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
    const signal = AbortSignal.any([access.signal, ...signals])
    let valid = true
    function current(): boolean {
      if (!valid || signal.aborted) return false
      valid = false
      valid = access.current() === true && access.owner === source && owner(ticket) === source &&
        window.current() === page && confirmedSession() === session && !signal.aborted
      return valid
    }

    pending.set(ticket, body => {
      if (!current()) denied()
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
