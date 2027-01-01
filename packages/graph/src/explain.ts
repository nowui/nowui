import { count, flag, list, record, text } from "./evidence.js"
import { currencyCheck, requiresCurrencyCheck } from "./currency-trace.js"
import type { operation } from "./operation.js"
import { measured, readSource, statement, writeConditions } from "./trace.js"
import { recordedBranch, writeColumns } from "./write-trace.js"

const nodeTypes = new Set([
  "Aggregate", "Bitmap Heap Scan", "Bitmap Index Scan", "Function Scan", "Gather", "Gather Merge",
  "Hash", "Hash Join", "Incremental Sort", "Index Only Scan", "Index Scan", "Limit", "LockRows", "Materialize",
  "Memoize", "Merge Join", "ModifyTable", "Nested Loop", "Result", "Seq Scan", "Sort", "Subquery Scan", "WindowAgg",
])
const methods = new Set(["top-N heapsort", "quicksort", "external sort", "external merge"])
const measurements = [
  "Actual Rows", "Actual Loops", "Rows Removed by Filter", "Rows Removed by Join Filter",
  "Shared Hit Blocks", "Shared Read Blocks", "Temp Read Blocks", "Temp Written Blocks",
]

function method(value: unknown) {
  const name = text(value)
  return methods.has(name) ? name : "Other"
}

function sortGroup(raw: unknown) {
  if (raw == null) return null
  const item = record(raw)
  const sorts = list(item["Sort Methods Used"])
  if (sorts.length > 4) throw new RangeError("排序方式超出样本范围")
  function space(raw: unknown) {
    if (raw == null) return null
    const values = record(raw)
    return {
      "Average Sort Space Used": measured(values["Average Sort Space Used"]),
      "Peak Sort Space Used": measured(values["Peak Sort Space Used"]),
    }
  }
  return {
    "Group Count": measured(item["Group Count"]), "Sort Methods Used": sorts.map(method),
    "Sort Space Memory": space(item["Sort Space Memory"]), "Sort Space Disk": space(item["Sort Space Disk"]),
  }
}

// 节点只交付运行时允许的枚举和数值。原文、排序键和条件可能包含用户数据。
function metrics(raw: Record<string, unknown>, analyzed: boolean) {
  const type = text(raw["Node Type"])
  const values: Record<string, unknown> = { "Node Type": nodeTypes.has(type) ? type : "Other" }
  for (const key of ["Plan Rows", "Total Cost", ...measurements]) {
    const value = raw[key]
    if (value != null && (typeof value !== "number" || !(value >= 0 && value <= Number.MAX_SAFE_INTEGER))) {
      throw new TypeError("无效的节点数值")
    }
    if (!analyzed && value != null && measurements.includes(key)) throw new TypeError("估算中出现实测值")
    values[key] = value ?? null
  }
  if (analyzed && type === "Sort") {
    const space = raw["Sort Space Type"]
    if (space != null && space !== "Memory" && space !== "Disk") throw new TypeError("排序空间类型无效")
    values["Sort Method"] = raw["Sort Method"] == null ? null : method(raw["Sort Method"])
    values["Sort Space Type"] = space ?? null
    values["Sort Space Used"] = measured(raw["Sort Space Used"])
  }
  if (analyzed && type === "Incremental Sort") {
    values["Full-sort Groups"] = sortGroup(raw["Full-sort Groups"])
    values["Pre-sorted Groups"] = sortGroup(raw["Pre-sorted Groups"])
  }
  return values
}

function gap(reason: string) {
  return { kind: "gap" as const, reason }
}

type Target = ReturnType<typeof operation>

/** 编号只在该份采样内有效。按父下标展开最多 256 个节点，避免把整棵树复制到每页。 */
function nodesOf(plans: unknown[], analyzed: boolean) {
  if (plans.length > 256) throw new RangeError("采样节点超过预算")
  const queue = plans.map((raw, planIndex) => ({
    raw: record(raw).root, planIndex, parentIndex: null as number | null,
  }))
  const nodes = []
  for (const [index, { raw, planIndex, parentIndex }] of queue.entries()) {
    const node = record(raw)
    const children = node.Plans === undefined ? [] : list(node.Plans)
    if (queue.length + children.length > 256) throw new RangeError("采样节点超过预算")
    nodes.push({ index, planIndex, parentIndex, metrics: metrics(node, analyzed) })
    for (const child of children) queue.push({ raw: child, planIndex, parentIndex: index })
  }
  return nodes
}

