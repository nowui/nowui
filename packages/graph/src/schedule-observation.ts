import { flag, list, only, record } from "./evidence.js"
import { observeBound, type Observation, type Observer } from "./observation.js"
import { original } from "./receipt-candidate.js"
import { bindWorkerObservation, type BindWorkerObservation } from "./worker-observation.js"

type Ticket = Readonly<{ purpose: "schedule" }>
type Sample = Observation<Ticket>

/**
 * 宿主核准同一安装范围、计划、原修订、时区规则和查阅资格。只接登记结果或历史页，不接预览。
 * 所有瞬时为非负 Unix 微秒十进制串。task 是当页按真实任务首次出现分配的零起下标。
 * 历史项按同一快照分别取登记、首次开始和首段已提交效果的语句开始时间。
 * 只有确认触发、任务和游标同事务提交才给 confirm。独立查任务时另核原输入、分片和查阅权。
 */
export type BindScheduleObservation = (ticket: Ticket) => Observer<Ticket> & {
  confirm?(observation: Sample): {
    observation: Sample
    throughMicros: string | null
    tasks: readonly { task: number; dueMicros: string }[]
  } | undefined
  worker?(observation: Sample, task: number): {
    observation: Sample
    task: number
    dueMicros: string
    bind: BindWorkerObservation
  } | undefined
} | undefined

function micros(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new Error("调度时间须为规范的非负微秒数")
  }
  return value
}

function inspect(sample: Sample, host: NonNullable<ReturnType<BindScheduleObservation>>) {
  const data = original(sample.trace)
  const kind = data.kind
  if (kind !== "dispatch" && kind !== "history") return
  only(data, ["kind", "fromMicros", "untilMicros", "throughMicros", "triggered",
    ...(kind === "dispatch" ? ["expectedMicros", "more"] : ["afterMicros"])])
  const from = BigInt(micros(data.fromMicros)), until = BigInt(micros(data.untilMicros))
  const throughMicros = data.throughMicros === null ? null : micros(data.throughMicros)
  const through = throughMicros === null ? null : BigInt(throughMicros)
  if (from >= until || through !== null && (through < from || through >= until)) return
  const cursor = kind === "dispatch" ? data.expectedMicros : data.afterMicros
  let previous = cursor === null ? from - 1n : BigInt(micros(cursor))
  const more = kind === "dispatch" ? flag(data.more) : null
  const budgetEnd = previous + 86_400_000_000n
  if (kind === "dispatch") {
    if (cursor !== null && (previous < from || through === null || previous > through)) return
    if (through !== null && through > budgetEnd) return
    if (more && (through === null || through <= previous || through === until - 1n)) return
  }

  const rows = list(data.triggered)
  if (rows.length > 100) return
  const times: { atMicros: string; registeredAt: string | null; firstStartedAt: string | null; firstEffectStartedAt: string | null }[] = []
  for (const raw of rows) {
    const row = record(raw)
    let registeredAt = null, firstStartedAt = null, firstEffectStartedAt = null
    if (kind === "history") {
      only(row, ["trigger", "registeredAt", "firstStartedAt", "firstEffectStartedAt"])
      registeredAt = micros(row.registeredAt)
      // 首次开始只认持有代次的独立记录。旧历史未采集时不拿领取或效果时间补齐。
      if ("firstStartedAt" in row && row.firstStartedAt !== null) firstStartedAt = micros(row.firstStartedAt)
      // 仅已提交首段的数据库语句开始时间。缺记不能推断任务未启动。
      if (row.firstEffectStartedAt !== null) firstEffectStartedAt = micros(row.firstEffectStartedAt)
    }
    const trigger = kind === "history" ? record(row.trigger) : row
    only(trigger, ["atMicros", "task"])
    const atMicros = micros(trigger.atMicros)
    const at = BigInt(atMicros)
    if (trigger.task !== times.length || through === null || at < from || at <= previous || at > through) return
    times.push({ atMicros, registeredAt, firstStartedAt, firstEffectStartedAt })
    previous = at
  }

  // 一轮最多搜索一个 UTC 日。提前因限量停下，游标必须落在末次触发点。
  if (more && through !== budgetEnd && through !== previous) return

  // 历史页按触发时刻翻页。它既不是提交确认，也不能证明搜索区间已耗尽。
  const proof = host.confirm?.(sample)
  if (proof !== undefined) {
    only(record(proof), ["observation", "throughMicros", "tasks"])
    if (kind !== "dispatch" || proof.observation !== sample || proof.throughMicros !== throughMicros ||
      list(proof.tasks).length !== times.length) return
    for (const [i, task] of proof.tasks.entries()) {
      only(record(task), ["task", "dueMicros"])
      if (task.task !== i || task.dueMicros !== times[i]?.atMicros) return
    }
  }

  const triggered = []
  const checks: (() => boolean)[] = []
  for (const [i, time] of times.entries()) {
    if (host.worker && (host.signal.aborted || host.current() !== true)) return
    const link = host.worker?.(sample, i)
    if (link !== undefined) {
      only(record(link), ["observation", "task", "dueMicros", "bind"])
      if (link.observation !== sample || link.task !== i || link.dueMicros !== time.atMicros || typeof link.bind !== "function") return
    }
    // 后续任务的核权可能使先前的查阅失效。交付整页前复查所有有结果的绑定。
    const progress = link && bindWorkerObservation(ticket => {
      const worker = link.bind(ticket)
      if (worker) {
        const signal = worker.signal
        checks.push(() => worker.current() === true && worker.ticket === ticket && worker.signal === signal && !signal.aborted)
      }
      return worker
    })?.()
    triggered.push({ ...time, progress: progress ?? null })
  }
  if (!checks.every(check => check())) return
  return { kind, throughMicros, more, transaction: proof ? "committed" : "unknown", triggered } as const
}

export function bindScheduleObservation(bind: BindScheduleObservation) {
  return observeBound(Object.freeze({ purpose: "schedule" as const }), bind, inspect)
}
