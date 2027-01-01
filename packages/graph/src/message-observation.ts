import { count, only } from "./evidence.js"
import { observeBound, type Observation, type Observer } from "./observation.js"
import { original } from "./receipt-candidate.js"

type Ticket = Readonly<{ purpose: "directMessage" }>
type Sample = Observation<Ticket>
type Confirmation = { binding: Ticket; observation: Sample; position: number }

/**
 * 宿主每次核同一安装、源修订、映射、分片、任务原项及审计，按消费者、用途、目的地、
 * 目标和绑定核一条获准的直达路径。同一原项的另一条路径须另取票，不能拼用结论。
 * production 核成功原项、审计、进度和待办同事务提交。consumption 核完成和同代本地效果
 * 同事务提交。两者均返回绑定时的原票和本次观察，不传原始身份、持有人或失败内容。
 */
export type BindMessageObservation = (ticket: Ticket) => Observer<Ticket> & {
  production?(observation: Sample): (Confirmation & { rejected: false }) | undefined
  consumption?(observation: Sample): (Confirmation & { generation: number }) | undefined
} | undefined

function inspect(sample: Sample, host: NonNullable<ReturnType<BindMessageObservation>>) {
  const data = original(sample.trace)
  only(data, ["position", "state", "generation"])
  const position = count(data.position)
  if (!position || position > 4096) return
  const state = data.state
  if (state !== null && state !== "pending" && state !== "leased" && state !== "isolated" && state !== "recorded") return
  // 查不到保留未知。隔离后重试会回到待领，沿用上一次代次。持有记录不能证明租约仍有效。
  const generation = state === null ? null : count(data.generation)
  if (state === null && data.generation !== undefined) return
  if (generation === 0 && state !== "pending") return

  const matches = (proof: Confirmation) => proof.binding === host.ticket &&
    proof.observation === sample && proof.position === position
  const source = host.production?.(sample)
  if (source !== undefined && (!matches(source) || source.rejected !== false)) return
  const effect = host.consumption?.(sample)
  if (effect !== undefined && (!matches(effect) || state !== "recorded" || effect.generation !== generation)) return
  return {
    position, state: state ?? "unknown", generation,
    productionTransaction: source ? "committed" : "unknown",
    consumptionTransaction: effect ? "committed" : "unknown",
  } as const
}

export function bindMessageObservation(bind: BindMessageObservation) {
  return observeBound(Object.freeze({ purpose: "directMessage" as const }), bind, inspect)
}
