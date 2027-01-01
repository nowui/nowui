import { authorizeCall, waitForHost, type Authorize, type Context, type Ticket } from "./authorization.js"
import type { Call } from "./client.js"
import { authentication } from "./authentication.js"
import { Response } from "./contracts.js"
import { decodeOutput } from "./input.js"
import { data, key, plain } from "./wire.js"

type Scope = Omit<Context, "candidateId">
type Permit = Ticket<Scope>
type Root = Readonly<{
  operationId: string, intent: "loginWithPassword" | "loginWithSms" | "sendLoginCode"
}>
type Action = Readonly<{
  domain: string, environment: string, assembly: string, approvalRevision: string,
  actionId: string, deviceGeneration: string
}>
type Attempt = Readonly<Scope & Action & Root & { attemptId: string }>
type Decision = Readonly<{ attempt: Attempt, state: "accepted" | "committed" | "rejected" | "unknown" }>
type Common = {
  context: Scope, root: Root, authorize: Authorize<Scope>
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
}
// 重启只恢复登记。证明留在宿主，核对方没有登记、发送或写入设备的能力。
type Reader = Pick<Login, "context" | "root" | "current" | "authorizeCheck" | "lookup" | "verified" | "applies"> & {
  action: Action
  hasProof: (attempt: Attempt) => boolean
}
type Application = Common & {
  apply: (ticket: Permit, attempt: Attempt, input: unknown) => Promise<{ attempt: Attempt, body: string }>
}

function identity(context: Scope, root: Root, action: Action) {
  const { providerApplicationId, consumerProjectId, target, buildId } = context
  const { actionId, deviceGeneration, domain, environment, assembly, approvalRevision } = action
  const fields = { operationId: root.operationId, intent: root.intent,
    providerApplicationId, consumerProjectId, target, buildId,
    actionId, deviceGeneration, domain, environment, assembly, approvalRevision }
  if (Object.values(fields).some(value => typeof value !== "string" || !value)) throw new Error()
  return fields
}

const acceptance = Response({ verificationId: authentication.verificationId })

function permission(context: Scope, host: Pick<Login, "authorizeCheck">, attempt: Attempt) {
  return authorizeCall(context, attempt.operationId, ticket => host.authorizeCheck(attempt, ticket))
}

function verifiedState(host: Pick<Login, "verified">, attempt: Attempt, decision: Decision) {
  if (data(decision, "attempt", "decision") !== attempt || host.verified(attempt, decision) !== true) return
  return data(decision, "state", "decision")
}

// 一个受信实例共享登录次序。业务只接触原操作句柄，设备接管和核对均无业务入口。
export function authenticationCalls(context: Scope, bind: (context: Scope, root: Root) => Application | Login) {
  let login: Attempt | undefined
  let application: Attempt | undefined
  // 只交给受信装配。当前代次、原证明与裁决分别核实，已提交仍须确认本机实际生效。
  async function check(host: Reader, attempt: Attempt) {
    try {
      if (!Object.isFrozen(context) || host.context !== context || !Object.isFrozen(host.root) ||
          !["loginWithPassword", "loginWithSms"].includes(host.root.intent)) return "denied"
      plain(attempt, "attempt")
      if (!Object.isFrozen(attempt)) return "denied"
      const fields = identity(context, host.root, host.action)
      key(data(attempt, "attemptId", "attempt"), "attemptId")
      if (Reflect.ownKeys(attempt).length !== Object.keys(fields).length + 1 ||
          Object.entries(fields).some(([name, value]) => data(attempt, name, "attempt") !== value)) return "denied"
      function blocked() {
        if (login || host.current(attempt) !== true) return "stale"
        if (host.hasProof(attempt) !== true) return "reauthenticate"
      }
      const reason = blocked()
      if (reason) return reason
      const access = permission(context, host, attempt)
      if (!access) return "denied"
      const invalid = () => blocked() ?? (access.active() ? undefined : "denied")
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
    if (!Object.isFrozen(context) || !operationId ||
        !["loginWithPassword", "loginWithSms", "sendLoginCode"].includes(intent)) throw new TypeError("认证声明无效")
    const root = Object.freeze({ operationId, intent })
    const host = bind(context, root)
    const required = "apply" in host ? [host.apply] : [
      host.register, host.send, host.authorizeCheck, host.lookup, host.verified, host.adopt, host.applies
    ]
    if ([host.authorize, host.action, host.current, ...required].some(fn => typeof fn !== "function") ||
        host.context !== context || host.root !== root || ("apply" in host) !== (intent === "sendLoginCode")) {
      throw new TypeError("认证宿主与声明不符")
    }
    return async (input, failure) => {
      const access = authorizeCall(context, operationId, host.authorize)
      if (!access) throw failure("FORBIDDEN")
      const { ticket, signal } = access
      let attempt
      try {
        attempt = Object.freeze({ ...identity(context, root, host.action(ticket)), attemptId: crypto.randomUUID() })
      } catch {
        throw failure("EXECUTION_FAILED")
      }
      const active = () => {
        try {
          return (intent === "sendLoginCode" ? application : login) === attempt &&
            access.active() && host.current(attempt) === true && access.active()
        } catch {
          return false
        }
      }
      if ("apply" in host) {
        application = attempt
        if (!active()) throw failure("FORBIDDEN")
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
      if (!active()) throw failure("FORBIDDEN")
      try {
        if (await waitForHost(host.register(ticket, attempt), signal) !== attempt) throw new Error()
      } catch {
        throw failure(active() ? "EXECUTION_FAILED" : "FORBIDDEN")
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
      let proofAccess: typeof access | undefined
      try {
        if (active() && (decision?.attempt !== attempt || decision.state === "unknown")) {
          proofAccess = permission(context, host, attempt)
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
      const current = () => active() && (!proofAccess || proofAccess.active())
      try {
        const valid = proofAccess ? AbortSignal.any([signal, proofAccess.signal]) : signal
        if (current() && await waitForHost(host.adopt(attempt, decision), valid) === true &&
            current() && host.verified(attempt, decision) === true &&
            host.applies(attempt) === true && current()) return
      } catch {
        // 已确认提交不因设备写入或交付失败而改变。
      }
      throw failure("EXECUTION_FAILED", "committed")
    }
  }
  return Object.assign(call, { check })
}
