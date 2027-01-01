import { count, flag, list, only, record } from "./evidence.js"
import { measured } from "./trace.js"

// 宿主按本次装配逐项核原键、修订、系统时间和实际槽对应。进入图的只有计数和相对角色。
function snapshot(raw: unknown, rows: number) {
  const data = record(raw)
  only(data, ["sameKeys", "aligned", "oldCount", "newCount", "readNew", "dualWrite", "changedOld",
    "changedNew", "changedContent", "changedRevision", "changedRows", "filled", "pairedWrites",
    "verifiedBoth", "settled", "readChecks", "equivalentReads", "partialDenied", "conflict",
    "committed", "rolledBack", "overlap"])
  if (data.sameKeys !== true || data.aligned !== true) return
  const oldCount = count(data.oldCount)
  const newCount = count(data.newCount)
  const readNew = flag(data.readNew)
  const dualWrite = flag(data.dualWrite)
  const changedOld = count(data.changedOld)
  const changedNew = count(data.changedNew)
  const changedContent = count(data.changedContent)
  const changedRows = count(data.changedRows)
  const filled = measured(data.filled)
  const total = rows * 2
  if (oldCount !== total || newCount > total || readNew && newCount !== total ||
    changedRows > rows || changedContent < changedRows || changedContent > changedRows * 2 ||
    changedContent !== count(data.changedRevision) || changedOld > changedContent || changedNew > newCount) return

  const readChecks = measured(data.readChecks)
  const equivalentReads = measured(data.equivalentReads)
  const committed = measured(data.committed)
  const rolledBack = measured(data.rolledBack)
  const conflict = data.conflict ?? null
  if (conflict !== null && conflict !== "unique" && conflict !== "version" && conflict !== "revision") return
  const overlap = data.overlap === undefined ? null : flag(data.overlap)
  const partialDenied = data.partialDenied === undefined ? null : flag(data.partialDenied)
  if (partialDenied && newCount === total) return
  if (overlap && (!committed || !rolledBack)) return
  if (conflict && !overlap && (changedContent || changedNew || committed || filled !== null)) return
  if (committed !== null && (committed > 0) !== (changedRows > 0)) return
  const settled = data.settled === undefined ? null : flag(data.settled)
  const verifiedBoth = data.verifiedBoth === undefined ? null : flag(data.verifiedBoth)
  if (verifiedBoth && newCount !== total || changedRows && data.pairedWrites !== true ||
    !changedRows && "pairedWrites" in data) return
  return { oldCount, newCount, readNew, dualWrite, changedOld, changedNew, changedContent, changedRows,
    filled, settled, verifiedBoth, readChecks, equivalentReads, partialDenied, conflict, committed, rolledBack, overlap }
}

type Snapshot = NonNullable<ReturnType<typeof snapshot>>

// 仅核相邻快照的实际变化，不要求固定批数或切换次数。切换或退回须重新核对两槽。
function follows(before: Snapshot, after: Snapshot) {
  const added = after.newCount - before.newCount
  if (!before.dualWrite || added < 0 || added > after.changedNew) return false
  const switching = before.readNew !== after.readNew
  if (!after.dualWrite && (switching || !after.readNew)) return false
  if (switching || !after.dualWrite) {
    if (!after.verifiedBoth || !after.settled) return false
    if (after.changedContent || after.changedNew || after.filled !== null || after.conflict) return false
  }
  if (after.equivalentReads !== null && (!switching || before.readChecks === null || after.readChecks === null ||
    after.equivalentReads > Math.min(before.readChecks, after.readChecks))) return false
  if (after.changedRows) {
    return after.filled === null && after.changedNew <= after.changedContent &&
      after.changedNew >= after.changedOld && after.changedNew - after.changedOld <= added
  }
  // 补缺不动旧槽、内容、行版本及字段修订。已有新槽不能被重复覆盖。
  return added === after.changedNew && (after.filled ?? 0) === added
}

export function lookupRotation(data: Record<string, unknown>, buildId: string, operationId: string) {
  only(data, ["kind", "buildId", "operationId", "rows", "snapshots", "twoUniqueFirstOnly", "sameEquality",
    "unchangedContentGeneration", "revocationApproved", "oldReadRejected", "fallbackRejected"])
  if (data.kind !== "lookupRotation" || data.buildId !== buildId || data.operationId !== operationId ||
    data.twoUniqueFirstOnly !== true || data.sameEquality !== true || data.unchangedContentGeneration !== true) return
  const rows = count(data.rows)
  if (!rows || rows > 100) return
  const snapshots: Snapshot[] = []
  for (const raw of list(data.snapshots)) {
    const current = snapshot(raw, rows)
    if (!current) return
    const previous = snapshots.at(-1)
    if (previous) {
      if (!follows(previous, current)) return
    } else {
      // 启用双写时仍读旧槽，新槽必须为空。
      if (current.newCount || current.readNew || !current.dualWrite || current.changedRows ||
        current.filled !== null || current.equivalentReads !== null || current.conflict) return
    }
    snapshots.push(current)
  }
  const last = snapshots.at(-1)
  if (!last) return
  // 旧槽可能仍有库存。仅确认本装配已停用，不能证明清退、销毁或跨进程恢复。
  if (!last.dualWrite) {
    if (data.revocationApproved !== true || data.oldReadRejected !== true || data.fallbackRejected !== true) return
  } else if ("revocationApproved" in data || "oldReadRejected" in data || "fallbackRejected" in data) return
  return { kind: "lookupRotation", snapshots, revocation: last.dualWrite ? "unknown" : "local" } as const
}
