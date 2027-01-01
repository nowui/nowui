import type { Authentication } from "./authentication.js"
import { count, flag, only, record } from "./evidence.js"
import { observeBound, type Observer } from "./observation.js"
import type { PasswordScope } from "./password-attempt.js"
import { original } from "./receipt-candidate.js"
import { measured } from "./trace.js"

type Ticket = Readonly<PasswordScope & { intent: "loginWithPassword"; purpose: "passwordBatch" }>

/** 宿主独立核准同一安装、同一批的匿名采样行和末次库存。禁止从汇总绑定单次尝试。 */
export type BindPasswordBatch = (ticket: Ticket) => Observer<Ticket> | undefined

function counts(value: unknown) {
  if (value === undefined) return null
  const data = record(value)
  only(data, ["calls", "cpuUs", "elapsedUs", "kibPasses", "unmeasured", "peak"])
  const calls = count(data.calls)
  const unmeasured = measured(data.unmeasured)
  const peak = measured(data.peak)
  const cpuUs = measured(data.cpuUs)
  // 峰值在开始时记录，calls 在完成时才增加，活跃任务可能还未计入。
  if ((unmeasured ?? 0) > calls ||
    unmeasured === calls && cpuUs !== null && cpuUs !== 0) throw new Error("计算计量不一致")
  return { calls, unmeasured, peak, cpuUs, elapsedUs: measured(data.elapsedUs), kibPasses: measured(data.kibPasses) }
}

function cost(data: Record<string, unknown>) {
  only(data, ["create", "verify", "upgrade", "activeKiB", "peakKiB", "busy", "timedOut"])
  const activeKiB = measured(data.activeKiB)
  const peakKiB = measured(data.peakKiB)
  if (activeKiB !== null && peakKiB !== null && activeKiB > peakKiB) throw new Error("计算占用超过峰值")
  // 创建样本和验证池分别计量，升级调用数不表示提交次数。
  return { create: counts(data.create), verify: counts(data.verify), upgrade: counts(data.upgrade),
    activeKiB, peakKiB, busy: measured(data.busy), timedOut: measured(data.timedOut) }
}

function inventory(data: Record<string, unknown>) {
  only(data, ["accounts", "devices", "admitted", "attempts", "sessions", "committed", "failed", "pending", "failures"])
  // 账号计数不含占位计算，不能补作总受理数或总失败数。
  measured(data.accounts)
  measured(data.devices)
  const admitted = measured(data.admitted)
  const failures = measured(data.failures)
  const attempts = count(data.attempts)
  const committed = measured(data.committed)
  const failed = measured(data.failed)
  const pending = measured(data.pending)
  const sessions = measured(data.sessions)
  const successes = committed ?? sessions ?? 0
  const known = successes + (failed ?? 0) + (pending ?? 0)
  const complete = committed !== null && failed !== null && pending !== null
  if (known > attempts || complete && known !== attempts ||
    sessions !== null && committed !== null && sessions !== committed ||
    (admitted ?? 0) > attempts || successes + (failures ?? 0) > (admitted ?? attempts) ||
    failures !== null && failed !== null && failures > failed) {
    throw new Error("口令尝试库存不一致")
  }
  return { attempts, committed, failed, pending, sessions }
}

const calls = ["start", "wrong", "inspect", "rollback", "revision", "revoked", "dual", "lateNegative"] as const

function driver(data: Record<string, unknown>) {
  only(data, ["call", "parameterized", "simpleBatches"])
  const call = calls.find(name => name === data.call)
  if (!call) throw new Error("未核准的驱动采样范围")
  return { call, parameterized: measured(data.parameterized), simpleBatches: measured(data.simpleBatches) }
}

// 只接原生 driver、calculation、cost 采样行及末次独立统计。保留各自时点，窗口不代表全程。
function inspect(trace: string) {
  let final: ReturnType<typeof inventory> | null = null
  let usage: ReturnType<typeof cost> | null = null
  let noTransactionLocksAtSample: boolean | null = null
  const windows: ReturnType<typeof driver>[] = []
  for (const line of trace.trim().split("\n")) {
    const data = original(line)
    if (final || usage && "event" in data) return
    if (!("event" in data)) {
      final = inventory(data)
      continue
    }
    only(data, ["event", "facts"])
    const facts = record(data.facts)
    if (data.event === "driver") {
      const sample = driver(facts)
      if (windows.some(w => w.call === sample.call)) return
      windows.push(sample)
    } else if (data.event === "calculation" && noTransactionLocksAtSample === null) {
      only(facts, ["noTransactionLocksDuringCpu"])
      noTransactionLocksAtSample = flag(facts.noTransactionLocksDuringCpu)
    } else if (data.event === "cost" && !usage) {
      usage = cost(facts)
    } else return
  }
  return { final, usage, noTransactionLocksAtSample, windows: windows.length ? windows : null }
}

export function passwordBatchReader(scope: PasswordScope, applicationId: string, buildId: string,
  auth: Authentication | undefined, bind: BindPasswordBatch) {
  const { operationId, domain, environment } = scope
  if (auth?.origin.intent !== "loginWithPassword" || operationId !== auth.origin.id ||
    scope.applicationId !== applicationId || scope.buildId !== buildId ||
    ![domain, environment].every(s => typeof s === "string" && s.trim())) return
  const ticket: Ticket = Object.freeze({ applicationId, buildId, operationId, domain, environment,
    intent: auth.origin.intent, purpose: "passwordBatch" })
  return observeBound(ticket, bind, ({ trace }) => inspect(trace))
}
