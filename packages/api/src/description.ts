import type { receiptCandidate } from "./candidate.js"
import { maxBytes } from "./json.js"
import { maxColumnGroups, type Batch } from "./submit.js"

type Candidate = Pick<ReturnType<typeof receiptCandidate>, "context" | "operations">

function batch(input: Batch) {
  const changes = input.fields.filter(field => field.optional).map(field => field.name)
  return {
    ...input, optional: false, nullable: false, uniqueBy: input.fields[0]!.name,
    ...(input.kind === "batchUpdate" ? { maxColumnGroups } : {}),
    ...(changes.length ? { atLeastOneOf: changes } : {})
  }
}

function controls({ input, output }: Candidate["operations"][number]) {
  switch (input.kind) {
    case "none": return input
    case "uuid":
    case "uuidArray": return { ...input, optional: false, nullable: false }
    case "batchCreate": return {
      ...input, optional: false, nullable: false, maxColumnGroups,
      child: { ...input.child, optional: false, nullable: false }
    }
    case "batchUpdate":
    case "batchDelete": return batch(input)
    case "variantUpdate": return {
      kind: input.kind, name: input.name, optional: false, nullable: false, tag: input.tag,
      branches: input.branches.map(branch => ({ name: branch.name, input: batch(branch.input) }))
    }
    case "page":
    case "cursorPage": {
      const size = {
        name: "pageSize", kind: "integer", optional: true, nullable: false,
        min: input.minPageSize, max: input.maxPageSize, default: input.defaultPageSize
      }
      if (input.kind === "cursorPage") {
        if (output.kind !== "cursorPage") throw new Error("游标分页缺少对应的响应合同")
        const cursor = { name: "cursor", kind: "text", optional: true, nullable: false, maxLength: output.next.maxLength }
        return { kind: input.kind, fields: [cursor, size] }
      }
      const index = {
        name: "pageIndex", kind: "integer", optional: true, nullable: false,
        min: input.minPageIndex, max: input.maxPageIndex, default: input.defaultPageIndex
      }
      return { kind: input.kind, fields: [index, size, ...input.fields], maxOffset: input.maxOffset }
    }
  }
}

// 只描述已核对的公开合同。操作身份由同一候选的映射按公开名称关联。
export function description({ context, operations }: Candidate) {
  return {
    formatVersion: 1, candidateId: context.candidateId, maxRequestBytes: maxBytes, maxResponseBytes: maxBytes,
    operations: operations.map(op => ({
      name: op.name, kind: op.kind, input: controls(op), output: op.output,
      ...("declaredError" in op
        ? { errors: op.errors.filter(code => code !== op.declaredError), declaredError: op.declaredError }
        : { errors: op.errors })
    }))
  }
}
