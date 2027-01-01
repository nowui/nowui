import { count, flag, list, only, record } from "./evidence.js"
import { observeBound, type Observer } from "./observation.js"
import { original } from "./receipt-candidate.js"

type Ticket = Readonly<{ purpose: "workerProgress" }>

/**
 * 一次绑定只看一个安装范围内的同一任务、源修订、映射和分片。宿主先核查阅权和登记合同。
 * trace 只给匿名进度。逐项比对原顺序后才能给完整 records，跨页须核同一已提交前缀。
 * audit 是本次按首次出现分配的零起下标。可选 audits 按该顺序给核过任务和持有者的分段记录。
 */
export type BindWorkerObservation = (ticket: Ticket) => Observer<Ticket> | undefined

function segments(data: Record<string, unknown>, total: number, through: number, size: number, generation: number) {
  const rows = list(data.records)
  const audits = data.audits === undefined ? undefined : list(data.audits)
  if (rows.length !== through || audits && audits.length !== Math.ceil(through / size)) return
  const result = []
  let previous = 0
  for (let start = 0; start < through; start += size) {
    const end = Math.min(start + size, total)
    let rejected = 0
    for (let i = start; i < end; i++) {
      const row = record(rows[i])
      only(row, ["position", "rejected", "audit"])
      // 存储位置从 1 开始。同段必须同一审计，段间不得复用。
      if (row.position !== i + 1 || row.audit !== result.length) return
      if (flag(row.rejected)) rejected++
    }
    let ownerGeneration: number | null = null
    if (audits) {
      const audit = record(audits[result.length])
      only(audit, ["starts", "ends", "generation"])
      ownerGeneration = count(audit.generation)
      if (audit.starts !== start + 1 || audit.ends !== end || !ownerGeneration ||
        ownerGeneration < previous || ownerGeneration > generation) return
      previous = ownerGeneration
    }
    result.push({ starts: start + 1, ends: end, succeeded: end - start - rejected, rejected, generation: ownerGeneration })
  }
  return result
}

function progress(trace: string) {
  const data = original(trace)
  only(data, ["total", "segment", "allowReject", "through", "rejected", "cancelled", "generation", "records", "audits"])
  const total = count(data.total), size = count(data.segment), through = count(data.through)
  const rejected = count(data.rejected), generation = count(data.generation)
  const cancelled = flag(data.cancelled), allowReject = flag(data.allowReject)
  if (!total || total > 4096 || !size || size > 100 || through > total || rejected > through) return
  if (!allowReject && rejected > 0 || through > 0 && generation === 0) return
  // 只有最后一段可以短于登记段长。整份完成后不能再取消。
  if (through === total ? cancelled : through % size !== 0) return

  const summary = { total, through, succeeded: through - rejected, rejected, remaining: total - through,
    cancelled, generation }
  // 进度不证明看过原项。当前代次也不能替代任何历史段的持有代次。
  if (data.records === undefined) {
    if (data.audits !== undefined) return
    return { ...summary, segments: null }
  }
  const checked = segments(data, total, through, size, generation)
  if (!checked || checked.reduce((sum, part) => sum + part.rejected, 0) !== rejected) return
  return { ...summary, segments: checked }
}

export function bindWorkerObservation(bind: BindWorkerObservation) {
  return observeBound(Object.freeze({ purpose: "workerProgress" as const }), bind, sample => progress(sample.trace))
}
