import assert from "node:assert/strict"
import { test } from "node:test"
import { protection, reportsOnly } from "../dist/protection.js"
import { inputPaths, writeColumns, writeItem } from "../dist/write-trace.js"
import { collectRecords, execution } from "../dist/trace.js"
import { explain } from "../dist/explain.js"
import { keyEvidence, keyGroups, partialEvidence } from "../dist/keys.js"
import { currencyProjections, currencyUpdates } from "../dist/decimal.js"
import { constraints } from "../dist/constraints.js"

// 仅验证记录核对规则。合成反例不能作为数据库执行或性能证据。
const integer = { kind: "integer", name: "integer" }
const target = {
  origin: { id: "op", kind: "command" },
  batch: { minItems: 1, maxItems: 3 },
  uses: [
    { role: "write", field: { name: "title" }, path: "action.set[0]" },
    { role: "write", field: { name: "count" }, path: "action.set[1]" },
  ],
}

const rollback = {
  buildId: "build", operationId: "op", traceId: "attempt", outcome: "rolledBack",
  inputCount: 3, sqlCount: 2,
  statements: [
    { kind: "update", columns: ["count"], inputIndexes: [2, 0], matchedIndexes: [0, 2] },
    { kind: "update", columns: ["title"], inputIndexes: [1], matchedIndexes: [] },
  ],
}

test("独立预览采样分开准备读取与目标节点，不转交原计划或补造计数", () => {
  const query = {
    origin: { id: "op", kind: "groupedQuery", execute: "page" },
    grouped: { aggregate: { span: "sum" }, preview: { span: "preview" } },
    uses: [
      { role: "read", field: { name: "id" }, stages: ["parentPage"], path: "page" },
      { role: "aggregate", field: integer, stages: ["groupTotals"], path: "sum" },
      { role: "read", field: { name: "title" }, stages: ["groupPreview"], path: "preview" },
      { role: "filter", path: "predicate" },
    ],
  }
  const read = (kind, column) => ({
    kind, columns: [column], inputIndexes: [], matchedIndexes: [], conditionIndexes: [0],
    parameterCount: 3, bindingElementCount: 12,
  })
  const preparation = [
    { ...read("parentPage", "id"), rowCount: 2 }, { ...read("groupTotals", integer.name), rowCount: 2 },
  ]
  const root = {
    "Node Type": "Incremental Sort", "Actual Rows": 4, "Actual Loops": 1, "Sort Key": ["private"],
    "Full-sort Groups": {
      "Group Count": 2, "Sort Methods Used": ["quicksort", "private"],
      "Sort Space Memory": { "Average Sort Space Used": 10, "Peak Sort Space Used": 12 },
    },
    Plans: [{ "Node Type": "Sort", "Sort Method": "external merge", "Sort Space Type": "Disk",
      "Sort Space Used": 20, "Temp Read Blocks": 0, Filter: "private" }],
  }
  const plans = [{ statement: read("groupPreview", "title"), root }]
  const sample = {
    kind: "explain", buildId: "build", operationId: "op", verificationId: "v", sampleId: "s", inputCount: 1,
    analyzed: true, plans, preparation, preparationSqlCount: 2, preparationDriverCallCount: 2, explainSqlCount: 1,
  }
  const check = changes => explain(query, "build", "s", "v", { ...sample, ...changes })
  const result = check()
  assert.equal(result.kind, "explain")
  assert.equal(result.explainDriverCallCount, null)
  assert.deepEqual(result.preparation.map(s => s.execute), ["page", "sum"])
  assert.equal(result.plans[0].execute, "preview")
  assert.equal(result.plans[0].rowCount, null)
  assert.equal(result.nodes[1].parentIndex, 0)
  assert.equal(result.nodes[1].metrics["Sort Space Used"], 20)
  assert.equal(result.nodes[1].metrics["Temp Read Blocks"], 0)
  assert.equal(result.nodes[1].metrics["Temp Written Blocks"], null)
  assert.equal(result.nodes[0].metrics["Full-sort Groups"]["Sort Space Memory"]["Peak Sort Space Used"], 12)
  assert.ok(!JSON.stringify(result).includes("private"))
  assert.equal(check({ verificationId: "other" }).reason, "sample-verification-mismatch")
  assert.equal(check({ buildId: "other" }).reason, "sample-mismatch")
  assert.equal(check({ preparation: [...preparation].reverse() }).reason, "read-stage-mismatch")
  assert.equal(check({ explainSqlCount: 2 }).reason, "sample-count-mismatch")
  root.Plans = Array(256).fill({ "Node Type": "Result" })
  assert.equal(check().reason, "invalid-sample")
})

test("更新只交付各组估算，冲突、漏项和混入命中证据均不可采信", () => {
  const sample = {
    kind: "explain", buildId: "build", operationId: "op", verificationId: "v", sampleId: "s", inputCount: 3,
    analyzed: false, preparation: [], plans: rollback.statements.map(s => ({
      statement: { ...s, matchedIndexes: [] }, root: { "Node Type": "ModifyTable", "Plan Rows": 1, "Total Cost": 5.3 },
    })),
  }
  const check = () => explain(target, "build", "s", "v", sample)
  assert.deepEqual(check().plans.map(plan => plan.paths), [["action.set[1]"], ["action.set[0]"]])
  assert.equal(check().nodes[0].metrics["Actual Rows"], null)
  assert.equal(execution(target, "build", { ...rollback, ...sample }).reason, "trace-mismatch")
  sample.plans[1].root["Actual Rows"] = 1
  assert.equal(check().reason, "invalid-sample")
  sample.plans.pop()
  assert.equal(check().reason, "incomplete-estimate")
  sample.plans[0].statement.matchedIndexes.push(0)
  assert.equal(check().reason, "sample-result-conflict")
})

test("拒绝串用父子下标、错列及漏项，未发出的组与已命中后回滚分开", () => {
  const bounds = { minItems: 0, maxItems: 5 }
  const plan = { parent: bounds, child: bounds, maxTotalItems: 5 }
  const paths = [[0], [1], [0, 0], [0, 1], [1, 0]]
  assert.deepEqual(inputPaths(plan, 5, paths), paths)
  for (const wrong of [[[0], [1, 0]], [[0], [0, 1]], [[0], [0, 0], [0, 0]], [[0], [0, 0], [1]]]) {
    assert.equal(inputPaths(plan, wrong.length, wrong), null)
  }
  const uses = [
    { path: "a", insert: "insertChild", field: { id: "key", name: "key" }, keySource: { id: "parent" } },
    { path: "b", insert: "insertChild", input: { optional: true }, field: { id: "f", name: "f", createDefault: null } },
  ]
  const target = { origin: { kind: "create" }, creation: plan, uses }
  assert.equal(writeColumns(target, "insertChild", ["f", "key"]), null)
  const columns = writeColumns(target, "insertChild", ["key"])
  assert.deepEqual(columns.defaulted, ["b"])
  const statements = [{ ...columns, inputIndexes: [4], matchedIndexes: [4] }]
  const last = writeItem([1, 0], 5, paths, statements, "rolledBack", uses)
  assert.equal(last.parentInputIndex, 1)
  assert.equal(last.matched, true)
  assert.equal(last.effect, "rolledBack")
  assert.deepEqual(last.fields[0].keySource, { fieldId: "parent", inputIndex: 1 })
  assert.equal(last.fields[1].source, "create-default")
  assert.equal(writeItem([0, 0], 5, paths, statements, "rolledBack", uses).kind, "not-executed")
})

test("文本创建默认值按码点核对，保留空串、原文和显式空值的区别", () => {
  function column(initial, maxLength = 4, nullable = true) {
    const field = { kind: "text", nullable }
    constraints(field, { maxLength, default: initial })
    return field
  }
  assert.ok(!("createDefault" in column(null)))
  assert.equal(column("null").createDefault, null)
  for (const text of ["", " ", "null", "😀"]) assert.equal(column({ text }, 4, false).createDefault, text)
  for (const initial of [{ text: null }, { text: 0 }, { text: "a\0" }, { text: "\ud800" },
    { text: "😀😀😀😀a" }, { text: "", integer: 0 }, { boolean: false }]) {
    assert.throws(() => column(initial))
  }
  assert.throws(() => column("null", 4, false))
  for (const initial of [null, "null", { text: "😀".repeat(4096) }]) {
    assert.equal(column(initial, 4096).maxLength, 4096)
    assert.throws(() => column(initial, 4097), /长度上限/)
  }
  assert.throws(() => constraints({ kind: "boolean" }, { default: { text: "true" } }))
})

