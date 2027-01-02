import { authorizeCall, waitForHost, type Authorize, type Context, type Ticket } from "./authorization.js"
import type { CreateInput, CreateOutput } from "./creation.js"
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
type Creation = typeof import("./creation.js")
type Create = Omit<Update, "input" | "output"> & { input: CreateInput, output: CreateOutput }
type Command = Update | Create
type Capability = Readonly<{ kind: "update" } | { kind: "create", installationId: string, parentKeyId: string }>
export type ServiceHistory = Readonly<{
  domain: string, environment: string, targetDigest: string, epoch: string, normalization: 1, capability: Capability
}>
export type Installation = Readonly<{ context: Context, command: Command, service: ServiceHistory }>
type History = ServiceHistory & Readonly<{
  subject: string, appointment: string | null, scope: string, revision: string,
  actionId: string
}>
type Registration = Readonly<Context & History & { operationId: string, intentId: string, digest: string, parentCount?: number }>
type State = "committed" | "accepted" | "started" | "terminated" | "sealed" | "missing" | "unknown"

// 宿主核实服务证明与完整登记相符后才可回传原对象。终态须独立留存，迟到也不覆盖旧终态。
type Proof = Readonly<{ record: Registration, state: State, retained: boolean, code?: string,
  body?: string, parentKeys?: readonly (readonly [number, string])[] }>
type Authority = {
  // 绑定同一有效路径的全部用途和原序父键，不能拼接逐键权限。
  canReadAll?: (ticket: Ticket, record: Registration, parentKeyId: string, ids: readonly string[]) => boolean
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

function receiptType(context: Context, command: Command) {
  if (!Object.isFrozen(context) || !context.providerApplicationId || !context.consumerProjectId ||
      !context.buildId || !context.candidateId || !["web", "app"].includes(context.target) ||
      !command.operationId || command.kind !== "command" || command.recovery !== "receipt" ||
      "authentication" in command ||
      !(command.input.kind === "batchUpdate" && command.output.kind === "void" ||
        command.input.kind === "batchCreate" && command.output.kind === "list")) {
    throw new TypeError("不支持该回执合同")
  }
  return Object.freeze({ providerApplicationId: context.providerApplicationId, operationId: command.operationId })
}

function validCapability(value: Capability, command: Command) {
  if (!value || typeof value !== "object") return false
  plain(value, "capability")
  const kind = data(value, "kind", "capability")
  if (command.input.kind === "batchUpdate") return kind === "update" && Reflect.ownKeys(value).length === 1
  return value.kind === "create" && Reflect.ownKeys(value).length === 3 &&
    data(value, "installationId", "capability") === value.installationId &&
    data(value, "parentKeyId", "capability") === value.parentKeyId &&
    typeof value.installationId === "string" && /^[0-9a-f]{64}$/.test(value.installationId) &&
    typeof value.parentKeyId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.parentKeyId)
}

function sameCapability(value: Capability, original: Capability, command: Command) {
  return validCapability(value, command) && (value.kind === "update" ? original.kind === "update" :
    original.kind === "create" && value.installationId === original.installationId &&
    value.parentKeyId === original.parentKeyId)
}

export function validHistory(history: ServiceHistory, command: Command) {
  return validCapability(history.capability, command) && history.normalization === 1 &&
    typeof history.domain === "string" && !!history.domain &&
    typeof history.environment === "string" && !!history.environment &&
    typeof history.targetDigest === "string" && /^[0-9a-f]{64}$/.test(history.targetDigest) &&
    typeof history.epoch === "string" && history.epoch !== "00000000-0000-0000-0000-000000000000" &&
    key(history.epoch, "epoch") === history.epoch
}

function sameService(current: ServiceHistory, original: ServiceHistory, command: Command) {
  return current.domain === original.domain && current.environment === original.environment &&
    current.targetDigest === original.targetDigest && current.epoch === original.epoch &&
    current.normalization === original.normalization && sameCapability(current.capability, original.capability, command)
}

