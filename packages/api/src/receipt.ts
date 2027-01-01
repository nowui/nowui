import { authorizeCall, waitForHost, type Authorize, type Context, type Ticket } from "./authorization.js"
import type { Call } from "./client.js"
import { prepareSubmission, type Batch, type Encoders } from "./submit.js"
import { data, key, plain } from "./wire.js"

// 仅在内部装配。核对类型不随用户、端、构建或原键变化。
type ReceiptType = Readonly<{ providerApplicationId: string, operationId: string }>
type Update = {
  kind: "command", operationId: string, recovery: "receipt",
  input: Batch & { kind: "batchUpdate" }, output: { kind: "void" }
}
type History = Readonly<{
  domain: string, subject: string, appointment: string, scope: string, revision: string,
  actionId: string, normalization: string
}>
type Registration = Readonly<Context & History & { operationId: string, intentId: string, digest: string }>
type State = "committed" | "accepted" | "terminated" | "sealed" | "missing" | "unknown"

// 宿主核实服务证明与完整登记相符后才可回传原对象。终态须独立留存，迟到也不覆盖旧终态。
type Proof = Readonly<{ record: Registration, state: State, retained: boolean }>
type Authority = {
  authorizeCheck: (type: ReceiptType, ticket: Ticket) => ReturnType<Authorize>
  // 当前会话须独立获准访问本次动作的原任职、资源范围及历史修订。
  history: (ticket: Ticket) => History
}
type Reader = Authority & {
  restore: (ticket: Ticket) => Promise<Registration | undefined>
  lookup: (ticket: Ticket, record: Registration) => Promise<Proof>
}
// 宿主在登记与提交时均核对两张票据属于当前同一主体、任职和范围。
type Pair = Readonly<{ write: Ticket, check: Ticket }>
type Writer = Authority & {
  authorize: Authorize
  digest: (ticket: Ticket, body: string) => Promise<string>
  // 以原动作排他登记。首次持久确认才返回原对象，既有登记不再提交。
  register: (tickets: Pair, record: Registration) => Promise<Registration | "existing">
  submit: (tickets: Pair, record: Registration, body: string) => Promise<Proof>
}

function receiptType(context: Context, command: Update) {
  if (!Object.isFrozen(context) || !context.providerApplicationId || !context.consumerProjectId ||
      !context.buildId || !context.candidateId || !["web", "app"].includes(context.target) ||
      !command.operationId || command.kind !== "command" || command.recovery !== "receipt" ||
      "authentication" in command || command.input.kind !== "batchUpdate" || command.output.kind !== "void") {
    throw new TypeError("只支持声明回执的无输出集合更新")
  }
  return Object.freeze({ providerApplicationId: context.providerApplicationId, operationId: command.operationId })
}

function binding(context: Context, type: ReceiptType, host: Authority) {
  const access = authorizeCall(context, type.operationId, ticket => host.authorizeCheck(type, ticket))
  if (!access) return
  try {
    const { domain, subject, appointment, scope, revision, actionId, normalization } = host.history(access.ticket)
    const { providerApplicationId, consumerProjectId, target, buildId, candidateId } = context
    const owner = { providerApplicationId, consumerProjectId, target, buildId, candidateId,
      operationId: type.operationId, domain, subject, appointment, scope,
      revision, actionId, normalization }
    if (Object.values(owner).some(value => typeof value !== "string" || !value) || !access.active()) return
    return { ...access, owner }
  } catch {
    return
  }
}

function confirmed(proof: Proof, record: Registration) {
  plain(proof, "proof")
  if (data(proof, "record", "proof") !== record) return "unknown"
  const state = data(proof, "state", "proof")
  const retained = Object.getOwnPropertyDescriptor(proof, "retained")?.value === true
  switch (state) {
    case "accepted": return "accepted"
    case "terminated":
    case "sealed": return retained ? state : "unknown"
    case "committed": return retained ? "committed" : "commitNotStored"
    default: return "unknown"
  }
}

// 仅用于原命令的首次调用。登记和提交同时需要命令资格与独立核对资格。
export function receiptUpdate(context: Context, command: Update, host: Writer, encoders: Encoders = {}): Call {
  const type = receiptType(context, command)
  if ([host.authorize, host.authorizeCheck, host.history, host.digest, host.register, host.submit]
    .some(method => typeof method !== "function")) throw new TypeError("缺少可信回执宿主")
  return async (input, failure) => {
    const check = binding(context, type, host)
    if (!check) throw failure("FORBIDDEN")
    const write = authorizeCall(context, type.operationId, host.authorize)
    if (!write) throw failure("FORBIDDEN")
    const active = () => check.active() && write.active()
    const tickets = Object.freeze({ write: write.ticket, check: check.ticket })
    if (!active()) throw failure("FORBIDDEN")
    const signal = AbortSignal.any([write.signal, check.signal])
    const { intent } = prepareSubmission(context, command, input, encoders, active, failure)
    let record, saved
    try {
      const digest = await waitForHost(host.digest(write.ticket, intent.body), signal)
      if (!active() || typeof digest !== "string" || !digest) throw new Error()
      record = Object.freeze({ ...check.owner, intentId: intent.intentId, digest })
      saved = await waitForHost(host.register(tickets, record), signal)
    } catch {
      throw failure(active() ? "EXECUTION_FAILED" : "FORBIDDEN")
    }
    if (!active()) throw failure("FORBIDDEN")
    if (saved === "existing") throw failure("COMMIT_UNKNOWN")
    if (saved !== record) throw failure("EXECUTION_FAILED")
    let state
    try {
      state = confirmed(await waitForHost(host.submit(tickets, record, intent.body), signal), record)
    } catch {
      throw failure("COMMIT_UNKNOWN")
    }
    if (state === "commitNotStored" || (state === "committed" && !active())) {
      throw failure("EXECUTION_FAILED", "committed")
    }
    if (state !== "committed") throw failure("COMMIT_UNKNOWN")
  }
}

// 由框架恢复原动作。核对宿主没有登记、分配新键、编码输入或发送命令的能力。
export function receiptCheck(context: Context, command: Update, host: Reader) {
  const type = receiptType(context, command)
  if ([host.authorizeCheck, host.history, host.restore, host.lookup]
    .some(method => typeof method !== "function")) throw new TypeError("缺少原键核对宿主")
  return async () => {
    const access = binding(context, type, host)
    if (!access) return "denied"
    const { ticket, signal, owner, active } = access
    try {
      const record = await waitForHost(host.restore(ticket), signal)
      if (!active()) return "denied"
      if (!record || !Object.isFrozen(record)) return "unknown"
      plain(record, "record")
      if (Reflect.ownKeys(record).length !== Object.keys(owner).length + 2) return "unknown"
      const digest = data(record, "digest", "record")
      if (typeof digest !== "string" || !digest) return "unknown"
      key(data(record, "intentId", "record"), "intentId")
      for (const field of Object.keys(owner) as (keyof typeof owner)[]) {
        if (data(record, field, "record") !== owner[field]) {
          return field === "buildId" || field === "candidateId" || field === "normalization" ? "incompatible" : "denied"
        }
      }
      if (!active()) return "denied"
      const proof = await waitForHost(host.lookup(ticket, record), signal)
      const state = confirmed(proof, record)
      return active() ? state : "denied"
    } catch {
      return active() ? "unknown" : "denied"
    }
  }
}