test("整数边界和创建默认值按类型核对，缺省创建和显式提供使用不同来源", () => {
  function column(kind, initial, limits = {}, nullable = true) {
    const field = { kind, nullable, name: kind, id: kind }
    constraints(field, { min: null, ...limits, default: initial })
    return field
  }
  const range = { min: -8, max: 12 }
  assert.ok(!("createDefault" in column("integer", null)))
  assert.equal(column("integer", "null").createDefault, null)
  for (const value of [-8, 12]) assert.equal(column("integer", { integer: value }, range).createDefault, value)
  for (const value of [-9, 13, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => column("integer", { integer: value }, range))
  }
  assert.throws(() => column("integer", null, { min: 1, max: 0 }))
  assert.throws(() => column("integer", { boolean: false }))
  assert.throws(() => column("boolean", { integer: 0 }))
  assert.throws(() => column("boolean", "null", {}, false))
  const fields = [column("integer", { integer: 0 }, range), column("boolean", { boolean: false }),
    column("text", { text: "" }, { maxLength: 4 })]
  assert.deepEqual(fields.map(f => f.createDefault), [0, false, ""])
  const uses = [
    { insert: "insertChild", field: { name: "id" }, path: "key" },
    ...fields.map(field => ({ field, insert: "insertChild", path: field.name, input: { optional: true }, permission: "write" })),
  ]
  const create = { origin: { kind: "create" }, creation: { child: {} }, uses }
  function sources(columns) {
    const statement = { ...writeColumns(create, "insertChild", columns), inputIndexes: [1], matchedIndexes: [1] }
    return writeItem([0, 0], 2, [[0], [0, 0]], [statement], "committed", uses).fields.slice(1)
      .map(field => [field.source, field.permission])
  }
  assert.deepEqual(sources(["id"]), fields.map(() => ["create-default", undefined]))
  assert.deepEqual(sources(["id", "integer", "boolean", "text"]), fields.map(() => ["input", "write"]))
})

test("按分组的原项核对命中和赋值，不把命中或提交未知当成已提交", () => {
  const result = execution(target, "build", rollback)
  assert.equal(result.outcome, "rolledBack")
  assert.equal(result.sqlCount, 2)
  assert.deepEqual(result.statements[0].paths, ["action.set[1]"])
  assert.deepEqual(result.statements[0].omitted, ["action.set[0]"])
  assert.deepEqual(result.statements[0].matchedIndexes, [0, 2])
  const first = execution(target, "build", rollback, [0]).item
  assert.equal(first.matched, true)
  assert.equal(first.effect, "rolledBack")
  assert.deepEqual(first.fields.map(field => field.path), ["action.set[1]"])
  assert.equal(writeColumns(target, "update", ["count", "title"]), null)
  const denied = { ...rollback, outcome: "rejected", sqlCount: 0, statements: [] }
  assert.equal(execution(target, "build", denied, [0]).item.kind, "not-executed")
  assert.equal(execution(target, "build", { ...rollback, outcome: "committed" }).reason, "incomplete-commit")
  const unknown = structuredClone(rollback)
  unknown.statements[1].matchedIndexes = [1]
  unknown.outcome = "unknown"
  assert.equal(execution(target, "build", unknown).outcome, "unknown")
  unknown.statements[1].matchedIndexes = [0]
  assert.equal(execution(target, "build", unknown).reason, "invalid-match")
})

test("命令核验、事务和响应分别举证，按主键排序的更新不能从原下标猜测结果次序", () => {
  const command = { ...target, result: { name: "rows", order: "keyAsc" } }
  const trace = structuredClone(rollback)
  trace.statements[1].matchedIndexes = [1]
  const inspect = changes => execution(command, "build", { ...trace, ...changes }, [2])
  const committed = { outcome: "committed", resultCount: 3, responseBytes: 138 }
  const passed = inspect({ ...committed, resultCheck: "passed" })
  assert.deepEqual(passed.item.result, { name: "rows", index: null })
  assert.equal(passed.resultDelivery, "responseRecorded")
  assert.equal(inspect(committed).resultCheck, "unrecorded")
  assert.equal(inspect(committed).item.result, undefined)
  assert.equal(inspect({ outcome: "committed", resultCheck: "passed" }).resultDelivery, "unrecorded")
  for (const outcome of ["rolledBack", "unknown"]) {
    const result = inspect({ outcome, resultCheck: "passed", responseBytes: 20 })
    assert.equal(result.resultCheck, "passed")
    assert.equal(result.resultDelivery, "notReturned")
    assert.equal(result.item.result, undefined)
  }
  assert.equal(inspect({ resultCheck: "failed" }).resultCheck, "failed")
  assert.equal(inspect({ ...committed, resultCheck: "failed" }).reason, "result-check-conflict")
  assert.equal(inspect({ resultCheck: "failed", protectionCheckCount: 1 }).reason, "result-check-conflict")
  assert.equal(inspect({ resultCheck: "other" }).reason, "result-check-conflict")
  assert.equal(inspect({ resultCheck: "failed", resultCount: 0 }).reason, "result-count-mismatch")
  assert.equal(inspect({ ...committed, responseBytes: 0 }).reason, "response-size-mismatch")
  assert.equal(inspect({ outcome: "rejected", sqlCount: 0, statements: [] }).resultCheck, "notReached")
  assert.equal(execution(target, "build", trace).resultDelivery, "noOutput")
  assert.equal(execution(target, "build", { ...trace, resultCheck: "passed" }).reason, "unexpected-result-check")
  trace.statements[1].matchedIndexes = []
  assert.equal(inspect({}).resultCheck, "unrecorded")
  trace.statements[1].rowCount = 0
  assert.equal(inspect({}).resultCheck, "notReached")
  assert.equal(inspect({ resultCheck: "passed" }).reason, "result-check-conflict")
})

test("创建结果按原父项归属，子项只参与整批命中与提交检查", () => {
  const bounds = { minItems: 0, maxItems: 3 }
  const create = {
    origin: { id: "op", kind: "create" }, result: { name: "parents", order: "parentInput" },
    creation: { parent: bounds, child: bounds, maxTotalItems: 3 },
    uses: ["insertParent", "insertChild"].map(insert => ({ insert, path: insert, field: { name: "id" } })),
  }
  const trace = {
    ...rollback, outcome: "committed", resultCheck: "passed", resultCount: 2, responseBytes: 110,
    inputPaths: [[0], [1], [0, 0]], statements: [
      { kind: "insertParent", columns: ["id"], inputIndexes: [0, 1], matchedIndexes: [1, 0] },
      { kind: "insertChild", columns: ["id"], inputIndexes: [2], matchedIndexes: [2] },
    ],
  }
  const inspect = path => execution(create, "build", trace, path)
  assert.deepEqual(inspect([1]).item.result, { name: "parents", index: 1 })
  assert.equal(inspect([0, 0]).item.result, undefined)
  const { resultCount, responseBytes, ...withoutResponse } = trace
  const saved = execution(create, "build", withoutResponse, [1])
  assert.equal(saved.item.effect, "committed")
  assert.equal(saved.resultCheck, "passed")
  assert.equal(saved.resultDelivery, "unrecorded")
  assert.equal(saved.item.result, undefined)
  assert.equal(execution(create, "build", { ...withoutResponse, responseBytes: 0 }).reason, "response-size-mismatch")
  trace.resultCount = 3
  assert.equal(inspect([1]).reason, "result-count-mismatch")
  delete trace.resultCount
  trace.statements[1].matchedIndexes = []
  assert.equal(inspect([1]).reason, "incomplete-commit")
})

test("记录缺失、版本错配、次数不符和同一追踪号冲突都不能据此归因", () => {
  assert.equal(execution(target, "build", undefined).reason, "trace-not-found")
  assert.equal(execution(target, "new", rollback).reason, "trace-mismatch")
  const bad = { ...rollback, sqlCount: 1 }
  assert.equal(execution(target, "build", bad).reason, "sql-count-mismatch")
  const traces = collectRecords("traceId", new Set(["attempt"]), [rollback, bad])
  assert.equal(execution(target, "build", traces.get("attempt")).reason, "conflicting-trace")
})

