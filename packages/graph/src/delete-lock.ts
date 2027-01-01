import type { WriteSite } from "./write-sites.js"

export interface LockScope {
  operationId: string
  lockId: string
  mode: "exclusive"
  modelId: string
  foreignKeyId: string
  parentModelId: string
  parentKeyId: string
  serviceId?: string
  providerModuleId?: string
  /** 整组保存的两个差集按同一根在 collectionVersion.save 核对。 */
  memberFieldId?: string
}

function modelKey(model: WriteSite["model"]) {
  return model.moduleId + "/" + model.id
}

/** 此处只核当前装配中的写入口，不能证明其他部署、脚本或整组替换都受保护。 */
export function deleteLockScope(sites: readonly WriteSite[]) {
  const declared = new Map<string, LockScope>()
  const guarded = new Map<string, LockScope>()
  for (const { operation, model, lock } of sites) {
    if (!lock) continue
    const scope = {
      operationId: operation.id, lockId: lock.id, mode: lock.mode,
      modelId: lock.foreignKey.field.modelId, foreignKeyId: lock.foreignKey.field.id,
      parentModelId: lock.key.field.modelId, parentKeyId: lock.key.field.id,
      ...("memberFieldId" in lock && { memberFieldId: lock.memberFieldId }),
      ...("serviceId" in lock && lock.serviceId && { serviceId: lock.serviceId, providerModuleId: lock.moduleId }),
    }
    const key = modelKey(model)
    declared.set(operation.id, scope)
    if (!guarded.has(key)) guarded.set(key, scope)
  }
  if (!declared.size) return declared
  for (const { operation, model, lock, execute } of sites) {
    const owner = guarded.get(modelKey(model))
    if (!owner) continue
    if (!lock) {
      throw new Error(`模型 ${model.id} 存在未声明共同锁的写入口 ${operation.id}（${execute.file}，偏移 ${execute.start}），需核对入口 ${owner.operationId}`)
    }
    if (owner.lockId !== lock.id || owner.foreignKeyId !== lock.foreignKey.field.id) {
      throw new Error(`同一模型上的写入须按同一外键声明共同锁，涉及入口 ${owner.operationId} 和 ${operation.id}`)
    }
  }
  return declared
}

// 报告和声明双向逐项匹配。没有报告项与已给出的另一种外键角色分别处理。
export function lockApprovalGap(declared: ReadonlyMap<string, LockScope>, raw: unknown) {
  const deletions = [...declared.values()].filter(lock => !lock.memberFieldId)
  if (raw === undefined) return deletions.length ? "lock-approval-missing" : undefined
  if (!Array.isArray(raw) || raw.length > deletions.length) return "lock-approval-mismatch"
  const seen = new Set<string>()
  for (const approval of raw) {
    const expected = declared.get(approval?.operationId)
    if (!expected || expected.memberFieldId || seen.has(expected.operationId) || Object.keys(approval).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => approval[key] !== value)) return "lock-approval-mismatch"
    seen.add(expected.operationId)
  }
  if (seen.size !== deletions.length) return "lock-approval-missing"
}
