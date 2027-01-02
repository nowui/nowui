import { authorizeCall, waitForHost, type Authorize, type Ticket } from "./authorization.js"
import { createClient, type Call } from "./client.js"
import { clientDeclarations } from "./client-declarations.js"
import { authentication } from "./authentication.js"
import { Response } from "./contracts.js"
import { decodeOutput } from "./input.js"
import { data, isText, key, plain } from "./wire.js"
import { installation, type Installation, type Root, type Scope, type Selection } from "./authentication-installation.js"

type Permit = Ticket<Scope>
type Action = Readonly<{
  domain: string, environment: string, assembly: string, approvalRevision: string,
  actionId: string, deviceGeneration: string
}>
type Attempt = Readonly<Scope & Action & Root & { attemptId: string }>
type Decision = Readonly<{ attempt: Attempt, state: "accepted" | "committed" | "rejected" | "unknown" }>
type Common = {
  context: Scope, root: Root, generation: string, authorize: Authorize<Scope>
  // 当前动作由宿主核实来源、页面、用途和代次。申请还须绑定号码修订。
  action: (ticket: Permit) => Action
  current: (attempt: Attempt) => boolean
}
type Login = Common & {
  // 按原动作排他登记，确认持久后才返回同一对象。证明由宿主独立保护。
  register: (ticket: Permit, attempt: Attempt) => Promise<Attempt>
  send: (ticket: Permit, attempt: Attempt, input: unknown) => Promise<Decision>
  authorizeCheck: (attempt: Attempt, ticket: Permit) => ReturnType<Authorize<Scope>>
  lookup: (ticket: Permit, attempt: Attempt) => Promise<Decision>
  // 宿主核实原证明和服务裁决，按尝试与设备代次原子占用一次接管机会。
  verified: (attempt: Attempt, decision: Decision) => boolean
  adopt: (attempt: Attempt, decision: Decision) => Promise<boolean>
  applies: (attempt: Attempt) => boolean
  retained: (attempt: Attempt) => Action
  hasProof: (attempt: Attempt) => boolean
}
type Application = Common & {
  apply: (ticket: Permit, attempt: Attempt, input: unknown) => Promise<{ attempt: Attempt, body: string }>
}

function checkAction(actionId: unknown, deviceGeneration: unknown) {
  if ([actionId, deviceGeneration].some(value => typeof value !== "string" || !/[^\p{White_Space}]/u.test(value))) throw new Error()
}

function identity(context: Scope, root: Root, action: Action) {
  const { providerApplicationId, consumerProjectId, target, buildId } = context
  const { actionId, deviceGeneration, domain, environment, assembly, approvalRevision } = action
  checkAction(actionId, deviceGeneration)
  const fields = { operationId: root.operationId, intent: root.intent,
    providerApplicationId, consumerProjectId, target, buildId,
    actionId, deviceGeneration, domain, environment, assembly, approvalRevision }
  if (Object.values(fields).some(value => typeof value !== "string" || !value)) throw new Error()
  return fields
}

const acceptance = Response({ verificationId: authentication.verificationId })

function verifiedState(host: Pick<Login, "verified">, attempt: Attempt, decision: Decision) {
  if (data(decision, "attempt", "decision") !== attempt || host.verified(attempt, decision) !== true) return
  return data(decision, "state", "decision")
}

// 一个受信实例共享登录次序。业务只接触原操作句柄，设备接管和核对均无业务入口。
type Host = Installation & { bind: (context: Scope, root: Root) => Application | Login }

const inputFields = {
  loginWithPassword: ["userAccount", "password"],
  sendLoginCode: ["phone"],
  loginWithSms: ["verificationId", "code"]
} as const

// 声明和取值沿同一组字段。仅借给本次发送，不能进入登记、核对或普通编解码。
function capture(intent: Root["intent"], input: unknown) {
  plain(input, "input")
  const names = inputFields[intent]
  if (Reflect.ownKeys(input).length !== names.length) throw new TypeError()
  const values: Record<string, string> = {}
  for (const name of names) {
    const value = data(input, name, "input")
    if (!isText(value)) throw new TypeError()
    values[name] = name === "verificationId" ? key(value, name) : value
  }
  return Object.freeze(values)
}