test("更新和删除早拒时保留超限项数，零项或缺少计数不能证明请求里没有原项", () => {
  for (const kind of ["command", "delete"]) {
    const operation = { origin: { id: "op", kind }, batch: { minItems: 1, maxItems: 100 }, uses: [] }
    const trace = {
      buildId: "build", operationId: "op", traceId: "t", outcome: "rejected", verificationStatus: "notReached",
      sqlCount: 0, driverCallCount: 0, protectionCheckCount: 0, statements: [],
    }
    const read = changes => execution(operation, "build", { ...trace, ...changes }, [100])
    const oversized = read({ inputCount: 101 })
    assert.equal(oversized.inputCount, 101)
    assert.deepEqual(oversized.item, { kind: "not-executed", inputIndex: 100 })
    const zero = read({ inputCount: 0 })
    assert.equal(zero.inputCount, 0)
    assert.equal(zero.inputCountScope, "processed")
    assert.equal(zero.item.reason, "input-count-unrecorded")
    const missing = read({})
    assert.equal(missing.inputCount, null)
    assert.equal(missing.outcome, "rejected")
    assert.equal(missing.sqlCount, 0)
    assert.equal(missing.item.reason, "input-count-unrecorded")
    assert.equal(read({ outcome: "committed" }).reason, "input-count-unrecorded")
  }
})

test("逐项校验拒绝只定位原更新数组的已记下标，与查询下标和响应字节无关", () => {
  const batch = { items: "rows", minItems: 2, maxItems: 100, recovery: null }
  const direct = { ...target, batch }
  const service = { ...direct, serviceCalls: [{}] }
  const receipt = { ...target, batch: { ...batch, recovery: "receipt", recoverySpan: {} } }
  const rejected = {
    buildId: "build", operationId: "op", traceId: "t", outcome: "rejected", inputCount: 100,
    invalidInputIndex: 99, sqlCount: 0, driverCallCount: 0, protectionCheckCount: 0, statements: [],
    capacity: { role: "online", decision: "admitted" }, verificationStatus: "notReached",
  }
  const checked = { verificationStatus: "checked", verificationId: "v", verificationAllowed: true }
  const read = (op, patch) => execution(op, "build", { ...rejected, ...patch }, [0])
  for (const found of [read(direct, checked), read(service, { ...checked, responseBytes: 30 }),
    read(direct), read(receipt)]) {
    assert.equal(found.invalidInputIndex, 99)
    assert.equal(found.invalidInputPath, "rows[99]")
    assert.deepEqual(found.item, { kind: "not-executed", inputIndex: 0 })
  }
  const old = read(direct, { invalidInputIndex: undefined })
  assert.equal(old.kind, "execution")
  assert.equal("invalidInputPath" in old, false)
  assert.equal(read(service).reason, "invalid-rejection-index")
  assert.equal(read(receipt, checked).reason, "invalid-rejection-index")
  const lookup = { ...rejected, receiptLookup: true, inputCount: 0, capacity: { role: "recovery", decision: "admitted" } }
  assert.equal(execution(receipt, "build", lookup).reason, "receipt-lookup-conflict")
  assert.equal(read({ ...direct, origin: { ...target.origin, kind: "delete" } }, checked).kind, "gap")
  for (const patch of [
    { invalidInputIndex: -1 }, { invalidInputIndex: 100 }, { invalidInputIndex: 1.5 }, { invalidInputIndex: "1" },
    { inputCount: 1, invalidInputIndex: 0 }, { inputCount: 101 }, { branchIndex: 0 }, { operationId: "other" },
    { ...checked, verificationAllowed: false }, { outcome: "rolledBack" }, { ...checked, driverCallCount: 1 },
    { driverCallCount: undefined }, { protectionCheckCount: undefined }, { ...checked, protectionCheckCount: 1 },
    { groupCount: 1 }, { ...checked, connection: { waitMicros: 0, heldMicros: 1, disposition: "returned" } },
    { capacity: { role: "online", decision: "hot" } }, { sqlCount: 1, statements: [{}] },
  ]) assert.equal(read(direct, patch).kind, "gap")
  const variant = { ...target, origin: { ...target.origin, kind: "variantCommand" },
    variant: { source: "choice", branches: [{ index: 0, batch }] } }
  const legacy = { verificationStatus: undefined, driverCallCount: undefined, protectionCheckCount: undefined }
  assert.equal(read(variant, legacy).reason, "branch-unrecorded")
  assert.equal(read(variant, { ...legacy, branchIndex: 0 }).invalidInputPath, "choice.rows[99]")
})

test("业务连接的等待和占用只取本次记录，连接去向不能代替提交结果", () => {
  const check = (connection, changes) => execution(target, "build", { ...rollback, connection, ...changes })
  assert.equal(check().connection, null)
  const usage = { waitMicros: 0, heldMicros: 31, disposition: "returned" }
  const result = check({ ...usage, extra: "private" }, { driverCallCount: 2, protectionCheckCount: 0 })
  assert.deepEqual(result.connection, usage)
  assert.equal(result.outcome, "rolledBack")
  assert.equal(result.driverCallCount, 2)
  assert.equal(result.protectionCheckCount, 0)
  const lost = check({ ...usage, disposition: "discarded" }, { outcome: "unknown" })
  assert.equal(lost.outcome, "unknown")
  assert.equal(lost.connection.disposition, "discarded")
  for (const invalid of [{ heldMicros: -1 }, { heldMicros: 0.5 }, { waitMicros: undefined },
    { waitMicros: Number.MAX_SAFE_INTEGER + 1 }, { disposition: "unknown" }]) {
    assert.equal(check({ ...usage, ...invalid }).reason, "invalid-connection")
  }
  assert.equal(check(usage, { outcome: "rejected", verificationStatus: "notReached",
    sqlCount: 0, statements: [] }).reason, "verification-conflict")
})

test("参数槽、数组元素、返回行和交付量各用各的记录，未观测时不补零", () => {
  const incomplete = execution(target, "build", rollback)
  assert.equal(incomplete.driverCallCount, null)
  assert.equal(incomplete.groupCount, null)
  assert.equal(incomplete.statements[0].rowCount, null)
  const trace = structuredClone(rollback)
  trace.driverCallCount = 2
  trace.groupCount = 2
  trace.responseBytes = 19
  Object.assign(trace.statements[0], { parameterCount: 3, bindingElementCount: 6, rowCount: 2 })
  Object.assign(trace.statements[1], { parameterCount: 3, bindingElementCount: 3, rowCount: 0 })
  const failed = execution(target, "build", trace)
  assert.equal(failed.statements[0].parameterCount, 3)
  assert.equal(failed.statements[0].bindingElementCount, 6)
  assert.equal(failed.statements[1].rowCount, 0)
  assert.equal(failed.resultCount, null)
  assert.equal(failed.responseBytes, 19)
  trace.statements[1].matchedIndexes = [1]
  trace.statements[1].rowCount = 1
  const committed = execution(target, "build", { ...trace, outcome: "committed", resultCount: 0, responseBytes: 0 })
  assert.equal(committed.resultCount, 0)
  assert.equal(committed.responseBytes, 0)
})

test("回滚后仍区分明确未命中、返回不完整和核对中断，矛盾计数不能证明命中", () => {
  const trace = structuredClone(rollback)
  const inspect = () => execution(target, "build", trace, [1])
  assert.equal(inspect().item.matched, null)
  trace.statements[1].rowCount = 1
  assert.equal(inspect().item.matched, null)
  trace.statements[1].rowCount = 0
  assert.equal(inspect().item.matched, false)
  trace.statements[1].matchedIndexes = [1]
  assert.equal(inspect().reason, "row-count-mismatch")
  trace.statements[1].rowCount = 1
  assert.equal(inspect().item.matched, true)
  trace.groupCount = 1
  assert.equal(inspect().reason, "group-count-mismatch")
})

test("币种只匹配同一外键角色和读取阶段，同源的多个别名全部保留", () => {
  const read = (field, path, role, stage) => ({ role: "read", field, path, join: { from: { id: role } }, stages: [stage] })
  const field = kind => ({ id: kind, kind })
  const currency = field("currency")
  const decimal = { ...field("decimal"), decimal: { currency: { fieldId: currency.id } } }
  const amount = read(decimal, decimal.id, "source", "parentPage")
  const wrong = [
    read(currency, currency.id, "target", "parentPage"),
    read(currency, currency.id, "source", "groupPreview"),
    read({ ...currency, id: "other" }, currency.id, "source", "parentPage"),
  ]
  assert.throws(() => [...currencyProjections([amount, ...wrong])], /原币种投影/)
  const projection = read(currency, currency.id, "source", "parentPage")
  const alias = { ...projection, path: "anotherName" }
  const [pair] = [...currencyProjections([projection, ...wrong, amount, alias])]
  assert.deepEqual(pair.currencies, [projection, alias])
})

