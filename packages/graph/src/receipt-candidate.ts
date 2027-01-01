import { isDeepStrictEqual } from "node:util"
import { moduleFile, type Membership } from "./assembly.js"
import type { ConsumerEvidence } from "./consumer.js"
import type { projectCandidate } from "./candidate.js"
import { checkReportKeys, exactNumber, permanentId, record, text } from "./evidence.js"
import { digest } from "./locations.js"
import type { operation } from "./operation.js"

type Context = Readonly<{
  providerApplicationId: string
  consumerProjectId: string
  buildId: string
  candidateId: string
  target: "web" | "app"
}>
type ReceiptType = Readonly<{ providerApplicationId: string; operationId: string }>

type ServiceHistory = Readonly<{
  capability: Readonly<{ kind: "update" } | { kind: "create"; installationId: string; parentKeyId: string }>
  domain: string; environment: string; targetDigest: string; epoch: string; normalization: 1
}>

/** 生成器交给宿主的同代次记录与实际消费材料。不会出现在操作视图内。 */
export interface ReceiptInstallation {
  approval: Readonly<{ context: Context; roots: readonly Readonly<{
    operationId: string; generation: string; service: ServiceHistory
  }>[] }>
  consumer: ConsumerEvidence
}

/** 仅由受信宿主提供。两种批准均须核实本次绑定，服务历史来自独立核验。 */
export interface ReceiptAuthority {
  approve(context: Context): Context | undefined
  approveCheck(context: Context, type: ReceiptType): ReceiptType | undefined
  history(context: Context, type: ReceiptType): ServiceHistory | undefined
  generation?(context: Context, operationId: string): string
}

export function original(source: string) {
  if (typeof source !== "string") throw new Error("需要原始 JSON")
  const data = record(JSON.parse(source, exactNumber))
  checkReportKeys(source)
  return data
}

function historyStamp(authority: ReceiptAuthority, context: Context, type: ReceiptType, parentKeyId?: string) {
  if (authority.approveCheck(context, type) !== type) return
  const history = authority.history(context, type)
  if (!history) return
  return historyDigest(history, parentKeyId)
}

function historyDigest(history: ServiceHistory, parentKeyId?: string) {
  const { domain, environment, targetDigest, epoch, normalization } = history
  if (normalization !== 1 || typeof domain !== "string" || !domain.trim() ||
    typeof environment !== "string" || !environment.trim() ||
    typeof targetDigest !== "string" || !/^[0-9a-f]{64}$/.test(targetDigest) || typeof epoch !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(epoch) ||
    epoch === "00000000-0000-0000-0000-000000000000") return
  const { capability } = history
  if (parentKeyId !== undefined) {
    if (capability?.kind !== "create" || Object.keys(capability).length !== 3 || capability.parentKeyId !== parentKeyId ||
      typeof capability.installationId !== "string" || !/^[0-9a-f]{64}$/.test(capability.installationId)) return
  } else if (capability?.kind !== "update" || Object.keys(capability).length !== 1) return
  return digest([domain, environment, targetDigest, epoch, normalization, capability.kind, parentKeyId,
    capability.kind === "create" ? capability.installationId : undefined])
}

// 一旦批准某个集合中的操作，须同时覆盖该集合的全部本端成员。不能只删去批准与候选中的同一项。
export function completeReceiptGroups(members: ReadonlyMap<string, Membership>,
  projected: ReturnType<typeof projectCandidate>) {
  const { links, identity } = projected
  const groups = new Set<Membership["group"]>()
  for (const id of links.keys()) {
    const member = members.get(id)
    if (!member?.group.selectedAt) return false
    groups.add(member.group)
  }
  for (const [id, { group, declaration }] of members) {
    if (!groups.has(group)) continue
    const source = moduleFile(group.module.manifest, declaration.file)
    const target = source.startsWith("api/web/") ? "web" : source.startsWith("api/app/") ? "app" : undefined
    if (!target || links.has(id) !== (target === identity.target)) return false
  }
  return true
}

export function receiptReader(projected: ReturnType<typeof projectCandidate>, buildId: string,
  operations: ReadonlyMap<string, ReturnType<typeof operation>>, authority: ReceiptAuthority,
  installation: ReceiptInstallation | undefined, checkFiles: (consumer: ConsumerEvidence) => boolean) {
  const { identity, links, limits } = projected
  const { target, providerApplicationId, consumerProjectId } = identity
  if (!limits || target !== "web" && target !== "app" || !permanentId.test(consumerProjectId)) return
  const context: Context = Object.freeze({ ...identity, target, buildId })
  const names = new Map<string, string>()
  const receipts = new Map<ReceiptType, { stamp: string; parentKeyId: string | undefined }>()
  if (authority.approve(context) !== context) return
  let generation: string | undefined
  for (const [operationId, link] of links) {
    const entry = operations.get(operationId)!
    const name = entry.origin.name
    if (names.has(name)) return
    names.set(name, operationId)
    if (link.contract.kind !== "command" || link.contract.recovery !== "receipt") continue
    const type = Object.freeze({ providerApplicationId, operationId })
    const creating = link.contract.input.kind === "batchCreate"
    const parentKeyId = creating
      ? entry.uses.find(use => use.insert === "insertParent" && use.role === "generatedKey")?.field.id : undefined
    if (creating && (!parentKeyId || !permanentId.test(parentKeyId))) return
    const stamp = historyStamp(authority, context, type, parentKeyId)
    if (!stamp) return
    if (authority.generation) {
      const current = text(authority.generation(context, operationId))
      if (generation !== undefined && generation !== current) return
      generation = current
    }
    receipts.set(type, { stamp, parentKeyId })
  }
  if (!receipts.size) return

  // 安装材料必须逐根对应同一次受信生成。仅凭磁盘上的文件不能证明当前可调用。
  let files: "matched" | "unknown" = "unknown"
  if (installation && generation !== undefined) {
    const { approval, consumer } = installation
    if (!isDeepStrictEqual(approval.context, context) || approval.roots.length !== receipts.size) return
    let i = 0
    for (const [type, { stamp, parentKeyId }] of receipts) {
      const root = approval.roots[i++]!
      if (root.operationId !== type.operationId || root.generation !== generation ||
        stamp !== historyDigest(root.service, parentKeyId)) return
    }
    if (checkFiles(consumer)) files = "matched"
  }

  // 核对整份候选的依赖。任一根失去批准、历史中断或宿主故障后，该实例永久失效。
  let valid = true
  function active() {
    if (!valid) return false
    try {
      for (const [type, { stamp, parentKeyId }] of receipts) {
        if (historyStamp(authority, context, type, parentKeyId) !== stamp ||
          authority.generation?.(context, type.operationId) !== generation) {
          valid = false
          return false
        }
      }
      if (authority.approve(context) !== context) valid = false
    } catch {
      valid = false
    }
    return valid
  }
  if (!active()) return
  return (name: string) => {
    const id = names.get(name)
    if (!id || !active()) return
    const link = links.get(id)!
    const entry = operations.get(id)!
    const recoverySpan = "creation" in entry ? entry.creation.recoverySpan : entry.batch?.recoverySpan
    const result = structuredClone({
      name, status: "candidate-only" as const, ...link, ...(recoverySpan && { recoverySpan }),
      installation: files, toolAuthorization: "unknown" as const, execution: "unknown" as const,
    })
    if (active()) return result
  }
}
