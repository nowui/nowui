import type { operation, OperationOrigin } from "./operation.js"

type Operation = ReturnType<typeof operation>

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
}

function modelKey(model: OperationOrigin["model"]) {
  return model.moduleId + "/" + model.id
}

/** 此处只核当前装配中的写入口，不能证明其他部署、脚本或整组替换都受保护。 */
export function deleteLockScope(operations: ReadonlyMap<string, Operation>) {
  const declared = new Map<string, LockScope>()
  const guarded = new Map<string, LockScope>()
  for (const { origin, lock } of operations.values()) {
    if (!lock) continue
    const scope = {
      operationId: origin.id, lockId: lock.id, mode: lock.mode,
      modelId: lock.foreignKey.field.modelId, foreignKeyId: lock.foreignKey.field.id,
      parentModelId: lock.key.field.modelId, parentKeyId: lock.key.field.id,
      ...(lock.serviceId && { serviceId: lock.serviceId, providerModuleId: lock.moduleId }),
    }
    const key = modelKey(origin.model)
    const prior = guarded.get(key)
    if (prior && (prior.lockId !== scope.lockId || prior.foreignKeyId !== scope.foreignKeyId)) {
      throw new Error("同一模型上的删除须按同一外键声明共同锁")
    }
    declared.set(origin.id, scope)
    guarded.set(key, scope)
  }
  if (!declared.size) return declared
  for (const entry of operations.values()) {
    const { origin, lock } = entry
    const creation = "creation" in entry ? entry.creation : undefined
    if (lock || !(entry.batch || entry.variant || creation)) continue
    if (guarded.has(modelKey(origin.model)) || creation && guarded.has(modelKey(creation.child.model))) {
      throw new Error(`同一模型存在未声明共同锁的写入口 ${origin.id}`)
    }
  }
  return declared
}

// 报告和声明双向逐项匹配。没有报告项与已给出的另一种外键角色分别处理。
export function lockApprovalGap(declared: ReadonlyMap<string, LockScope>, raw: unknown) {
  if (raw === undefined) return declared.size ? "lock-approval-missing" : undefined
  if (!Array.isArray(raw) || raw.length > declared.size) return "lock-approval-mismatch"
  const seen = new Set<string>()
  for (const approval of raw) {
    const expected = declared.get(approval?.operationId)
    if (!expected || seen.has(expected.operationId) || Object.keys(approval).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([key, value]) => approval[key] !== value)) return "lock-approval-mismatch"
    seen.add(expected.operationId)
  }
  if (seen.size !== declared.size) return "lock-approval-missing"
}