export function explain(target: Target, buildId: string, sampleId: string, verificationId: string,
  sample: Record<string, unknown> | null | undefined) {
  if (sample === undefined) return gap("sample-not-found")
  if (sample === null) return gap("conflicting-sample")
  if (sample.kind !== "explain" || sample.traceId !== undefined || sample.sampleId !== sampleId ||
    sample.buildId !== buildId || sample.operationId !== target.origin.id) return gap("sample-mismatch")
  if (sample.verificationId !== verificationId) return gap("sample-verification-mismatch")
  try {
    return link(target, sample, sampleId, verificationId)
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return gap("invalid-sample")
    throw error
  }
}

function link(target: Target, sample: Record<string, unknown>, sampleId: string, verificationId: string) {
  if (sample.resultCheck !== undefined) return gap("sample-result-conflict")
  const analyzed = flag(sample.analyzed)
  const inputCount = count(sample.inputCount)
  const before = list(sample.preparation)
  const targets = list(sample.plans)
  const preparationSqlCount = measured(sample.preparationSqlCount)
  const preparationDriverCallCount = measured(sample.preparationDriverCallCount)
  const explainSqlCount = measured(sample.explainSqlCount)
  if (preparationSqlCount !== null && preparationSqlCount !== before.length ||
    explainSqlCount !== null && explainSqlCount !== targets.length) return gap("sample-count-mismatch")

  const { kind } = target.origin
  const branch = recordedBranch(target, sample.branchIndex)
  if (typeof branch === "string") return gap(branch)
  if (target.variant && !branch) return gap("branch-unrecorded")
  const batch = branch?.batch ?? target.batch
  if (analyzed) {
    const summary = kind === "aggregateQuery" || kind === "totalQuery"
    const supported = kind === "query" || kind === "groupedQuery" || summary
    if (!supported || targets.length !== 1 || inputCount !== 1 ||
      before.length > (kind === "groupedQuery" ? 2 : 0)) return gap("sample-stage-mismatch")
    if (summary && preparationDriverCallCount) return gap("sample-count-mismatch")
  } else if (kind !== "command" && !branch || !batch || inputCount < batch.minItems ||
    inputCount > batch.maxItems || before.length || !targets.length || targets.length > inputCount + 1) {
    return gap("estimate-mismatch")
  }

  const preparation = []
  for (const [index, raw] of before.entries()) {
    const item = record(raw)
    const observed = statement(item)
    const source = readSource(target, index, observed, item.conditionIndexes)
    if ("kind" in source) return source
    preparation.push({ ...observed, ...source })
  }

  const seen = new Set<number>()
  const plans = []
  let preRead: ReturnType<typeof currencyCheck>
  for (const raw of targets) {
    const item = record(record(raw).statement)
    const observed = statement(item)
    if (observed.rowCount !== null || observed.matchedIndexes.length || item.currencyChecks !== undefined) {
      return gap("sample-result-conflict")
    }
    const guards = analyzed ? {} : writeConditions(target, observed, item.conditionIndexes)
    if ("kind" in guards) return guards
    if (!analyzed && !plans.length && observed.kind === "currencyCheck") {
      preRead = currencyCheck(target, observed, undefined, inputCount, "estimate", branch)
      if (!preRead) return gap("estimate-mismatch")
      plans.push({ ...preRead.statement, ...guards })
      continue
    }
    if (analyzed) {
      const source = readSource(target, before.length, observed, item.conditionIndexes)
      if ("kind" in source) return source
      // 排序表达式和上限来自同版声明，排序方法和实际行数只读样本节点。
      const aggregateSource = "aggregate" in target && target.aggregate
        ? { ...target.aggregate, orderBy: target.uses.filter(use => use.role === "order") }
        : "total" in target ? target.total : undefined
      plans.push({ ...observed, ...source, ...(aggregateSource && { aggregateSource }) })
    } else {
      const source = writeColumns(target, observed.kind, observed.columns, branch)
      if (!source || !observed.inputIndexes.length) return gap("estimate-mismatch")
      if (branch && observed.inputIndexes.length !== inputCount) return gap("branch-input-mismatch")
      if (!preRead && requiresCurrencyCheck(branch?.uses ?? target.uses, source.paths)) {
        return gap("incomplete-estimate")
      }
      for (const i of observed.inputIndexes) {
        if (i >= inputCount || seen.has(i)) return gap("invalid-input-index")
        if (preRead && !preRead.agrees(i, source.paths)) return gap("estimate-mismatch")
        seen.add(i)
      }
      plans.push({ ...observed, ...source, ...guards })
    }
  }
  if (!analyzed && seen.size !== inputCount) return gap("incomplete-estimate")
  return {
    kind: "explain" as const, sampleId, verificationId, analyzed, inputCount,
    ...(branch && { branchIndex: branch.index }),
    preparationSqlCount, preparationDriverCallCount, preparation,
    explainSqlCount, explainDriverCallCount: measured(sample.explainDriverCallCount), plans,
    nodes: nodesOf(targets, analyzed),
  }
}
