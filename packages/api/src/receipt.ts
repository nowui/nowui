import { authorizeCall, waitForHost, type Authorize, type Context, type Ticket } from "./authorization.js"
import type { Call } from "./client.js"
import { prepareSubmission, type Batch, type Encoders } from "./submit.js"
import { commandErrors } from "./error-codes.js"
import { data, key, plain } from "./wire.js"

// 仅在内部装配。核对类型不随用户、端、构建或原键变化。
export type ReceiptType = Readonly<{ providerApplicationId: string, operationId: string }>
export type Update = {
  kind: "command", operationId: string, recovery: "receipt", errors: readonly string[],
  input: Batch & { kind: "batchUpdate" }, output: { kind: "void" }
}
export type ServiceHistory = Readonly<{
  domain: string, environment: string, targetDigest: string, epoch: string, normalization: 1
}>
export type Installation = Readonly<{ context: Context, command: Update, service: ServiceHistory }>
type History = ServiceHistory & Readonly<{
  subject: string, appointment: string, scope: string, revision: string,
  actionId: string
}>
type Registration = Readonly<Context & History & { operationId: string, intentId: string, digest: string }>
type State = "committed" | "accepted" | "started" | "terminated" | "sealed" | "missing" | "unknown"

// 宿主核实服务证明与完整登记相符后才可回传原对象。终态须独立留存，迟到也不覆盖旧终态。
type Proof = Readonly<{ record: Registration, state: State, retained: boolean, code?: string }>
type Authority = {
  authorizeCheck: (type: ReceiptType, ticket: Ticket) => ReturnType<Authorize>
  // 当前会话须独立获准访问本次动作的原任职、资源范围及历史修订。
  history: (ticket: Ticket) => History
}
type Reader = Authority & {
  // 封存不属于普通核对五态，须重新核验受限资格与独立持久结论。
  confirmSeal?: (ticket: Ticket, record: Registration, proof: Proof) => boolean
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

export function validHistory(history: ServiceHistory) {
  return history.normalization === 1 && typeof history.domain === "string" && !!history.domain &&
    typeof history.environment === "string" && !!history.environment &&
    typeof history.targetDigest === "string" && /^[0-9a-f]{64}$/.test(history.targetDigest) &&
    typeof history.epoch === "string" && history.epoch !== "00000000-0000-0000-0000-000000000000" &&
    key(history.epoch, "epoch") === history.epoch
}

function binding({ context, service }: Installation, type: ReceiptType, host: Authority) {
  const access = authorizeCall(context, type.operationId, ticket => host.authorizeCheck(type, ticket))
  if (!access) return
  try {
    const history = host.history(access.ticket)
    if (!validHistory(history) || history.domain !== service.domain || history.environment !== service.environment ||
        history.targetDigest !== service.targetDigest || history.epoch !== service.epoch ||
        history.normalization !== service.normalization) return
    const { domain, environment, targetDigest, epoch, normalization, subject, appointment, scope, revision, actionId } = history
    const { providerApplicationId, consumerProjectId, target, buildId, candidateId } = context
    const owner = { providerApplicationId, consumerProjectId, target, buildId, candidateId,
      operationId: type.operationId, domain, environment, targetDigest, epoch, subject, appointment, scope, revision, actionId }
    if (Object.values(owner).some(value => typeof value !== "string" || !value) || !access.active()) return
    return { ...access, owner: { ...owner, normalization } }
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
    case "accepted":
    case "started": return state
    case "terminated":
    case "sealed": return retained ? state : "unknown"
    case "committed": return retained ? "committed" : "commitNotStored"
    default: return "unknown"
  }
}

// 仅用于原命令的首次调用。登记和提交同时需要命令资格与独立核对资格。
export function receiptUpdate(installed: Installation, host: Writer, encoders: Encoders = {}): Call {
  const { context, command } = installed
  const type = receiptType(context, command)
  if ([host.authorize, host.authorizeCheck, host.history, host.digest, host.register, host.submit]
    .some(method => typeof method !== "function")) throw new TypeError("缺少可信回执宿主")
  return async (input, failure) => {
    const check = binding(installed, type, host)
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
    let state, proof
    try {
      proof = await waitForHost(host.submit(tickets, record, intent.body), signal)
      state = confirmed(proof, record)
    } catch {
      throw failure("COMMIT_UNKNOWN")
    }
    if (state === "commitNotStored" || (state === "committed" && !active())) {
      throw failure("EXECUTION_FAILED", "committed")
    }
    if (state === "terminated") {
      if (!active()) throw failure("FORBIDDEN")
      const code = Object.getOwnPropertyDescriptor(proof, "code")?.value
      if (typeof code === "string" && code !== "COMMIT_UNKNOWN" &&
          Object.hasOwn(commandErrors, code) && command.errors.includes(code)) throw failure(code)
      throw failure("EXECUTION_FAILED")
    }
    if (state !== "committed") throw failure("COMMIT_UNKNOWN")
  }
}

// 由框架恢复原动作。核对宿主没有登记、分配新键、编码输入或发送命令的能力。
export function receiptCheck(installed: Installation, host: Reader) {
  const { context, command } = installed
  const type = receiptType(context, command)
  if ([host.authorizeCheck, host.history, host.restore, host.lookup]
    .some(method => typeof method !== "function")) throw new TypeError("缺少原键核对宿主")
  return async () => {
    const access = binding(installed, type, host)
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
          return field === "buildId" || field === "candidateId" || field === "normalization" ||
            field === "targetDigest" || field === "epoch" ? "incompatible" : "denied"
        }
      }
      if (!active()) return "denied"
      const proof = await waitForHost(host.lookup(ticket, record), signal)
      const state = confirmed(proof, record)
      if (!active()) return "denied"
      if (state === "sealed" && host.confirmSeal?.(ticket, record, proof) !== true) return "unknown"
      return active() ? state : "denied"
    } catch {
      return active() ? "unknown" : "denied"
    }
  }
}

