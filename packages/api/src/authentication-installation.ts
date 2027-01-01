import type { Authorize, Context } from "./authorization.js"
import { sessions, type SessionHost } from "./authentication-session.js"
import { data, key, plain } from "./wire.js"

export type Scope = Omit<Context, "candidateId">
export type Root = Readonly<{
  operationId: string, intent: "loginWithPassword" | "loginWithSms" | "sendLoginCode"
}>
// 由受信装配从已验真的同版集合提取。此处不从操作名、输入形状或公开访问声明推断批准。
export type Selection = Readonly<{
  context: Scope
  source: Readonly<{ moduleId: string, modelId: string } & (
    { accountFieldId: string, phoneFieldId?: string } | { accountFieldId?: never, phoneFieldId: string }
  )>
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
  if (Reflect.ownKeys(context).length !== 4) invalid()
  const methods = new Set(roots.map(root => root.intent))
  const password = methods.has("loginWithPassword")
  const sms = methods.has("loginWithSms")
  if (sms !== methods.has("sendLoginCode") || roots.length !== (password ? 1 : 0) + (sms ? 2 : 0)) invalid()

  const { providerApplicationId, consumerProjectId, target, buildId } = context
  const columns = ["moduleId", "modelId"]
  if (password) columns.push("accountFieldId")
  if (sms) columns.push("phoneFieldId")
  if (Reflect.ownKeys(source).length !== columns.length) invalid()
  const ids = [providerApplicationId, consumerProjectId, ...columns.map(name => data(source, name, "source")),
    ...roots.map(root => root.operationId)]
  if (new Set(ids).size !== ids.length || ids.some(id => key(id, "id") === "00000000-0000-0000-0000-000000000000") ||
      !["web", "app"].includes(target) || typeof buildId !== "string" || !/^[0-9a-f]{64}$/.test(buildId)) invalid()
}

// 未选列必须省略，不能用值相等掩盖多余字段或显式 undefined。
function same(actual: object, expected: object) {
  plain(actual, "selection")
  const fields = Object.entries(expected)
  return Reflect.ownKeys(actual).length === fields.length &&
    fields.every(([name, value]) => data(actual, name, "selection") === value)
}

export function installation(selected: Selection, host: Installation) {
  const { generation, signal, domain, environment, assembly, approvalRevision, session, renew, logout, current } = host
  const { currentSession, successor } = host
  const capabilities = Object.freeze({ currentSession, session, renew, successor, logout })
  const { context, roots: chosen } = selected
  if (!Array.isArray(chosen) || !chosen.length || chosen.length > 3) invalid()
  const roots = Object.freeze(chosen.map(({ operationId, intent }) => Object.freeze({ operationId, intent })))
  const source = { ...selected.source }
  validate({ context, source, roots })
  if (!Object.isFrozen(context) ||
      !(signal instanceof AbortSignal) || [...Object.values(capabilities), current].some(fn => typeof fn !== "function") ||
      [generation, domain, environment, assembly, approvalRevision].some(value => typeof value !== "string" || !/[^\p{White_Space}]/u.test(value))) invalid()

  const approval = host.approved

  // 原批准由宿主提供。撤销、换代或原地改写都只允许重新装配。
  function matches(actual: Selection) {
    return same(actual.context, context) && same(actual.source, source) &&
      Array.isArray(actual.roots) && actual.roots.length === roots.length &&
      Reflect.ownKeys(actual.roots).length === roots.length + 1 &&
      roots.every(root => actual.roots.some(item => same(item, root)))
  }
  const stopped = new AbortController()
  const lifetime = AbortSignal.any([signal, stopped.signal])
  let valid = true
  function unchanged() {
    return valid && !lifetime.aborted && host.generation === generation && host.signal === signal &&
      host.domain === domain && host.environment === environment && host.assembly === assembly &&
      host.approvalRevision === approvalRevision && host.session === session && host.renew === renew &&
      host.currentSession === currentSession && host.successor === successor &&
      host.logout === logout && host.approved === approval && host.current === current &&
      matches(selected) && matches(approval)
  }
  function live() {
    try {
      valid = unchanged() && host.current(generation, approval, capabilities) === true && unchanged()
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