test("赋值只涉及一侧时，核对依赖仍按模型中的币种身份查，不增加赋值列", () => {
  const [currency, amount, second, other, otherCurrency] = Array.from({ length: 5 }, (_, i) => ({ id: String(i) }))
  const bindings = [{ amount, currency }, { amount: second, currency }, { amount: other, currency: otherCurrency }]
  const amountWrite = { role: "write", field: amount }
  const currencyWrite = { role: "write", field: currency }
  assert.deepEqual(currencyUpdates(bindings, [amountWrite]), [{ binding: bindings[0], amountWrite }])
  assert.deepEqual(amountWrite.currencyRead, { field: currency, permission: "read", amountCount: 2 })
  assert.deepEqual(currencyUpdates(bindings, [currencyWrite]), bindings.slice(0, 2).map(binding => ({ binding, currencyWrite })))
})

test("主键和两类组合共用同序去重，每组最多 32 列", () => {
  const span = { file: "model.ts", start: 1, end: 2 }
  const ids = Array.from({ length: 33 }, (_, i) => String(i))
  const fields = new Map(ids.map(id => [id, { id }]))
  const group = keys => ({ span, fields: keys.map(fieldId => ({ fieldId, span })) })
  const read = (unique, indexes) => keyGroups({ unique: unique.map(group), indexes: indexes.map(group) }, "m", fields, "0")
  assert.throws(() => read([["0"]], []), /相同列序/)
  assert.throws(() => read([], [["0"]]), /相同列序/)
  assert.throws(() => read([["1", "2"]], [["1", "2"]]), /相同列序/)
  assert.equal(read([["1", "2"]], [["2", "1"], ["2"]]).length, 3)
  assert.equal(read([ids.slice(0, 32)], []).length, 1)
  assert.throws(() => read([], [ids]), /32 列/)
  assert.equal(keyEvidence([ids], "index", [], fields).reason, "invalid-key-evidence")
  for (const kind of ["version", "createdAt", "updatedAt"]) {
    fields.set(kind, { id: kind, kind })
    assert.throws(() => read([[kind]], []), /组合成员/)
    assert.equal(keyEvidence([[kind]], "index", [], fields).reason, "invalid-key-evidence")
  }
})

test("同一键的条件改到另一个可空字段时分别列出原声明和本次核验", () => {
  const span = { file: "model.ts", start: 1, end: 2 }
  const fields = new Map(["id", "a", "b"].map(id => [id, { id, nullable: id !== "id" }]))
  const predicate = fieldId => ({ kind: "isNull", fieldId })
  const observed = fieldId => ({ fields: ["id"], predicate: predicate(fieldId) })
  const rule = { fields: [{ fieldId: "id", span }], span, predicate: { ...predicate("a"), span, fieldSpan: span } }
  const groups = keyGroups({ unique: [rule] }, "model", fields, "pk")
  assert.deepEqual(partialEvidence([observed("b")], groups, fields), {
    kind: "checked", matched: [], unconfirmed: [observed("a")], additional: [observed("b")],
  })
  assert.throws(() => keyGroups({ indexes: [rule] }, "model", fields, "pk"), /条件唯一/)
  fields.get("a").kind = "reference"
  assert.throws(() => keyGroups({ unique: [rule] }, "model", fields, "pk"), /可空外键/)
  assert.equal(partialEvidence([observed("a")], groups, fields).reason, "invalid-key-evidence")
})

test("同一报告的外层组合换序仍可复用，组内顺序改变则冲突", () => {
  const report = unique => ({ verificationId: "check", models: [{ unique }] })
  const first = report([["b", "a"], ["c"]])
  const compare = groups => collectRecords("verificationId", new Set(["check"]), [first, report(groups)]).get("check")
  assert.equal(compare([["c"], ["b", "a"]]), first)
  assert.equal(compare([["a", "b"], ["c"]]), null)
})

test("同次核对分别检查目标、物理映射、写入与存量，未执行不能断言已放行", () => {
  const model = { origin: { id: "model", table: "t" }, fields: new Map([["x", { id: "field", column: "x" }]]), keyGroups: [] }
  const item = {
    modelId: "model", table: "t", fields: { field: "x" }, newWritesProtected: true,
    existingRowsValidated: true, differences: [],
  }
  const report = {
    verificationId: "check", buildId: "build", targetDigest: "db", checkedAt: "then", snapshot: "s",
    models: [item], blockedOperations: [],
  }
  const inspect = (change, sqlCount = 0) => protection("build", "db", "check", { ...report, ...change },
    [model], { operationId: "op", sqlCount })
  assert.equal(inspect({}).admission, "unconfirmed")
  const checked = verificationAllowed => protection("build", "db", "check", report, [model],
    { operationId: "op", sqlCount: 0, verificationAllowed })
  assert.equal(checked(true).admission, "allowed")
  assert.equal(checked(false).reason, "admission-conflict")
  assert.equal(inspect({ verificationId: "next" }).reason, "report-mismatch")
  assert.equal(inspect({ targetDigest: "other" }).reason, "target-mismatch")
  assert.equal(inspect({ models: [{ ...item, fields: { another: "x" } }] }).reason, "column-mismatch")
  const blocked = {
    blockedOperations: ["op"],
    models: [{ ...item, existingRowsValidated: false, differences: ["存量未验证"], indexDifferences: ["普通索引缺失"] }],
  }
  assert.equal(inspect(blocked).admission, "blocked")
  assert.equal(inspect(blocked).models[0].newWritesProtected, true)
  const conflict = inspect(blocked, 1)
  assert.equal(conflict.reason, "admission-conflict")
  assert.deepEqual(conflict.models[0].differences, ["存量未验证"])
  assert.deepEqual(conflict.models[0].indexDifferences, ["普通索引缺失"])

  // 只有普通索引的模型也须核实有无额外唯一限制。未采集不能当作已查无。
  const field = model.fields.get("x")
  const indexed = { ...model, byId: new Map([[field.id, field]]), keyGroups: [{ kind: "index", fields: [{ field }] }] }
  const indexOnly = extra => protection("build", "db", "check", {
    ...report, models: [{ ...item, indexes: [[field.id]], ...extra }],
  }, [indexed])
  assert.equal(indexOnly({}).reason, "unique-evidence-missing")
  assert.equal(indexOnly({ unique: [] }).kind, "verification")
})

test("区分未进入准入、报告不可用与已核对，旧记录不推断原因", () => {
  const rejection = { ...rollback, statements: [], sqlCount: 0, outcome: "rejected" }
  const read = fields => execution(target, "build", { ...rejection, ...fields })
  assert.ok(!("verificationStatus" in read({})))
  assert.ok(!("verificationAllowed" in read({ verificationId: "previous" })))
  for (const verificationStatus of ["notReached", "unavailable"]) {
    assert.equal(read({ verificationStatus }).verificationStatus, verificationStatus)
    assert.equal(read({ verificationStatus, verificationId: "unexpected" }).reason, "verification-conflict")
  }
  const checked = { verificationStatus: "checked", verificationId: "report" }
  assert.equal(read(checked).reason, "verification-conflict")
  assert.equal(read({ ...checked, verificationAllowed: false }).verificationAllowed, false)
  assert.equal(read({ ...checked, verificationAllowed: true }).verificationAllowed, true)
  const inconsistent = { ...rollback, ...checked, verificationAllowed: false }
  assert.equal(execution(target, "build", inconsistent).reason, "verification-conflict")
})

