import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
import type { FieldOrigin } from "./operation.js"
import { checkReportKeys, count, list, record, text } from "./evidence.js"

/** 宿主提供受信的本地原件。执行器输出可直接传原字节，避免解析时丢失重复键。 */
export interface MigrationEvidence {
  diffBytes?: Uint8Array
  execution?: Uint8Array | Record<string, unknown>
  batch?: Uint8Array | Record<string, unknown>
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
  let result: Record<string, unknown>
  try {
    result = record(JSON.parse(source))
  } catch {
    throw new Error("执行证据缺少完整的 JSON 对象")
  }
  checkReportKeys(source)
  return result
}

interface CopySite {
  applicationId: string
  previousFields: ReadonlyMap<string, FieldOrigin>
  fields: ReadonlyMap<string, FieldOrigin>
  target?: FieldOrigin
}

function backfill(raw: NonNullable<MigrationEvidence["batch"]>, copy: unknown, site: CopySite,
  release: ReturnType<typeof ledger>, releaseTransaction: string) {
  const batch = executionRecord(raw)
  const binding = record(copy)
  const batchSize = count(binding.batchSize)
  if (batchSize < 1 || batchSize > 100 || batch.batchSize !== batchSize) {
    throw new Error("回填批量上限须为 1 至 100 且与发布一致")
  }
  const target = site.target
  const sourceFieldId = text(binding.sourceFieldId)
  const source = site.fields.get(sourceFieldId)
  const previous = site.previousFields.get(sourceFieldId)
  if (!target || !source || !previous || source.id === target.id || site.previousFields.has(target.id) ||
    target.kind !== "text" || !target.nullable || target.maxLength === undefined ||
    target.maxLength < 1 || target.maxLength > 4096 ||
    previous.kind !== source.kind || previous.nullable !== source.nullable || previous.maxLength !== source.maxLength ||
    previous.moduleId !== source.moduleId || previous.modelId !== source.modelId || previous.column !== source.column ||
    source.moduleId !== target.moduleId || source.modelId !== target.modelId || source.column === target.column ||
    source.kind !== target.kind || source.nullable !== target.nullable || source.maxLength !== target.maxLength ||
    binding.applicationId !== site.applicationId || binding.moduleId !== target.moduleId ||
    binding.modelId !== target.modelId || binding.targetFieldId !== target.id) {
    throw new Error("回填复制关系与两版字段声明不符")
  }
  for (const key of ["applicationId", "moduleId", "modelId", "sourceFieldId", "targetFieldId"]) {
    if (batch[key] !== binding[key]) throw new Error("回填批次与发布的复制关系不符")
  }
  for (const key of ["releaseId", "migrationDigest", "targetDigest", "buildId"] as const) {
    if (batch[key] !== release[key]) throw new Error("回填批次与提交账本不符")
  }
  const transactionId = text(batch.transactionId)
  text(batch.snapshot)
  if (transactionId === releaseTransaction) throw new Error("回填不能借用扩展事务")
  const keys = list(batch.keys)
  const versions = list(batch.versions)
  const matches = list(batch.matchedIndexes)
  if (!keys.length || keys.length > batchSize || keys.length !== versions.length || matches.length > keys.length ||
    new Set(keys).size !== keys.length ||
    keys.some(key => typeof key !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(key)) ||
    versions.some(v => typeof v !== "string" || !/^[1-9][0-9]{0,18}$/.test(v) || BigInt(v) > 9223372036854775807n)) {
    throw new Error("回填原项、主键或版本无效")
  }
  const matched = new Set(matches.map(count))
  if (matched.size !== matches.length || [...matched].some(index => index >= keys.length)) {
    throw new Error("回填命中下标重复或越界")
  }
  const outcome = batch.outcome
  if (outcome !== "committed" && outcome !== "rolledBack" || outcome === "committed" && matched.size !== keys.length) {
    throw new Error("回填批次终态与原项命中不符")
  }
  // 不交付原始主键、版本或列值。回滚批次中的命中也没有产生已提交效果。
  return {
    outcome, source: { id: source.id, span: source.span },
    target: { id: target.id, span: target.span },
    items: keys.map((_, index) => ({ index, matched: matched.has(index), committed: outcome === "committed" })),
  }
}

function releaseEvidence(report: Record<string, unknown>, bytes: Uint8Array,
  result: Record<string, unknown>) {
  if (result.outcome !== "committed") throw new Error("迁移执行器未确认提交")

  // 先比对标准紧凑输出。摘要始终取原字节，不用重排或重新编码的对象替代原件。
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
  const transactionId = text(result.transactionId)
  return {
    execution: { outcome: "committed", ledger: current, previousReleaseId: previous.releaseId,
      transactionId },
    verification: { phase: "in-transaction", verificationId, checkedAt: text(result.checkedAt),
      snapshot: text(result.snapshot) },
  } as const
}

export function migrationEvidence(report: Record<string, unknown>, site: CopySite, evidence?: MigrationEvidence) {
  const unknown = { verification: "unknown", execution: "unknown", ...(evidence?.batch && { batch: "unknown" as const }) } as const
  if (!evidence?.diffBytes || !evidence.execution) return unknown
  const result = executionRecord(evidence.execution)
  if (result.outcome == null) return unknown
  if ("switch" in result) throw new Error("切换记录不能用作结构迁移提交")
  const observed = releaseEvidence(report, evidence.diffBytes, result)
  const { ledger, transactionId } = observed.execution
  return {
    ...observed,
    ...(evidence.batch && { batch: backfill(evidence.batch, result.copy, site, ledger, transactionId) }),
  }
}

export interface SwitchEvidence extends Pick<MigrationEvidence, "diffBytes" | "execution"> {
  previousExecution?: NonNullable<MigrationEvidence["execution"]>
}

export function switchEvidence(report: Record<string, unknown>, applicationId: string,
  source: FieldOrigin, target: FieldOrigin, evidence?: SwitchEvidence) {
  const unknown = { verification: "unknown", execution: "unknown" } as const
  if (!evidence?.diffBytes || !evidence.execution || !evidence.previousExecution) return unknown
  const result = executionRecord(evidence.execution)
  const extension = executionRecord(evidence.previousExecution)
  const observed = releaseEvidence(report, evidence.diffBytes, result)
  const basis = record(record(report.migration).basis)
  const copy = record(extension.copy)
  const batchSize = count(copy.batchSize)
  if (extension.outcome !== "committed" || "switch" in extension || result.copy != null ||
    text(extension.transactionId) === observed.execution.transactionId ||
    !isDeepStrictEqual(ledger(extension.ledger), ledger(basis.ledger)) ||
    !isDeepStrictEqual(copy, result.switch) || batchSize < 1 || batchSize > 100 ||
    copy.applicationId !== applicationId || copy.moduleId !== source.moduleId ||
    copy.modelId !== source.modelId || copy.sourceFieldId !== source.id || copy.targetFieldId !== target.id) {
    throw new Error("切换与上次已提交扩列的账本或复制关系不符")
  }
  return observed
}
