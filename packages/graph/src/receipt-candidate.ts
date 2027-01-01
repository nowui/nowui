import { isDeepStrictEqual } from "node:util"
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

function historyStamp(authority: ReceiptAuthority, context: Context, type: ReceiptType) {
  if (authority.approveCheck(context, type) !== type) return
  const history = authority.history(context, type)
  if (!history) return
  return historyDigest(history)
}

function historyDigest(history: ServiceHistory) {
  const { domain, environment, targetDigest, epoch, normalization } = history
  if (normalization !== 1 || typeof domain !== "string" || !domain.trim() ||
    typeof environment !== "string" || !environment.trim() ||
    typeof targetDigest !== "string" || !/^[0-9a-f]{64}$/.test(targetDigest) || typeof epoch !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(epoch) ||
    epoch === "00000000-0000-0000-0000-000000000000") return
  return digest([domain, environment, targetDigest, epoch, normalization])
}

export function receiptReader(projected: ReturnType<typeof projectCandidate>, buildId: string,
  operations: ReadonlyMap<string, ReturnType<typeof operation>>, authority: ReceiptAuthority,
  installation: ReceiptInstallation | undefined, checkFiles: (consumer: ConsumerEvidence) => boolean) {
  const { identity, links, limits } = projected
  const { target, providerApplicationId, consumerProjectId } = identity
  if (!limits || target !== "web" && target !== "app" || !permanentId.test(consumerProjectId)) return
  const context: Context = Object.freeze({ ...identity, target, buildId })
  const names = new Map<string, string>()
  const receipts = new Map<ReceiptType, string>()
  if (authority.approve(context) !== context) return
  let generation: string | undefined
  for (const [operationId, link] of links) {
    const name = operations.get(operationId)!.origin.name
    if (names.has(name)) return
    names.set(name, operationId)
    if (link.contract.kind !== "command" || link.contract.recovery !== "receipt") continue
    const type = Object.freeze({ providerApplicationId, operationId })
    const stamp = historyStamp(authority, context, type)
    if (!stamp) return
    if (authority.generation) {
      const current = text(authority.generation(context, operationId))
      if (generation !== undefined && generation !== current) return
      generation = current
    }
    receipts.set(type, stamp)
  }
  if (!receipts.size) return

  // 安装材料必须逐根对应同一次受信生成。仅凭磁盘上的文件不能证明当前可调用。
  let files: "matched" | "unknown" = "unknown"
  if (installation && generation !== undefined) {
    const { approval, consumer } = installation
    if (!isDeepStrictEqual(approval.context, context) || approval.roots.length !== receipts.size) return
    let i = 0
    for (const [type, stamp] of receipts) {
      const root = approval.roots[i++]!
      if (root.operationId !== type.operationId || root.generation !== generation ||
        stamp !== historyDigest(root.service)) return
    }
    if (checkFiles(consumer)) files = "matched"
  }

  // 核对整份候选的依赖。任一根失去批准、历史中断或宿主故障后，该实例永久失效。
  let valid = true
  function active() {
    if (!valid) return false
    try {
      for (const [type, stamp] of receipts) {
        if (historyStamp(authority, context, type) !== stamp ||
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
    const recoverySpan = operations.get(id)!.batch?.recoverySpan
    const result = structuredClone({
      name, status: "candidate-only" as const, ...link, ...(recoverySpan && { recoverySpan }),
      installation: files, toolAuthorization: "unknown" as const, execution: "unknown" as const,
    })
    if (active()) return result
  }
}