type Check = ReturnType<typeof receiptCheck>
type ReceiptHost = Writer & Reader & {
  context: Context, type: ReceiptType, generation: string, service: ServiceHistory
  signal: AbortSignal, current: (generation: string) => boolean
  install: (check: Check) => Check
}

// 每个包实例仅绑定一次。宿主按实际安装文件和私有批准核实代次，不能把旧实例挂到新代次。
export function receipts(context: Context, bind: (context: Context, type: ReceiptType) => ReceiptHost,
  encoders: Encoders = {}) {
  const roots: { live: () => boolean, attach: () => boolean }[] = []
  let generation: string | undefined
  let ready = false
  let closed = false
  function operation(command: Update) {
    if (closed) throw new Error("已完成回执装配")
    const type = receiptType(context, command)
    const host = bind(context, type)
    const { generation: original, signal, service, current } = host
    if (host.context !== context || host.type !== type || !(signal instanceof AbortSignal) ||
        typeof original !== "string" || !original || (generation !== undefined && original !== generation) ||
        !validHistory(service) || typeof host.install !== "function") throw new Error("缺少同版回执装配")
    generation = original
    const installed = { context, command, service: Object.freeze({ ...service }) }
    let valid = true
    function live() {
      try {
        valid = valid && !signal.aborted && host.generation === original && host.signal === signal &&
          current(original) === true && !signal.aborted
      } catch {
        valid = false
      }
      return valid
    }
    const authorizeCheck: Authority["authorizeCheck"] = (root, ticket) => {
      if (!ready || !live()) throw new Error()
      const grant = host.authorizeCheck(root, ticket)
      return { ticket: grant.ticket, signal: AbortSignal.any([signal, grant.signal]),
        current: () => live() && grant.current() === true }
    }
    const { history, restore, lookup, confirmSeal, authorize, digest, register, submit } = host
    const check = receiptCheck(installed, { authorizeCheck, history, restore, lookup, ...(confirmSeal && { confirmSeal }) })
    const update = receiptUpdate(installed, { authorizeCheck, history, authorize, digest, register, submit }, encoders)
    roots.push({ live, attach: () => host.install(check) === check })
    return update
  }
  function activate() {
    if (closed) throw new Error("已完成回执装配")
    closed = true
    if (!roots.length || !roots.every(root => root.live() && root.attach()) ||
        !roots.every(root => root.live())) throw new Error("回执核对未完整装配")
    ready = true
  }
  return { operation, activate }
}
