import type { SourceSpan } from "@nowui/compiler"
import type { ServiceCall } from "./assembly.js"
import type { VariantBranch } from "./command.js"
import type { operation, OperationOrigin } from "./operation.js"

type Operation = ReturnType<typeof operation> & { serviceCalls?: ServiceCall[] }

/** 记录一处可能的写入。根操作承接授权，model 和 execute 指向实际写入的模型与终点。 */
export interface WriteSite {
  role: "writeTarget"
  operation: OperationOrigin
  model: OperationOrigin["model"]
  stage: "insertParent" | "insertChild" | "insert" | "update" | "delete"
  span: SourceSpan
  execute: SourceSpan
  branch?: VariantBranch
  serviceCalls?: ServiceCall[]
  lock?: NonNullable<Operation["lock"]>
}

/** 供共同锁核对和模型反查共用。一个创建涉及两个目标，一次互斥更新只会选中其中一支。 */
export function selectedWrites(operations: Iterable<Operation>) {
  const sites: WriteSite[] = []
  for (const entry of operations) {
    const { origin, batch, variant, serviceCalls, lock } = entry
    const root = { role: "writeTarget" as const, operation: origin, ...(serviceCalls && { serviceCalls }) }
    if ("creation" in entry) {
      const { parent, child } = entry.creation
      sites.push({ ...root, stage: "insertParent", model: parent.model, span: parent.span, execute: parent.execute })
      sites.push({ ...root, stage: "insertChild", model: child.model, span: child.span, execute: child.execute })
    } else if ("save" in entry) {
      for (const stage of ["delete", "insert"] as const) {
        const { span, execute } = entry.save[stage]
        sites.push({ ...root, stage, model: origin.model, span, execute, lock: entry.lock })
      }
    } else if (variant) {
      for (const branch of variant.branches) {
        sites.push({ ...root, stage: "update", model: origin.model, span: branch.batch.span, execute: branch.execute, branch })
      }
    } else if (batch) {
      sites.push({ ...root, stage: origin.kind === "delete" ? "delete" : "update",
        model: origin.model, span: batch.span, execute: origin.execute, ...(lock && { lock }) })
    }
  }
  return sites
}
