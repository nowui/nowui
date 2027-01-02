import type { Authorize, Context } from "./authorization.js"
import { operationName } from "./client-declarations.js"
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
// 受信宿主在本次选用和安装代次内，根据已核准的 root.export() 绑定原名，声明位置由宿主核实。
type ApprovedExports = Readonly<{
  selection: Selection, generation: string
  roots: readonly Readonly<Root & { name: string }>[]
}>
export type Installation = SessionHost & Readonly<{
  approved: Selection
  approvedExports?: ApprovedExports
  domain: string, environment: string, assembly: string, approvalRevision: string
  generation: string, signal: AbortSignal
  // 同时核实安装、批准和会话能力。具名交付须从受信侧取回当次核准的原件引用，
  // 仅核准原根时返回 true。撤销须中止本代信号。
  current: (generation: string, approved: Selection, capabilities: SessionHost) => boolean | ApprovedExports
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

function exportRoots(source: ApprovedExports, selected: Selection, generation: string, roots: readonly Root[]) {
  if (!Object.isFrozen(source) || data(source, "selection", "exports") !== selected ||
      data(source, "generation", "exports") !== generation) invalid()
  const entries = data(source, "roots", "exports")
  if (!Array.isArray(entries) || !Object.isFrozen(entries) || entries.length !== roots.length) invalid()
  const remaining = new Map(roots.map(root => [root.operationId, root]))
  const names = new Set<string>()
  return roots.map((_, index) => {
    const entry = data(entries, String(index), "exports")
    plain(entry, "exports")
    const root = remaining.get(key(data(entry, "operationId", "exports"), "operationId"))
    if (!Object.isFrozen(entry) || !root || data(entry, "intent", "exports") !== root.intent) invalid()
    remaining.delete(root.operationId)
    const name = operationName(data(entry, "name", "exports"))
    if (names.has(name)) invalid()
    names.add(name)
    return { ...root, name }
  })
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

  const { approved: approval, approvedExports } = host
  const named = approvedExports === undefined ? undefined : exportRoots(approvedExports, selected, generation, roots)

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
      host.logout === logout && host.approved === approval && host.approvedExports === approvedExports && host.current === current &&
      matches(selected) && matches(approval)
  }
  // 只查本地装配。读取本次参数前先挡住已失效的句柄，不能据此替代宿主核准。
  function attached() {
    try {
      valid = unchanged()
    } catch {
      valid = false
    }
    return valid
  }
  function live() {
    try {
      valid = unchanged() && host.current(generation, approval, capabilities) === (approvedExports ?? true) && unchanged()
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
  return { roots, named, attached, live, authorize, domain, environment, assembly, approvalRevision, generation, sessionCalls }
}
