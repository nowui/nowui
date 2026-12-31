import { flag, list, record, text } from "./evidence.js"

interface Model {
  origin: { id: string; table: string }
  fields: ReadonlyMap<string, { id: string; column: string }>
}

interface Request {
  operationId: string
  sqlCount: number
  verificationAllowed?: boolean | undefined
}

function gap(reason: string) {
  return { kind: "gap" as const, reason }
}

/** 报告只说明核对快照。即使同一构建、同一个库，也不能借另一次核对为本次请求背书。 */
export function protection(
  buildId: string, targetDigest: string | undefined, verificationId: string,
  report: Record<string, unknown> | null | undefined, dependencies: readonly Model[], request?: Request,
) {
  if (report === undefined) return gap("report-not-found")
  if (report === null) return gap("conflicting-report")
  if (report.verificationId !== verificationId || report.buildId !== buildId) return gap("report-mismatch")
  if (!targetDigest) return gap("target-required")
  if (report.targetDigest !== targetDigest) return gap("target-mismatch")

  const pending = new Map(dependencies.map(model => [model.origin.id, model]))
  const models = []
  const seen = new Set<string>()
  for (const raw of list(report.models)) {
    const item = record(raw)
    const modelId = text(item.modelId)
    if (seen.has(modelId)) return gap("duplicate-model")
    seen.add(modelId)
    const model = pending.get(modelId)
    if (!model) continue
    pending.delete(modelId)
    const fields = record(item.fields)
    if (model.origin.table !== item.table || Object.keys(fields).length !== model.fields.size) {
      return gap("table-mismatch")
    }
    for (const field of model.fields.values()) {
      if (fields[field.id] !== field.column) return gap("column-mismatch")
    }
    const newWritesProtected = flag(item.newWritesProtected)
    const existingRowsValidated = flag(item.existingRowsValidated)
    const differences = list(item.differences).map(text)
    if (newWritesProtected && existingRowsValidated && differences.length) return gap("inconsistent-protection")
    models.push({ modelId, table: model.origin.table, newWritesProtected, existingRowsValidated, differences })
  }
  if (pending.size) return gap("model-not-verified")
  const snapshot = {
    kind: "verification" as const, verificationId, targetDigest,
    checkedAt: text(report.checkedAt), snapshot: text(report.snapshot), models,
  }
  if (!request) return { ...snapshot, admission: "snapshot-only" as const }

  const blocked = list(report.blockedOperations).includes(request.operationId)
  const unsafe = models.some(model => !model.newWritesProtected || !model.existingRowsValidated)
  const contradictsReport = request.verificationAllowed !== undefined && request.verificationAllowed !== !blocked
  if (unsafe && !blocked || blocked && request.sqlCount > 0 || contradictsReport) {
    return gap("admission-conflict")
  }
  // 只有核对标识的历史记录不能单凭正常报告证明当时获准。
  const admission = blocked ? "blocked" : request.sqlCount > 0 ? "executed"
    : request.verificationAllowed ? "allowed" : "unconfirmed"
  return { ...snapshot, admission }
}