function binding({ context, service, command }: Installation, type: ReceiptType, host: Authority) {
  const access = authorizeCall(context, type.operationId, ticket => host.authorizeCheck(type, ticket))
  if (!access) return
  try {
    const history = host.history(access.ticket)
    if (!validHistory(history, command) || !sameService(history, service, command)) return
    // 无任职是原登记的一部分，只有明确的 null 表示无任职。
    const appointment = data(history, "appointment", "history")
    if (appointment !== null && (typeof appointment !== "string" || !appointment)) return
    const { domain, environment, targetDigest, epoch, normalization, subject, scope, revision, actionId } = history
    const { providerApplicationId, consumerProjectId, target, buildId, candidateId } = context
    const owner = { providerApplicationId, consumerProjectId, target, buildId, candidateId,
      operationId: type.operationId, domain, environment, targetDigest, epoch, subject, scope, revision, actionId }
    if (Object.values(owner).some(value => typeof value !== "string" || !value) || !access.active()) return
    const capability = Object.freeze({ ...history.capability })
    const snapshot = { ...owner, appointment, normalization, capability }
    let valid = true
    const active = () => {
      try {
        if (!valid || !access.active()) return false
        const current = host.history(access.ticket)
        valid = sameService(current, snapshot, command) &&
          current.subject === subject && data(current, "appointment", "history") === appointment && current.scope === scope &&
          current.revision === revision && current.actionId === actionId && access.active()
      } catch {
        valid = false
      }
      return valid
    }
    return { ...access, active, owner: snapshot }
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

function resultDecoder(command: Command, host: Authority, creation?: Creation) {
  if (command.output.kind === "void") return
  const output = command.output
  const { canReadAll } = host
  if (!creation || typeof canReadAll !== "function") throw new Error("缺少创建结果核对")
  return (ticket: Ticket, record: Registration, proof: Proof, active: () => boolean) => {
    const { capability, parentCount } = record
    if (!active() || capability.kind !== "create" || !parentCount ||
        typeof proof.body !== "string" || !proof.parentKeys) throw new Error()
    const result = creation.decodeCreation(output, proof.body, parentCount, proof.parentKeys,
      ids => active() && canReadAll(ticket, record, capability.parentKeyId, ids))
    if (!active()) throw new Error()
    return result
  }
}

function prepareCreation(codec: Creation | undefined, schema: CreateInput, value: unknown,
  active: () => boolean, failure: Parameters<Call>[1]) {
  if (!codec) throw failure("EXECUTION_FAILED")
  let batch
  try {
    batch = codec.encodeCreation(schema, value)
  } catch (error) {
    if (!active()) throw failure("FORBIDDEN")
    throw failure(error === codec.creationLimit ? "LIMIT" : "INVALID_INPUT")
  }
  if (!active()) throw failure("FORBIDDEN")
  try {
    return { intent: { body: batch.body, intentId: crypto.randomUUID() }, parentCount: batch.parentCount }
  } catch {
    throw failure("EXECUTION_FAILED")
  }
}

// 仅用于原命令的首次调用。登记和提交同时需要命令资格与独立核对资格。
export function receiptWrite(installed: Installation, host: Writer, encoders: Encoders = {}, creation?: Creation): Call {
  const { context, command } = installed
  const type = receiptType(context, command)
  const decode = resultDecoder(command, host, creation)
  if ([host.authorize, host.authorizeCheck, host.history, host.digest, host.register, host.submit]
    .some(method => typeof method !== "function")) throw new TypeError("缺少可信回执宿主")
  return async (input, failure) => {
    const check = binding(installed, type, host)
    if (!check) throw failure("FORBIDDEN")
    const write = authorizeCall(context, type.operationId, host.authorize)
    if (!write) throw failure("FORBIDDEN")
    // 后核的写入资格可能同步撤销先核的查证资格。
    const signal = AbortSignal.any([write.signal, check.signal])
    const active = () => check.active() && write.active() && !signal.aborted
    const tickets = Object.freeze({ write: write.ticket, check: check.ticket })
    if (!active()) throw failure("FORBIDDEN")
    const batch = command.input.kind === "batchCreate"
      ? prepareCreation(creation, command.input, input, active, failure)
      : prepareSubmission(context, { operationId: type.operationId, input: command.input, output: command.output }, input, encoders, active, failure)
    const { intent } = batch
    let record, saved
    try {
      const digest = await waitForHost(host.digest(write.ticket, intent.body), signal)
      if (!active() || typeof digest !== "string" || !digest) throw new Error()
      record = Object.freeze({ ...check.owner, intentId: intent.intentId, digest,
        ...("parentCount" in batch && { parentCount: batch.parentCount }) })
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
    try {
      return decode?.(check.ticket, record, proof, active)
    } catch {
      throw failure("EXECUTION_FAILED", "committed")
    }
  }
}

// 由框架恢复原动作。核对宿主没有登记、分配新键、编码输入或发送命令的能力。
export function receiptCheck(installed: Installation, host: Reader, creation?: Creation) {
  const { context, command } = installed
  const type = receiptType(context, command)
  const decode = resultDecoder(command, host, creation)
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
      if (Reflect.ownKeys(record).length !== Object.keys(owner).length + (decode ? 3 : 2)) return "unknown"
      if (command.input.kind === "batchCreate") {
        const count = data(record, "parentCount", "record")
        if (typeof count !== "number" || !Number.isInteger(count) ||
            count < command.input.minItems || count > command.input.maxItems) return "unknown"
      }
      const digest = data(record, "digest", "record")
      if (typeof digest !== "string" || !digest) return "unknown"
      key(data(record, "intentId", "record"), "intentId")
      for (const field of Object.keys(owner) as (keyof typeof owner)[]) {
        if (field === "capability") {
          if (data(record, field, "record") !== record.capability || !sameCapability(record.capability, owner.capability, command)) return "incompatible"
          if (!Object.isFrozen(record.capability)) return "unknown"
        } else if (data(record, field, "record") !== owner[field]) {
          return field === "buildId" || field === "candidateId" || field === "normalization" ||
            field === "targetDigest" || field === "epoch" ? "incompatible" : "denied"
        }
      }
      if (!active()) return "denied"
      const proof = await waitForHost(host.lookup(ticket, record), signal)
      const state = confirmed(proof, record)
      if (!active()) return "denied"
      if (state === "committed" && decode) {
        try {
          return { state, result: decode(ticket, record, proof, active) }
        } catch {
          return active() ? { state } : "denied"
        }
      }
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
  encoders: Encoders = {}, creation?: Creation) {
  const roots: { live: () => boolean, attach: () => boolean }[] = []
  let generation: string | undefined
  let ready = false
  let closed = false
  function operation(command: Command) {
    if (closed) throw new Error("已完成回执装配")
    const type = receiptType(context, command)
    const host = bind(context, type)
    const { generation: original, signal, service, current } = host
    if (host.context !== context || host.type !== type || !(signal instanceof AbortSignal) ||
        typeof original !== "string" || !original || (generation !== undefined && original !== generation) ||
        !validHistory(service, command) || typeof host.install !== "function") throw new Error("缺少同版回执装配")
    generation = original
    const installed = {
      context, command, service: Object.freeze({ ...service, capability: Object.freeze({ ...service.capability }) })
    }
    let valid = true
    function live() {
      try {
        valid = valid && !signal.aborted && host.generation === original && host.signal === signal &&
          current(original) === true && sameService(host.service, installed.service, command) && !signal.aborted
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
    const shared = { authorizeCheck, history, ...(host.canReadAll && { canReadAll: host.canReadAll }) }
    const check = receiptCheck(installed, { ...shared, restore, lookup, ...(confirmSeal && { confirmSeal }) }, creation)
    const write = receiptWrite(installed, { ...shared, authorize, digest, register, submit }, encoders, creation)
    roots.push({ live, attach: () => host.install(check) === check })
    return write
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