test("入口已放行后观察到保护失效，保留原决定、实发确认次数与事务终态", () => {
  const verify = extra => execution(target, "build", {
    ...rollback, verificationStatus: "checked", verificationId: "check", verificationAllowed: true,
    driverCallCount: 2, ...extra,
  }, [0])
  assert.equal(verify({}).protectionCheckCount, null)
  assert.equal(verify({ protectionCheckCount: 0 }).protectionCheckCount, 0)
  assert.ok(!("protectionFailure" in verify({})))
  const statements = structuredClone(rollback.statements)
  statements[1].matchedIndexes = [1]
  const failed = verify({ statements, outcome: "failed", protectionFailure: "guardUnconfirmed", protectionCheckCount: 1 })
  assert.equal(failed.verificationAllowed, true)
  assert.equal(failed.verificationId, "check")
  assert.equal(failed.driverCallCount, 2)
  assert.equal(failed.protectionCheckCount, 1)
  assert.equal(failed.protectionFailure, "guardUnconfirmed")
  assert.equal(failed.item.effect, "unknown")
  assert.equal(verify({ protectionFailure: "expired" }).item.effect, "rolledBack")
  const unavailable = { ...rollback, statements: [], sqlCount: 0, outcome: "rejected",
    verificationStatus: "unavailable", protectionFailure: "targetChanged", protectionCheckCount: 0 }
  assert.equal(execution(target, "build", unavailable).protectionFailure, "targetChanged")
  assert.equal(execution(target, "build", { ...unavailable, verificationStatus: "notReached" }).reason,
    "protection-failure-conflict")
})

test("独立失效观察只能关联同版原报告，不能取代核验或用相邻记录补编号", () => {
  const ids = new Set(["check"])
  const report = { buildId: "build", verificationId: "check" }
  const event = { kind: "protectionInvalidated", buildId: "build", previousVerificationId: "check",
    reason: "guardClosed", observedAtUnixMs: 123 }
  const events = new Map()
  const records = [event, report, event, { ...event, previousVerificationId: null, reason: "refreshTimeout" },
    { ...event, buildId: "other", reason: "refreshFailed" }]
  const checks = collectRecords("verificationId", ids, reportsOnly(records, "build", ids, events))
  assert.deepEqual(checks.get("check"), report)
  assert.equal(events.get("check").reason, "guardClosed")
  assert.equal(events.size, 1)
  assert.deepEqual([...reportsOnly([{ ...event, reason: "expired" }], "build", ids, events)], [])
  assert.equal(events.get("check").reason, "conflicting-invalidation")
})

test("单行查询须有同版错误码、准入和完整零行证据，拒权与普通失败不能冒充未命中", () => {
  const query = {
    origin: { id: "op", kind: "boundedQuery" },
    bounded: { bound: { kind: "one" }, resultMaxItems: null, onMissing: { code: "ROW_MISSING" } },
    uses: [
      { role: "read", field: { name: "title" }, path: "action.projection[0]" },
      { role: "filter", path: "action.bound.key" },
    ],
  }
  const statement = { kind: "one", columns: ["title"], inputIndexes: [], matchedIndexes: [],
    conditionIndexes: [0], rowCount: 0 }
  const read = (trace, sql) => execution(query, "build", {
    buildId: "build", operationId: "op", traceId: "read", outcome: "failed", declaredError: "ROW_MISSING",
    verificationStatus: "checked", verificationId: "v", verificationAllowed: true, inputCount: 1,
    sqlCount: 1, driverCallCount: 1, statements: [{ ...statement, ...sql }], ...trace,
  })
  assert.equal(read().declaredError, "ROW_MISSING")
  assert.equal(read({ buildId: "other" }).reason, "trace-mismatch")
  for (const trace of [{ declaredError: "OTHER" }, { outcome: "read" }, { resultCount: 0 },
    { protectionFailure: "expired" }]) {
    assert.equal(read(trace).reason, "declared-error-mismatch")
  }
  for (const sql of [{ rowCount: 1 }, { rowCount: 2 }, { conditionIndexes: [] }]) {
    assert.equal(read({}, sql).reason, "declared-error-mismatch")
  }
  assert.equal(read({}, { rowCount: undefined }).reason, "declared-error-unverified")
  assert.equal(read({}, { conditionIndexes: undefined }).reason, "declared-error-unverified")
  assert.equal(read({ verificationStatus: undefined, verificationAllowed: undefined }).reason, "declared-error-unverified")
  const failed = { declaredError: undefined }
  assert.equal(read(failed).outcome, "failed")
  assert.equal(read(failed).declaredError, undefined)
  const denied = { outcome: "rejected", sqlCount: 0, driverCallCount: 0, statements: [] }
  assert.equal(read(denied).reason, "declared-error-mismatch")
  assert.equal(read({ ...denied, ...failed }).outcome, "rejected")
  const success = { outcome: "read", declaredError: undefined, resultCount: 1 }
  assert.equal(read(success, { rowCount: 1 }).resultCount, 1)
  assert.equal(read({ ...success, resultCount: 0 }).reason, "result-count-mismatch")
  delete query.bounded.onMissing
  assert.equal(read().reason, "declared-error-mismatch")
  assert.equal(read({ ...success, resultCount: 0 }).resultCount, 0)
})

test("键集按原始键数核对，空集零语句，实际语句须与读取边界和投影一致", () => {
  const query = {
    origin: { id: "op", kind: "boundedQuery" },
    bounded: { bound: { kind: "keySet", minItems: 0, maxItems: 3 }, resultMaxItems: 3 },
    uses: [
      { role: "read", field: { name: "title" }, output: "label", path: "action.projection[0]" },
      { role: "filter", path: "action.bound.key" },
    ],
  }
  const statement = { kind: "keySet", columns: ["title"], inputIndexes: [], matchedIndexes: [], conditionIndexes: [0] }
  const empty = { inputCount: 0, sqlCount: 0, resultCount: 0, statements: [] }
  const read = changes => execution(query, "build", {
    buildId: "build", operationId: "op", traceId: "read", outcome: "read",
    inputCount: 3, resultCount: 1, sqlCount: 1, statements: [statement], ...changes,
  })
  assert.equal(read(empty).resultCount, 0)
  assert.equal(read({ ...empty, verificationStatus: "notReached" }).reason, "verification-conflict")
  assert.equal(read({ inputCount: 0 }).reason, "unexpected-read-count")
  assert.equal(read({ inputCount: 4 }).reason, "input-count-mismatch")
  assert.equal(read({ resultCount: 2, inputCount: 1 }).reason, "result-count-mismatch")
  assert.equal(read({ statements: [{ ...statement, rowCount: 0 }] }).reason, "result-count-mismatch")
  assert.equal(read({ resultCount: undefined, statements: [{ ...statement, rowCount: 1 }] }).resultCount, null)
  assert.equal(read({ outcome: "failed", resultCount: undefined }).resultCount, null)
  const cost = (change, sql) => read({ driverCallCount: 1, protectionCheckCount: 0,
    statements: [{ ...statement, parameterCount: 3, bindingElementCount: 3, ...sql }], ...change })
  // 三个原项可去重为一个键，单列投影加一个授权键共三个元素。授权空集仍占一个槽。
  assert.equal(cost().statements[0].bindingElementCount, 3)
  assert.equal(cost({ resultCount: 0 }, { bindingElementCount: 2, rowCount: 0 }).resultCount, 0)
  assert.equal(cost({ driverCallCount: 0 }).reason, "driver-count-mismatch")
  assert.equal(cost({ ...empty, driverCallCount: 1 }).reason, "driver-count-mismatch")
  assert.equal(cost({ protectionCheckCount: 1 }).reason, "protection-count-mismatch")
  assert.equal(cost({ groupCount: 1 }).reason, "group-count-mismatch")
  assert.equal(cost({ resultCount: undefined }, { rowCount: 4 }).reason, "row-count-mismatch")
  for (const sql of [{ parameterCount: 1 }, { bindingElementCount: 0 }, { bindingElementCount: 2 },
    { bindingElementCount: 1 + 3 + 4097 }]) assert.equal(cost({}, sql).reason, "bounded-binding-mismatch")
  const unknown = read({})
  assert.equal(unknown.driverCallCount, null)
  assert.equal(unknown.protectionCheckCount, null)
  for (const key of ["rowCount", "parameterCount", "bindingElementCount"]) assert.equal(unknown.statements[0][key], null)
  assert.equal(read({}).statements[0].conditions.applied[0].path, "action.bound.key")
  assert.equal(read({ statements: [{ ...statement, conditionIndexes: [] }] }).statements[0].conditions.missingRequired, true)
  assert.equal(read({ statements: [{ ...statement, kind: "page" }] }).reason, "read-stage-mismatch")
  assert.equal(read({ statements: [{ ...statement, columns: ["label"] }] }).reason, "projection-mismatch")
})

