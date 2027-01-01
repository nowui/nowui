import { count, list, only, record } from "./evidence.js"

// 宿主在原装配内核对前后代次、原项对应和失败类别。只交逐阶段计数，不交逐行标记、查找依据或代次值。
function inventory(value: unknown) {
  const data = record(value)
  only(data, ["stage", "oldCount", "newCount", "changedContent", "changedLookup", "changedVersion",
    "unchangedLookupGeneration", "unchangedUniqueConstraint"])
  if (data.unchangedLookupGeneration !== true || data.unchangedUniqueConstraint !== true) return
  const oldCount = count(data.oldCount)
  const newCount = count(data.newCount)
  const total = oldCount + newCount
  const changedContent = count(data.changedContent)
  const changedLookup = count(data.changedLookup)
  const changedVersion = count(data.changedVersion)
  // 两列均有封装，包括显式空值。库存按列计，业务版本按行计。
  if (!Number.isSafeInteger(total) || total % 2 || changedContent > newCount ||
    changedLookup > changedContent || changedVersion > total / 2) return
  return { stage: data.stage, oldCount, newCount, total, changedContent, changedLookup, changedVersion }
}

function transition(before: ReturnType<typeof inventory>, after: NonNullable<ReturnType<typeof inventory>>) {
  const { stage, oldCount, newCount, changedContent, changedLookup, changedVersion } = after
  if (!before) {
    if (stage !== "baseline" || newCount || changedContent || changedVersion) return
  } else {
    if (before.total !== after.total || oldCount > before.oldCount || before.stage === "revoke") return
    const moved = before.oldCount - oldCount
    if (!after.total && (stage === "duplicateRejected" || stage === "staleRejected")) return
    if ((before.stage === "baseline") !== (stage === "activate")) return
    if (stage === "write") {
      if (!changedVersion || changedVersion > 100 || changedContent < changedVersion || changedContent > 2 * changedVersion ||
        moved > changedContent) return
    } else if (stage === "replace") {
      if (changedContent > 2 * 100 || changedContent !== moved || changedLookup || changedVersion) return
    } else {
      if (stage !== "activate" && stage !== "duplicateRejected" && stage !== "staleRejected" && stage !== "revoke") return
      if (moved || changedContent || changedVersion || stage === "revoke" && oldCount) return
    }
  }
  return { stage, oldCount, newCount, changedContent, changedLookup, changedVersion } as const
}

export function contentRotation(data: Record<string, unknown>, buildId: string, operationId: string) {
  only(data, ["kind", "operationId", "buildId", "stages", "rotation", "oldReadDenied", "oldWriteDenied"])
  if (data.kind !== "contentRotation" || data.buildId !== buildId || data.operationId !== operationId) return
  const rotation = record(data.rotation)
  only(rotation, ["maintenanceSeparated", "earlyRetireBlocked", "revocationApprovalChecked", "replaced"])
  if (rotation.maintenanceSeparated !== true) return
  const replaced = list(rotation.replaced).map(count)
  let batch = 0
  let prior: ReturnType<typeof inventory>
  const stages = []
  for (const raw of list(data.stages)) {
    const next = inventory(raw)
    if (!next) return
    const step = transition(prior, next)
    if (!step || step.stage === "replace" && replaced[batch++] !== step.changedContent) return
    if (step.stage === "revoke" && (rotation.revocationApprovalChecked !== true ||
      data.oldReadDenied !== true || data.oldWriteDenied !== true)) return
    stages.push(step)
    prior = next
  }
  if (stages.length < 2 || replaced.length !== batch) return
  const revoked = prior?.stage === "revoke"
  if (!revoked && ("oldReadDenied" in data || "oldWriteDenied" in data || "revocationApprovalChecked" in rotation)) return
  if ("earlyRetireBlocked" in rotation && (rotation.earlyRetireBlocked !== true || !prior?.total)) return
  // 撤销只限本次装配。库存为零不说明已撤销，更不能证明材料已退役。
  return { kind: "contentRotation", stages, revocation: revoked ? "local" : "unknown",
    earlyRetireBlocked: rotation.earlyRetireBlocked === true ? true : null } as const
}