function contract(intent: Root["intent"]) {
  const input = "{ " + inputFields[intent].map(name => "readonly " + name + ": string").join("; ") + " }"
  if (intent === "sendLoginCode") return {
    input,
    output: "{ readonly verificationId: string }",
    error: '{ readonly code: "FORBIDDEN" | "EXECUTION_FAILED" }'
  }
  return {
    input,
    output: "void",
    error: '{ readonly code: "FORBIDDEN" | "EXECUTION_FAILED" | "COMMIT_UNKNOWN"; readonly outcome?: never } | { readonly code: "EXECUTION_FAILED"; readonly outcome: "committed" }'
  }
}

export function authenticationCalls(selected: Selection, host: Host) {
  const { context } = selected
  const installed = installation(selected, host)
  const hosts = new Map<string, Application | Login>()
  for (const root of installed.roots) {
    const { operationId, intent } = root
    if (!installed.live()) throw new TypeError("认证装配已失效")
    const bound = Object.freeze({ ...host.bind(context, root) })
    const required = "apply" in bound ? [bound.apply] : [
      bound.register, bound.send, bound.authorizeCheck, bound.lookup, bound.verified,
      bound.adopt, bound.applies, bound.retained, bound.hasProof
    ]
    if ([bound.authorize, bound.action, bound.current, ...required].some(fn => typeof fn !== "function") ||
        bound.context !== context || bound.root !== root || bound.generation !== installed.generation ||
        ("apply" in bound) !== (intent === "sendLoginCode")) throw new TypeError("认证宿主与声明不符")
    hosts.set(operationId, bound)
  }
  if (!installed.live()) throw new TypeError("认证装配已失效")

  function fields(root: Root, action: Action) {
    const values = identity(context, root, action)
    if (values.domain !== installed.domain || values.environment !== installed.environment ||
        values.assembly !== installed.assembly || values.approvalRevision !== installed.approvalRevision) throw new Error()
    return values
  }

  function permission(host: Login, attempt: Attempt) {
    if (!installed.live() || host.hasProof(attempt) !== true) return
    const authorize = installed.authorize(ticket => host.authorizeCheck(attempt, ticket))
    return authorizeCall(context, attempt.operationId, authorize)
  }

  let login: Attempt | undefined
  let application: Attempt | undefined
  let registering: AbortController | undefined
  // 只交给受信装配。当前代次、原证明与裁决分别核实，已提交仍须确认本机实际生效。
  async function check(attempt: Attempt) {
    try {
      if (!installed.live()) return "denied"
      plain(attempt, "attempt")
      if (!Object.isFrozen(attempt)) return "denied"
      const rootId = key(data(attempt, "operationId", "attempt"), "operationId")
      const bound = hosts.get(rootId)
      if (!bound || "apply" in bound) return "denied"
      const host = bound
      key(data(attempt, "attemptId", "attempt"), "attemptId")
      checkAction(data(attempt, "actionId", "attempt"), data(attempt, "deviceGeneration", "attempt"))
      const expected = fields(host.root, host.retained(attempt))
      if (Reflect.ownKeys(attempt).length !== Object.keys(expected).length + 1 ||
          Object.entries(expected).some(([name, value]) => data(attempt, name, "attempt") !== value)) return "denied"
      function blocked() {
        if (!installed.live()) return "denied"
        if (login || host.current(attempt) !== true) return "stale"
        if (host.hasProof(attempt) !== true) return "reauthenticate"
      }
      const reason = blocked()
      if (reason) return reason
      const access = permission(host, attempt)
      if (!access) return "denied"
      const invalid = () => {
        const reason = blocked()
        if (reason) return reason
        if (!access.active()) return "denied"
        if (login) return "stale"
      }
      const beforeLookup = invalid()
      if (beforeLookup) return beforeLookup
      let state
      try {
        const reply = await waitForHost(host.lookup(access.ticket, attempt), access.signal)
        const stop = invalid()
        if (stop) return stop
        state = verifiedState(host, attempt, reply)
      } catch {
        return invalid() ?? "unknown"
      }
      const afterVerification = invalid()
      if (afterVerification) return afterVerification
      if (state === "accepted" || state === "rejected") return state
      if (state !== "committed") return "unknown"
      let applied = false
      try {
        applied = host.applies(attempt) === true
      } catch {
        // 无法确认设备状态时，只保留已核实的服务提交。
      }
      return invalid() ?? (applied ? "adopted" : "committed")
    } catch {
      return "denied"
    }
  }

  function call({ operationId, intent }: Root): Call {
    const host = hosts.get(operationId)
    if (!host || host.root.intent !== intent || !installed.live()) throw new TypeError("认证声明无效")
    const root = host.root
    const authorize = installed.authorize(host.authorize)
    return async (input, failure) => {
      // 核准期间宿主可能同步发起新动作。只允许通过核准的动作占位。
      const priorLogin = login, priorApplication = application
      const unchanged = () => login === priorLogin && application === priorApplication
      if (!installed.attached()) throw failure("FORBIDDEN")
      try {
        input = capture(intent, input)
      } catch {
        throw failure("EXECUTION_FAILED")
      }
      const access = authorizeCall(context, operationId, authorize)
      if (!access || !unchanged()) throw failure("FORBIDDEN")
      const { ticket, signal } = access
      let attempt: Attempt
      try {
        attempt = Object.freeze({ ...fields(root, host.action(ticket)), attemptId: crypto.randomUUID() })
      } catch {
        throw failure("EXECUTION_FAILED")
      }
      let proofAccess: typeof access | undefined
      const owns = () => (intent === "sendLoginCode" ? application : login) === attempt
      const active = (current = owns) => {
        try {
          return current() && access.active() && host.current(attempt) === true && access.active() &&
            (!proofAccess || proofAccess.active()) && !signal.aborted && current()
        } catch {
          return false
        }
      }
      if (!active(unchanged)) throw failure("FORBIDDEN")
      if ("apply" in host) {
        application = attempt
        try {
          const pending = host.apply(ticket, attempt, input)
          input = undefined
          const reply = await waitForHost(pending, signal)
          if (reply.attempt !== attempt || !active()) throw new Error()
          const value = decodeOutput(acceptance, reply.body)
          if (active()) return value
        } catch {
          // 申请失败不重发，也不暴露内部原因。
        }
        throw failure(active() ? "EXECUTION_FAILED" : "FORBIDDEN")
      }

      application = undefined
      login = attempt
      // 只结束旧登记的本地等待，释放未发送的输入。已经发送的尝试仍按原证明裁决。
      registering?.abort()
      const registration = new AbortController()
      registering = registration
      try {
        const valid = AbortSignal.any([signal, registration.signal])
        if (await waitForHost(host.register(ticket, attempt), valid) !== attempt) throw new Error()
      } catch {
        input = undefined
        throw failure(active() ? "EXECUTION_FAILED" : "FORBIDDEN")
      } finally {
        if (registering === registration) registering = undefined
      }
      if (!active()) throw failure("FORBIDDEN")
      let decision
      try {
        const pending = host.send(ticket, attempt, input)
        input = undefined
        decision = await waitForHost(pending, signal)
      } catch {
        input = undefined
      }
      let state
      try {
        if (active() && (decision?.attempt !== attempt || decision.state === "unknown")) {
          proofAccess = permission(host, attempt)
          if (!proofAccess || !active()) throw new Error()
          const valid = AbortSignal.any([signal, proofAccess.signal])
          decision = await waitForHost(host.lookup(proofAccess.ticket, attempt), valid)
          if (!proofAccess.active()) throw new Error()
        }
        if (!decision) throw new Error()
        state = verifiedState(host, attempt, decision)
      } catch {
        throw failure("COMMIT_UNKNOWN")
      }
      if (state === "rejected") throw failure("FORBIDDEN")
      if (state !== "committed") throw failure("COMMIT_UNKNOWN")
      try {
        const valid = proofAccess ? AbortSignal.any([signal, proofAccess.signal]) : signal
        if (active() && await waitForHost(host.adopt(attempt, decision), valid) === true &&
            active() && host.verified(attempt, decision) === true &&
            active() && host.applies(attempt) === true && active()) return
      } catch {
        // 已确认提交不因设备写入或交付失败而改变。
      }
      throw failure("EXECUTION_FAILED", "committed")
    }
  }

  // 同一装配只创建一组句柄。只向页面交 api，原证明核对、会话与退出仍由宿主持有。
  function bind(roots: NonNullable<typeof installed.named>) {
    const { operation, request, isApiError } = createClient()
    const handles: Record<string, object> = Object.create(null)
    const contracts = roots.map(root => {
      handles[root.name] = operation(call(root))
      return { name: root.name, ...contract(root.intent) }
    })
    const api = Object.freeze(Object.assign(handles, { request, isApiError }))
    return Object.freeze({ api, declaration: clientDeclarations(contracts) })
  }
  const bound = installed.named && bind(installed.named)
  function client() {
    if (!bound || !installed.live()) throw new TypeError("认证导出与本次装配不符")
    return bound
  }
  return Object.assign(call, { client, check, ...installed.sessionCalls })
}
