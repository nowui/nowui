import assert from "node:assert/strict"
import { test } from "node:test"
import { currencyUpdates } from "../dist/decimal.js"
import { explain } from "../dist/explain.js"
import { execution } from "../dist/trace.js"

// 合成记录只检查归因。真实工程的字段身份和赋值顺序由 checks/api.mjs 核对。
const currency = { id: "code-id", name: "code", kind: "currency" }
const amounts = ["a", "b"].map(name => ({ id: name + "-id", name, kind: "decimal" }))
const uses = [
  { role: "key", path: "action.key", field: { name: "id", kind: "primaryKey" } },
  { role: "version", path: "action.version", field: { name: "v", kind: "version" } },
  ...[...amounts, currency].map((field, i) => ({ field, role: "write", path: `action.set[${i}]` })),
]
currencyUpdates(amounts.map(amount => ({ amount, currency })), uses)
const command = { origin: { id: "op", kind: "command" }, batch: { minItems: 1, maxItems: 100 }, uses }

test("可空金额及其币种不能用作集合更新目标，同币种的非空金额可单独更新", () => {
  const bindings = [{ amount: { ...amounts[0], nullable: true }, currency }]
  assert.throws(() => currencyUpdates(bindings, [uses[2]]), /可空金额/)
  assert.throws(() => currencyUpdates(bindings, [uses[4]]), /可空金额/)
  assert.deepEqual(currencyUpdates(bindings, [uses[3]]), [])
})

function example() {
  const inputIndexes = [0, 1, 2]
  const currencyChecks = [
    { inputIndex: 0, currencyFieldId: currency.id, state: "retained", columns: ["a"] },
    { inputIndex: 1, currencyFieldId: currency.id, state: "same", columns: ["b", "code"] },
    { inputIndex: 2, currencyFieldId: currency.id, state: "changed", columns: ["a", "b", "code"] },
  ]
  const read = {
    kind: "currencyCheck", columns: ["id", "v", "code"], parameterCount: 2, bindingElementCount: 6,
    inputIndexes, matchedIndexes: [...inputIndexes], rowCount: 3, currencyChecks,
  }
  const updates = currencyChecks.map(({ columns, inputIndex }) => ({
    kind: "update", columns: [...columns], inputIndexes: [inputIndex], matchedIndexes: [inputIndex], rowCount: 1,
  })).reverse()
  const trace = {
    buildId: "build", operationId: "op", traceId: "t", inputCount: 3, outcome: "committed",
    groupCount: 3, sqlCount: 4, driverCallCount: 4, statements: [read, ...updates],
  }
  const inspect = index => execution(command, "build", trace, [index])
  return { trace, read, updates, currencyChecks, inspect }
}

test("原币种预读只计一次，核对列与随后按原项定位的更新列分别举证", () => {
  const { currencyChecks, read, inspect } = example()
  currencyChecks[0].extra = "private"
  const result = inspect(0)
  assert.equal(result.kind, "execution")
  assert.deepEqual([result.groupCount, result.sqlCount, result.driverCallCount], [3, 4, 4])
  assert.deepEqual(result.statements[0].paths, ["action.key", "action.version"])
  assert.deepEqual(result.statements[0].reads, [{ field: currency, permission: "read", amountCount: 2 }])
  assert.equal(result.item.statementIndex, 3)
  assert.deepEqual(result.item.fields.map(field => field.fieldId), ["a-id"])
  assert.ok(!JSON.stringify(result).includes("private"))
  for (const [index, state] of ["retained", "same", "changed"].entries()) {
    const { item } = inspect(index)
    assert.equal(item.currencyCheck.matched, true)
    assert.equal(item.currencyCheck.currencyChecks[0].state, state)
    assert.deepEqual(item.currencyCheck.currencyChecks[0].paths, item.fields.map(field => field.path))
  }
  delete read.currencyChecks
  assert.equal(inspect(1).item.currencyCheck.currencyChecks, null)
})