test("复合键集合保留原项数与实际绑定成本，空集和筛选缺证分开", () => {
  const target = {
    origin: { id: "op", kind: "boundedQuery" },
    bounded: { bound: { kind: "uniqueSet", minItems: 0, maxItems: 100 }, resultMaxItems: 100 },
    uses: [
      { role: "read", field: { name: "id" }, path: "action.projection[0]" },
      { role: "read", field: { name: "left" }, path: "action.projection[1]" },
      { role: "read", field: { name: "right" }, path: "action.projection[2]" },
      { role: "filter", path: "action.bound.keys[0]", input: { name: "left", optional: false } },
      { role: "filter", path: "action.bound.keys[1]", input: { name: "right", optional: false } },
    ],
  }
  const statement = { kind: "uniqueSet", columns: ["id", "left", "right"], inputIndexes: [], matchedIndexes: [],
    parameterCount: 6, bindingElementCount: 11, rowCount: 1, conditionIndexes: [0, 1] }
  const read = (change, sql) => execution(target, "build", {
    buildId: "build", operationId: "op", traceId: "read", outcome: "read",
    inputCount: 3, resultCount: 1, sqlCount: 1, driverCallCount: 1, statements: [{ ...statement, ...sql }], ...change,
  })
  const observed = read({})
  const [sql] = observed.statements
  assert.deepEqual([observed.inputCount, observed.resultCount, sql.parameterCount, sql.bindingElementCount], [3, 1, 6, 11])
  assert.deepEqual(sql.conditions.applied.map(c => c.index), [0, 1])
  // 每个实返元组至少占两个请求元素和一个范围元素。只观测到语句行数时同样成立。
  assert.equal(read({ resultCount: undefined }, { rowCount: 2, bindingElementCount: 8 }).reason, "bounded-binding-mismatch")
  assert.equal(read({ resultCount: 2 }, { rowCount: 2, bindingElementCount: 9 }).resultCount, 2)
  assert.equal(read({}, { parameterCount: 5 }).reason, "bounded-binding-mismatch")
  assert.equal(read({}, { conditionIndexes: [0] }).statements[0].conditions.missingRequired, true)
  assert.equal(read({}, { conditionIndexes: undefined }).statements[0].conditions.reason, "conditions-unrecorded")
  assert.equal(read({}, { kind: "keySet" }).reason, "read-stage-mismatch")
  assert.equal(read({ resultCount: undefined }, { rowCount: 4 }).reason, "row-count-mismatch")
  const empty = { inputCount: 0, resultCount: 0, sqlCount: 0, driverCallCount: 0, statements: [] }
  assert.deepEqual(read(empty).statements, [])
  assert.equal(read({ ...empty, driverCallCount: 1 }).reason, "driver-count-mismatch")
  assert.equal(read({ inputCount: 0 }).reason, "unexpected-read-count")
  assert.equal(read({ inputCount: 101 }).reason, "input-count-mismatch")
})

test("唯一读取逐项核对必需条件，缺证时不补条件或交付数，多行不能证明成功", () => {
  const target = {
    origin: { id: "op", kind: "boundedQuery" },
    bounded: { bound: { kind: "uniqueOne" }, resultMaxItems: null },
    uses: [
      { role: "read", field: { name: "id" }, path: "action.projection[0]" },
      { role: "filter", operator: "equal", input: { name: "key" }, path: "key" },
      { role: "filter", operator: "isNull", path: "predicate" },
    ],
  }
  const read = (conditionIndexes, rowCount, resultCount, cost) => execution(target, "build", {
    buildId: "build", operationId: "op", traceId: "read", outcome: "read", inputCount: 1, resultCount,
    sqlCount: 1, statements: [{ kind: "uniqueOne", columns: ["id"], inputIndexes: [], matchedIndexes: [],
      conditionIndexes, rowCount, ...cost }],
  })
  // 判空有条件位置，但不增加参数。
  assert.equal(read([0, 1], 1, 1, { parameterCount: 3, bindingElementCount: 3 }).resultCount, 1)
  assert.equal(read([0, 1], 1, 1, { parameterCount: 4 }).reason, "bounded-binding-mismatch")
  const full = read([0, 1], 0, 0)
  assert.equal(full.resultCount, 0)
  assert.deepEqual(full.statements[0].conditions.applied.map(c => c.path), ["key", "predicate"])
  const partial = read([0], 1, 1).statements[0].conditions
  assert.equal(partial.missingRequired, true)
  assert.deepEqual(partial.skipped, [])
  assert.deepEqual(partial.missing.map(c => c.path), ["predicate"])
  assert.equal(read(undefined, 0).statements[0].conditions.reason, "conditions-unrecorded")
  assert.equal(read([0, 1], 1).resultCount, null)
  assert.equal(read([0, 1], 2).reason, "row-count-mismatch")
})

test("限量读取按 limit 核行数，授权数组与限量各占一个槽", () => {
  const query = {
    origin: { id: "op", kind: "boundedQuery" },
    bounded: { bound: { kind: "limit", limit: 3 }, resultMaxItems: 3 },
    uses: [{ role: "read", field: { name: "title" }, path: "action.projection[0]" }],
  }
  const read = (rowCount, bindingElementCount) => execution(query, "build", {
    buildId: "build", operationId: "op", traceId: "read", outcome: "read", inputCount: 1,
    sqlCount: 1, statements: [{ kind: "limit", columns: ["title"], inputIndexes: [], matchedIndexes: [],
      parameterCount: 3, bindingElementCount, rowCount, conditionIndexes: [] }],
  })
  assert.equal(read(3, 5).statements[0].rowCount, 3)
  assert.equal(read(3, 4).reason, "bounded-binding-mismatch")
  assert.equal(read(4, 6).reason, "row-count-mismatch")
})

test("合计按实际来源列和交付组数核对，不用别名替代原列或从交付量计算中间分组数", () => {
  const query = {
    origin: { id: "op", kind: "aggregateQuery" }, aggregate: { limit: 2 },
    uses: [
      { role: "filter", path: "action.conditions[0]" },
      { role: "aggregate", field: { name: "key" }, path: "action.aggregate.key" },
      { role: "aggregate", field: integer, path: "action.aggregate.sum", output: "total" },
      { role: "read", field: { name: "key" } },
    ],
  }
  const statement = { kind: "aggregate", columns: ["key", integer.name], conditionIndexes: [0],
    inputIndexes: [], matchedIndexes: [], rowCount: 2 }
  const read = (changes, fields) => execution(query, "build", {
    buildId: "build", traceId: "read", operationId: "op", outcome: "read", inputCount: 1, resultCount: 2,
    sqlCount: 1, statements: [{ ...statement, ...fields }], ...changes,
  })
  assert.equal(read().groupCount, null)
  assert.deepEqual(read().statements[0].paths, ["action.aggregate.key", "action.aggregate.sum"])
  assert.equal(read({}, { conditionIndexes: [] }).statements[0].conditions.missingRequired, true)
  assert.equal(read({}, { columns: ["key", "total"] }).reason, "projection-mismatch")
  assert.equal(read({}, { rowCount: 3 }).reason, "row-count-mismatch")
  assert.equal(read({ resultCount: 3 }).reason, "result-count-mismatch")
  assert.equal(read({ outcome: "rejected", statements: [], sqlCount: 0, resultCount: undefined }).resultCount, null)
})

test("逐条读取只采用记录的条件，缺失、越界和重复都不能证明已筛选", () => {
  const query = {
    origin: { id: "op", kind: "query" },
    uses: [
      { role: "filter", path: "action.filters[0]", input: { optional: true } },
      { role: "filter", path: "action.filters[1]", input: { optional: true } },
    ],
  }
  const statement = { kind: "page", columns: [], inputIndexes: [], matchedIndexes: [] }
  const read = indexes => execution(query, "build", {
    buildId: "build", traceId: "read", operationId: "op", outcome: "read", inputCount: 1,
    sqlCount: 1, statements: [{ ...statement, conditionIndexes: indexes }],
  }).statements[0].conditions
  assert.equal(read([1]).applied[0].path, "action.filters[1]")
  assert.equal(read([1]).skipped[0].path, "action.filters[0]")
  assert.equal(read([]).skipped.length, 2)
  assert.equal(read(undefined).reason, "conditions-unrecorded")
  for (const invalid of [[1, 1], [2], [-1], ["0"], [0.5]]) {
    assert.equal(read(invalid).reason, "invalid-condition-index")
  }

  // 可选筛选缺省不会挤占后面两次独立存在判断的下标。
  query.uses.push(
    { role: "filter", path: "action.exists[0].conditions[0]", exists: { index: 0 } },
    { role: "filter", path: "action.exists[1].conditions[0]", exists: { index: 1 } },
  )
  const complete = read([2, 3])
  assert.deepEqual(complete.applied.map(c => c.exists.index), [0, 1])
  assert.equal(complete.missingRequired, false)
  const partial = read([1, 3])
  assert.deepEqual(partial.skipped.map(c => c.index), [0])
  assert.deepEqual(partial.missing.map(c => c.index), [2])
  assert.equal(partial.missingRequired, true)
  assert.equal(read(undefined).reason, "conditions-unrecorded")
})

