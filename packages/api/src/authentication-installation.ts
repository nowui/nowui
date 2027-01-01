import type { Authorize, Context } from "./authorization.js"
import { sessions, type SessionHost } from "./authentication-session.js"
import { key } from "./wire.js"

export type Scope = Omit<Context, "candidateId">
export type Root = Readonly<{
  operationId: string, intent: "loginWithPassword" | "loginWithSms" | "sendLoginCode"
}>
// 由受信装配从已验真的同版集合提取。此处不从操作名、输入形状或公开访问声明推断批准。
export type Selection = Readonly<{
  context: Scope
  source: Readonly<{ moduleId: string, modelId: string, accountFieldId: string, phoneFieldId: string }>
  roots: readonly Root[]
}>
export type Installation = SessionHost & Readonly<{
  approved: Selection
  domain: string, environment: string, assembly: string, approvalRevision: string
  generation: string, signal: AbortSignal
  // 同时核实安装文件、批准修订、来源及绑定的会话能力。撤销须中止本代信号。
  current: (generation: string, approved: Selection, capabilities: SessionHost) => boolean
}>

function invalid(): never {
  throw new TypeError("认证装配与批准不符")
}

function validate({ context, source, roots }: Selection) {
  if (!Array.isArray(roots) || roots.length !== 3) invalid()
  const { providerApplicationId, consumerProjectId, target, buildId } = context
  const { moduleId, modelId, accountFieldId, phoneFieldId } = source
  const ids = [providerApplicationId, consumerProjectId, moduleId, modelId, accountFieldId, phoneFieldId]
  for (const intent of ["loginWithPassword", "sendLoginCode", "loginWithSms"]) {
    const root = roots.find(item => item.intent === intent)
    if (!root) invalid()
    ids.push(root.operationId)
  }
  if (new Set(ids).size !== ids.length || ids.some(id => key(id, "id") === "00000000-0000-0000-0000-000000000000") ||
      !["web", "app"].includes(target) || typeof buildId !== "string" || !/^[0-9a-f]{64}$/.test(buildId)) invalid()
}

export function installation(selected: Selection, host: Installation) {
  const { generation, signal, domain, environment, assembly, approvalRevision, session, renew, logout, current } = host
  const { currentSession, successor } = host
  const capabilities = Object.freeze({ currentSession, session, renew, successor, logout })
  const roots = selected.roots.map(({ operationId, intent }) => Object.freeze({ operationId, intent }))
  const { context } = selected
  const source = { ...selected.source }
  validate({ context, source, roots })
  const approval = host.approved
  if (!Object.isFrozen(selected.context) ||
      !(signal instanceof AbortSignal) || [...Object.values(capabilities), current].some(fn => typeof fn !== "function") ||
      [generation, domain, environment, assembly, approvalRevision].some(value => typeof value !== "string" || !value)) invalid()

  // 原批准由宿主提供。撤销、换代或原地改写都只允许重新装配。
  function unchanged() {
    const actual = approval.context
    const origin = approval.source
    return actual.providerApplicationId === context.providerApplicationId &&
      actual.consumerProjectId === context.consumerProjectId && actual.target === context.target &&
      actual.buildId === context.buildId && origin.moduleId === source.moduleId && origin.modelId === source.modelId &&
      origin.accountFieldId === source.accountFieldId && origin.phoneFieldId === source.phoneFieldId &&
      Array.isArray(approval.roots) && approval.roots.length === roots.length &&
      roots.every(root => approval.roots.some(item =>
        item.operationId === root.operationId && item.intent === root.intent))
  }
  const stopped = new AbortController()
  const lifetime = AbortSignal.any([signal, stopped.signal])
  let valid = true
  function live() {
    try {
      valid = valid && !lifetime.aborted && host.generation === generation && host.signal === signal &&
        host.domain === domain && host.environment === environment && host.assembly === assembly &&
        host.approvalRevision === approvalRevision && host.session === session && host.renew === renew &&
        host.currentSession === currentSession && host.successor === successor &&
        host.logout === logout && host.approved === approval && host.current === current &&
        unchanged() && host.current(generation, approval, capabilities) === true && !lifetime.aborted
    } catch {
      valid = false
    }
    return valid
  }
  if (!live()) invalid()

  function authorize(grant: Authorize<Scope>): Authorize<Scope> {
    return ticket => {
      if (!live()) invalid()
      const access = grant(ticket)
      return { ticket: access.ticket, signal: AbortSignal.any([lifetime, access.signal]),
        current: () => live() && access.current() === true }
    }
  }
  const sessionCalls = sessions(capabilities, live, lifetime, () => stopped.abort())
  return { roots, live, authorize, domain, environment, assembly, approvalRevision, generation, sessionCalls }
}