test("带前置条件时，原币种锁读与更新分别核对一次布尔绑定和条件来源", () => {
  const state = { role: "filter", path: "action.precondition", field: { name: "enabled" } }
  const guarded = { ...command, uses: [...uses, state] }
  const { trace, read, updates } = example()
  Object.assign(read, { conditionIndexes: [0], parameterCount: 3, bindingElementCount: 7 })
  for (const update of updates) {
    const count = update.columns.length + 3
    Object.assign(update, { conditionIndexes: [0], parameterCount: count, bindingElementCount: count })
  }
  const inspect = () => execution(guarded, "build", trace, [0])
  const result = inspect()
  assert.equal(result.item.currencyCheck.statementIndex, 0)
  assert.equal(result.item.statementIndex, 3)
  assert.ok(result.statements.every(s => s.conditions.applied[0].path === state.path))
  delete read.conditionIndexes
  delete updates[1].conditionIndexes
  assert.deepEqual(inspect().statements.map(s => s.conditions.kind), ["gap", "observed", "gap", "observed"])
  const sample = explain(guarded, "build", "s", "v", {
    kind: "explain", buildId: "build", operationId: "op", verificationId: "v", sampleId: "s",
    analyzed: false, inputCount: 3, preparation: [],
    plans: trace.statements.map(({ rowCount, currencyChecks, ...statement }) => ({
      statement: { ...statement, matchedIndexes: [] }, root: { "Node Type": "Result" },
    })),
  })
  assert.deepEqual(sample.plans.map(p => p.conditions.kind), ["gap", "observed", "gap", "observed"])
  read.conditionIndexes = [1]
  assert.equal(inspect().reason, "invalid-condition-index")
  read.conditionIndexes = [0]
  read.bindingElementCount--
  assert.equal(inspect().reason, "currency-check-mismatch")
  read.bindingElementCount++
  updates[0].parameterCount--
  assert.equal(inspect().reason, "update-binding-mismatch")
})

test("换币缺项和旧版本未命中均可在更新前回滚，缺证不补判断", () => {
  const { trace, read, currencyChecks, inspect } = example()
  Object.assign(trace, { sqlCount: 1, driverCallCount: 1, statements: [read], outcome: "rolledBack" })
  currencyChecks[1].state = "incomplete"
  const result = inspect(1)
  assert.equal(result.outcome, "rolledBack")
  assert.equal(result.item.kind, "not-executed")
  assert.equal(result.item.currencyCheck.matched, true)
  assert.equal(result.item.currencyCheck.currencyChecks[0].state, "incomplete")
  read.matchedIndexes = [0, 2]
  assert.equal(inspect(1).reason, "currency-check-mismatch")
  delete read.currencyChecks
  assert.equal(inspect(1).item.currencyCheck.matched, null)
  read.rowCount = 2
  assert.deepEqual(inspect(1).item.currencyCheck, { statementIndex: 0, matched: false, currencyChecks: null })
  read.matchedIndexes = []
  read.rowCount = 0
  read.currencyChecks = []
  assert.deepEqual(inspect(1).item.currencyCheck.currencyChecks, [])
  assert.deepEqual(inspect(1).statements[0].currencyChecks, [])
  read.currencyChecks = {}
  assert.equal(inspect(1).reason, "currency-check-mismatch")
})

test("拒绝币种身份、核对范围、换币完整性和实际更新列之间的矛盾", () => {
  for (const change of [
    ({ currencyChecks: c }) => c[0].currencyFieldId = "elsewhere",
    ({ currencyChecks: c }) => c[0].state = "same",
    ({ currencyChecks: c }) => c[1].state = "changed",
    ({ currencyChecks: c }) => c[1].state = "incomplete",
    ({ currencyChecks: c }) => c[2] = c[0],
    ({ read }) => read.inputIndexes = [0, 2, 1],
    ({ read }) => read.bindingElementCount--,
    ({ updates }) => updates[0].columns = ["b"],
  ]) {
    const input = example()
    change(input)
    assert.equal(input.inspect(0).kind, "gap")
  }
})

test("独立估算允许同一项先核对再更新，不得混入命中和币种结果", () => {
  const { trace, currencyChecks } = example()
  const plans = trace.statements.map(({ kind, columns, inputIndexes }) => ({
    statement: { kind, columns, inputIndexes, matchedIndexes: [] }, root: { "Node Type": "Result" },
  }))
  plans[0].root = { "Node Type": "LockRows", "Plan Rows": 3, Plans: [{ "Node Type": "unrecognized" }] }
  const sample = {
    kind: "explain", buildId: "build", operationId: "op", verificationId: "v", sampleId: "s",
    analyzed: false, inputCount: 3, preparation: [], plans,
  }
  const inspect = () => explain(command, "build", "s", "v", sample)
  const estimate = inspect()
  assert.deepEqual(estimate.plans.map(p => p.kind), ["currencyCheck", "update", "update", "update"])
  assert.ok(!("currencyChecks" in estimate.plans[0]))
  const lock = estimate.nodes[0].metrics
  assert.deepEqual([lock["Node Type"], lock["Plan Rows"], lock["Actual Rows"]], ["LockRows", 3, null])
  assert.equal(estimate.nodes.find(n => n.parentIndex === 0).metrics["Node Type"], "Other")
  sample.resultCheck = "passed"
  assert.equal(inspect().reason, "sample-result-conflict")
  delete sample.resultCheck
  plans[0].statement.currencyChecks = currencyChecks
  assert.equal(inspect().reason, "sample-result-conflict")
  plans.shift()
  assert.equal(inspect().reason, "incomplete-estimate")
})