test("更新锁按原项核对键、旧版本和状态，不能代替更新命中或提交", () => {
  const guards = ["key", "version", "precondition"].map(role => ({
    role: role === "precondition" ? "filter" : role, permission: "filter",
    path: "action." + role, field: { name: role, id: role }, span: role,
  }))
  const operation = { ...target, uses: [...guards, ...target.uses], batch: { ...target.batch, recovery: null } }
  const lock = {
    kind: "updateLock", columns: guards.map(use => use.field.name), inputIndexes: [0, 1, 2],
    matchedIndexes: [0, 1, 2], rowCount: 3, parameterCount: 3, bindingElementCount: 7, conditionIndexes: [0],
  }
  const updates = rollback.statements.map(row => ({
    ...row, matchedIndexes: row.inputIndexes.toSorted(), rowCount: row.inputIndexes.length,
    parameterCount: 4, bindingElementCount: 3 * row.inputIndexes.length + 1, conditionIndexes: [0],
  }))
  function check(statements, changes = {}, index = 0, plan = operation) {
    return execution(plan, "build", { ...rollback, statements, sqlCount: statements.length,
      driverCallCount: statements.length, groupCount: 2, protectionCheckCount: 0, ...changes }, [index])
  }
  const denied = check([], { outcome: "rejected", groupCount: undefined, verificationStatus: "notReached" })
  assert.equal(denied.item.kind, "not-executed")
  assert.ok(!("updateLock" in denied.item))
  const stopped = check([lock])
  assert.equal(stopped.item.kind, "not-executed")
  assert.deepEqual(stopped.item.updateLock, { statementIndex: 0, matched: true })
  assert.equal(stopped.outcome, "rolledBack")
  assert.deepEqual(stopped.statements[0].paths, guards.map(use => use.path))
  assert.equal(stopped.statements[0].conditions.applied[0].path, guards[2].path)
  const partial = { ...lock, matchedIndexes: [1], rowCount: 1 }
  assert.equal(check([partial]).item.updateLock.matched, false)
  assert.equal(check([{ ...partial, rowCount: undefined }]).item.updateLock.matched, null)
  assert.equal(check([partial, ...updates]).reason, "incomplete-update-lock")
  assert.equal(check([lock, updates[0]]).item.effect, "rolledBack")
  assert.equal(check([lock, updates[0]], {}, 1).item.kind, "not-executed")
  const missed = check([lock, { ...updates[0], matchedIndexes: [2], rowCount: 1 }])
  assert.equal(missed.item.updateLock.matched, true)
  assert.equal(missed.item.matched, false)
  const complete = [lock, ...updates]
  for (const outcome of ["committed", "unknown", "rolledBack"]) {
    const result = check(complete, { outcome, protectionCheckCount: 1 }, 1)
    assert.equal(result.item.effect, outcome)
    assert.equal(result.item.statementIndex, 2)
    assert.equal(result.statements.length, 3)
  }
  assert.equal(check([lock], { outcome: "committed", protectionCheckCount: 1 }).kind, "gap")
  assert.equal(check([{ ...lock, conditionIndexes: undefined }]).statements[0].conditions.reason, "conditions-unrecorded")
  for (const invalid of [{ conditionIndexes: [] }, { columns: lock.columns.toReversed() },
    { matchedIndexes: [1, 1] }, { inputIndexes: [0, 1] }, { parameterCount: 2 }, { bindingElementCount: 6 }]) {
    assert.equal(check([{ ...lock, ...invalid }]).kind, "gap")
  }
  for (const invalid of [{ batch: { ...operation.batch, recovery: "receipt" } }, { serviceCalls: [{}] }, { result: {} }]) {
    assert.equal(check([lock], {}, 0, { ...operation, ...invalid }).reason, "unexpected-update-lock")
  }
  assert.equal(execution(operation, "build", { ...rollback, statements: [lock], sqlCount: 1 }, [0], true).reason,
    "unexpected-update-lock")
  const plain = { ...operation, uses: operation.uses.filter(use => use !== guards[2]) }
  const plainLock = { ...lock, columns: ["key", "version"], parameterCount: 2, bindingElementCount: 6,
    conditionIndexes: undefined }
  assert.equal(check([plainLock], {}, 0, plain).item.updateLock.matched, true)
  const batch = { ...plain.batch, recovery: "receipt", recoverySpan: { file: "root.ts", start: 10, end: 19 } }
  const receipt = { ...plain, batch }
  assert.equal(check([lock], {}, 0, { ...operation, batch }).reason, "unexpected-update-lock")
  assert.equal(check([plainLock], { outcome: "unknown" }, 0, plain).reason, "protection-count-mismatch")
  const interrupted = check([plainLock], { outcome: "unknown" }, 0, receipt)
  assert.equal(interrupted.outcome, "unknown")
  assert.equal(interrupted.item.kind, "not-executed")
  assert.equal(interrupted.item.updateLock.matched, true)
  assert.equal(check([plainLock], { outcome: "unknown", protectionCheckCount: 1 }, 0, receipt).reason, "incomplete-update")
  const applied = updates.map(({ conditionIndexes, ...row }) => ({ ...row, parameterCount: 3,
    bindingElementCount: 3 * row.inputIndexes.length }))
  for (const outcome of ["committed", "unknown", "rolledBack"]) {
    assert.equal(check(applied, { outcome }, 0, receipt).reason, "update-lock-unrecorded")
  }
  assert.equal(check([], { outcome: "unknown" }, 0, receipt).outcome, "unknown")
  assert.equal(check(applied, { outcome: "committed", protectionCheckCount: 1 }, 0, plain).item.effect, "committed")
  for (const wrong of [{ parameterCount: 2 }, { bindingElementCount: 2 }]) {
    assert.equal(check([plainLock, { ...applied[0], ...wrong }, applied[1]], {}, 0, receipt).reason,
      "update-binding-mismatch")
  }
  const saved = check([plainLock, ...applied], { outcome: "committed", protectionCheckCount: 1 }, 0, receipt)
  assert.equal(saved.item.effect, "committed")
  assert.equal(saved.item.statementIndex, 1)
  assert.ok(!("receipt" in saved))
})

test("只读核对仅交付本次明确记录的回执状态，不归为再次提交", () => {
  const receipt = { ...target, batch: { ...target.batch, recovery: "receipt",
    recoverySpan: { file: "root.ts", start: 10, end: 19 } } }
  const trace = { buildId: "build", operationId: "op", traceId: "check", outcome: "read",
    verificationStatus: "checked", verificationId: "epoch", verificationAllowed: true,
    inputCount: 0, sqlCount: 0, driverCallCount: 0, protectionCheckCount: 0, statements: [] }
  const lookup = { ...trace, receiptLookup: true }
  const read = { ...lookup, receiptStatus: "committed" }
  const inspect = (row, plan = receipt) => execution(plan, "build", row)
  for (const receiptStatus of ["unknown", "accepted", "started", "committed", "terminated"]) {
    const result = inspect({ ...lookup, receiptStatus })
    assert.equal(result.outcome, "read")
    assert.equal(result.receiptLookup, true)
    assert.equal(result.receiptStatus, receiptStatus)
    assert.ok(!("item" in result || "resultDelivery" in result))
  }
  const rejected = { ...lookup, outcome: "rejected", verificationStatus: "notReached",
    verificationId: undefined, verificationAllowed: undefined }
  assert.equal(inspect(rejected).receiptLookup, true)
  assert.ok(!("receiptStatus" in inspect(rejected)))
  for (const extra of [{ kind: "authentication" }, { decision: "committed" }, { intent: "loginWithPassword" }]) {
    assert.equal(inspect({ ...read, ...extra }).reason, "trace-mismatch")
    assert.equal(execution(target, "build", { ...rollback, ...extra }).reason, "trace-mismatch")
  }
  assert.equal(inspect(trace).reason, "receipt-lookup-unrecorded")
  assert.equal(inspect(lookup).reason, "receipt-status-unverified")
  assert.equal(execution(receipt, "build", read, [0]).reason, "not-a-write")
  assert.equal(inspect(read, { ...target, batch: { ...target.batch, recovery: null } }).reason, "unexpected-receipt-lookup")
  for (const invalid of [
    { ...trace, receiptStatus: "unknown" }, { ...read, receiptLookup: false }, { ...rejected, receiptStatus: "committed" },
    { ...read, receiptStatus: "other" }, { ...read, outcome: "committed" }, { ...read, verificationAllowed: false },
    { ...read, operationId: "other" }, { ...read, buildId: "other" }, { ...read, inputCount: 1 },
    { ...read, sqlCount: 1, driverCallCount: 1, statements: [rollback.statements[0]] },
  ]) assert.equal(inspect(invalid).kind, "gap")
})

