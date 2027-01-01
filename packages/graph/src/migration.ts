import { createHash } from "node:crypto"
import { checkReportKeys, list, record, text } from "./evidence.js"

/** 宿主提供受信的本地原件。执行器输出可直接传原字节，避免解析时丢失重复键。 */
export interface MigrationEvidence {
  diffBytes?: Uint8Array
  execution?: Uint8Array | Record<string, unknown>
}

function ledger(raw: unknown) {
  const data = record(raw)
  const digest = (value: unknown) => {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("迁移账本摘要无效")
    return value
  }
  return {
    releaseId: text(data.releaseId), targetDigest: digest(data.targetDigest), buildId: digest(data.buildId),
    structureDigest: digest(data.structureDigest), migrationDigest: digest(data.migrationDigest),
  }
}

function executionRecord(raw: NonNullable<MigrationEvidence["execution"]>) {
  if (!(raw instanceof Uint8Array)) return record(raw)
  const source = new TextDecoder("utf-8", { fatal: true }).decode(raw)
  const result = record(JSON.parse(source))
  checkReportKeys(source)
  return result
}

export function migrationEvidence(report: Record<string, unknown>, evidence?: MigrationEvidence) {
  const unknown = { verification: "unknown", execution: "unknown" } as const
  if (!evidence?.diffBytes || !evidence.execution) return unknown
  const result = executionRecord(evidence.execution)
  if (result.outcome == null) return unknown
  if (result.outcome !== "committed") throw new Error("迁移执行器未确认提交")

  // 先比对标准紧凑输出。摘要始终取原字节，不用重排或重新编码的对象替代原件。
  const bytes = evidence.diffBytes
  if (!(bytes instanceof Uint8Array) || !Buffer.from(JSON.stringify(report)).equals(bytes)) {
    throw new Error("迁移原件与本次差异不一致")
  }
  const migration = record(report.migration)
  if (migration.status !== "reviewRequired" || list(migration.blockers).length) {
    throw new Error("已阻断的迁移提议不能关联提交")
  }
  const basis = record(migration.basis)
  const previous = ledger(basis.ledger)
  const current = ledger(result.ledger)
  if (previous.releaseId !== result.previousReleaseId || previous.releaseId === current.releaseId ||
    previous.targetDigest !== basis.targetDigest || current.targetDigest !== basis.targetDigest ||
    previous.buildId !== report.previousBuildId || current.buildId !== report.buildId ||
    previous.structureDigest !== migration.previousStructureDigest ||
    current.structureDigest !== migration.targetStructureDigest ||
    current.migrationDigest !== createHash("sha256").update(bytes).digest("hex")) {
    throw new Error("迁移提交与原件、目标或前后账本不符")
  }
  const verificationId = text(result.verificationId)
  if (verificationId === text(basis.verificationId)) throw new Error("不能复用变更前的核验编号")
  return {
    execution: { outcome: "committed", ledger: current, previousReleaseId: previous.releaseId,
      transactionId: text(result.transactionId) },
    verification: { phase: "in-transaction", verificationId, checkedAt: text(result.checkedAt),
      snapshot: text(result.snapshot) },
  } as const
}