test("创建回执独立核对父键读取和本次响应，不借原提交的命中或交付", () => {
  const field = { name: "key", kind: "primaryKey" }
  const creation = { recovery: "receipt", recoverySpan: { file: "root.ts", start: 5, end: 14 } }
  const plan = { origin: { kind: "create", id: "op" }, creation, result: { order: "parentInput" },
    uses: [{ role: "generatedKey", insert: "insertParent", field }, { role: "read", permission: "read", field }] }
  const trace = { buildId: "build", operationId: "op", traceId: "lookup", outcome: "read",
    receiptLookup: true, receiptStatus: "committed", verificationStatus: "checked", verificationId: "check",
    verificationAllowed: true, inputCount: 0, sqlCount: 0, driverCallCount: 0, protectionCheckCount: 0, statements: [] }
  const inspect = (patch, root = plan) => execution(root, "build", { ...trace, ...patch })
  const recorded = inspect({ responseBytes: 80 })
  assert.equal(recorded.receiptStatus, "committed")
  assert.equal(recorded.resultDelivery, "responseRecorded")
  assert.equal(recorded.resultCount, null)
  assert.ok(!("item" in recorded || "resultCheck" in recorded))
  assert.equal(inspect({}).resultDelivery, "unrecorded")
  assert.equal(inspect({ responseBytes: 0 }).reason, "response-size-mismatch")
  for (const receiptStatus of ["unknown", "accepted", "started", "terminated"]) {
    assert.equal(inspect({ receiptStatus }).resultDelivery, "notReturned")
    assert.equal(inspect({ receiptStatus, responseBytes: 80 }).reason, "response-size-mismatch")
  }
  const { receiptStatus, ...denied } = { ...trace, outcome: "rejected" }
  for (const row of [denied, { ...denied, verificationStatus: "notReached", verificationId: undefined,
    verificationAllowed: undefined }]) {
    const refusal = execution(plan, "build", row)
    assert.equal(refusal.receiptLookup, true)
    assert.ok(!("receiptStatus" in refusal || "resultDelivery" in refusal))
  }
  for (const change of [{ serviceCalls: [] }, { creation: { recovery: "receipt" } },
    { creation: { ...creation, recovery: null } }, { result: { order: "keyAsc" } },
    { uses: plan.uses.slice(0, 1) }, { uses: [plan.uses[0], { ...plan.uses[1], field: { ...field } }] }]) {
    assert.equal(inspect({}, { ...plan, ...change }).reason, "unexpected-receipt-lookup")
  }
  for (const patch of [{ inputPaths: [[0]] }, { resultCount: 1 }, { resultCheck: "passed" }, { outcome: "committed" },
    { verificationAllowed: false }, { receiptLookup: false }, { buildId: "other" }]) assert.equal(inspect(patch).kind, "gap")
  assert.equal(execution(plan, "build", trace, [0]).reason, "not-a-write")
})

test("容量按在线与回执核对分开，未记录和已放行均不能证明数据库准入", () => {
  const receipt = { ...target, batch: { ...target.batch, recovery: "receipt",
    recoverySpan: { file: "root.ts", start: 10, end: 19 } } }
  const early = { buildId: "build", operationId: "op", traceId: "t", outcome: "rejected",
    verificationStatus: "notReached", inputCount: 0, sqlCount: 0, driverCallCount: 0,
    protectionCheckCount: 0, statements: [] }
  const inspect = patch => execution(receipt, "build", { ...early, ...patch })
  assert.equal(inspect({}).capacity, null)
  for (const role of ["online", "recovery"]) {
    const source = role === "recovery" ? { receiptLookup: true } : {}
    for (const decision of ["admitted", "full"]) {
      const capacity = { role, decision }
      const result = inspect({ ...source, capacity })
      assert.deepEqual(result.capacity, capacity)
      assert.equal(result.verificationStatus, "notReached")
      assert.equal(result.connection, null)
      assert.equal(inspect({ capacity, receiptLookup: role !== "recovery" }).kind, "gap")
    }
  }
  const capacity = { role: "recovery", decision: "admitted" }
  const connection = { waitMicros: 0, heldMicros: 1, disposition: "returned" }
  const lookup = inspect({ receiptLookup: true, capacity, connection, verificationStatus: "checked",
    verificationAllowed: true, verificationId: "check", outcome: "read", receiptStatus: "committed" })
  assert.deepEqual(lookup.capacity, capacity)
  assert.equal(lookup.sqlCount, 0)
  assert.deepEqual(lookup.connection, connection)
  const full = { role: "online", decision: "full" }
  assert.equal(inspect({ capacity: full }).inputCountScope, "processed")
  const missing = { ...early }
  delete missing.inputCount
  assert.equal(execution(receipt, "build", { ...missing, capacity: full }).reason, "capacity-stage-mismatch")
  assert.equal(execution(receipt, "build", missing).inputCount, null)
  assert.equal(inspect({ inputCount: 1 }).inputCount, 1)
  for (const patch of [{ inputCount: 1 }, { inputPaths: [] }, { branchIndex: 0 }, { invalidInputIndex: 0 }]) {
    assert.equal(inspect({ capacity: full, ...patch }).reason, "capacity-stage-mismatch")
  }
  for (const invalid of [null, {}, { ...full, detail: "extra" }, { ...full, role: "other" }, { ...full, decision: "other" }]) {
    assert.equal(inspect({ capacity: invalid }).reason, "invalid-capacity")
  }
  for (const patch of [{ connection }, { verificationStatus: "checked", verificationAllowed: true, verificationId: "check" },
    { driverCallCount: 1 }, { protectionCheckCount: 1 }, { groupCount: 1 }, { resultCount: 0 },
    { outcome: "unknown" }, { sqlCount: 1, statements: [rollback.statements[0]] }]) {
    assert.equal(inspect({ capacity: full, ...patch }).reason, "capacity-stage-mismatch")
  }
})

test("本地占行仅适用直接更新，同意图重复和冲突必须有回执承诺", () => {
  const direct = { ...target, batch: { ...target.batch, recovery: null } }
  const receipt = { ...target, batch: { ...target.batch, recovery: "receipt",
    recoverySpan: { file: "root.ts", start: 10, end: 19 } } }
  for (const decision of ["hot", "duplicate", "conflict"]) {
    const capacity = { role: "online", decision }
    const outcome = decision === "duplicate" ? "unknown" : "rejected"
    const inspect = (root, patch) => execution(root, "build", { buildId: "build", operationId: "op", traceId: "t",
      verificationStatus: "notReached", inputCount: 1, sqlCount: 0, driverCallCount: 0, protectionCheckCount: 0,
      statements: [], capacity, outcome, ...patch }, [0])
    const result = inspect(receipt)
    assert.deepEqual(result.capacity, capacity)
    assert.equal(result.item.kind, "not-executed")
    assert.equal(result.outcome, outcome)
    assert.equal(inspect(direct).kind, decision === "hot" ? "execution" : "gap")
    assert.equal(inspect(receipt, { outcome: outcome === "unknown" ? "rejected" : "unknown" }).kind, "gap")
    assert.equal(inspect(receipt, { inputCount: 0 }).kind, "gap")
    assert.equal(inspect(receipt, { capacity: { role: "recovery", decision }, receiptLookup: true }).kind, "gap")
    for (const other of [{ ...receipt, serviceCalls: [{}] }, { ...receipt, result: {} },
      { ...receipt, origin: { ...receipt.origin, kind: "create" } }]) assert.equal(inspect(other).kind, "gap")
  }
})
