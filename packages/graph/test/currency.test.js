import assert from "node:assert/strict"
import { test } from "node:test"
import { currencyUpdates } from "../dist/decimal.js"
import { explain } from "../dist/explain.js"
import { operation } from "../dist/operation.js"
import { execution } from "../dist/trace.js"

// 合成记录只检查归因。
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

test("实际赋值涉及金额或绑定的币种时，缺整条预读不能归因提交", () => {
  const { trace } = example()
  const target = { ...command, uses: [...uses, {
    role: "write", path: "action.set[3]", field: { name: "extra", kind: "text" },
  }] }
  const check = columns => execution(target, "build", {
    ...trace, inputCount: 1, groupCount: 1, sqlCount: 1, driverCallCount: 1,
    statements: [{ kind: "update", columns, inputIndexes: [0], matchedIndexes: [0], rowCount: 1 }],
  }, [0])
  for (const columns of [["a"], ["code"], ["a", "b", "code"]]) {
    assert.equal(check(columns).reason, "currency-check-unrecorded")
  }
  assert.equal(check(["extra"]).item.effect, "committed")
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

test("互斥更新只核所选分支，预读与赋值共用原项和执行点，估算独立核支", () => {
  const span = (start, end = start + 1) => ({ file: "api.ts", start, end })
  const fields = new Map([...uses.map(u => u.field), { name: "n", kind: "integer" }]
    .map(f => [f.name, { id: f.name, ...f }]))
  const model = { origin: { name: "Row" }, fields, currencyBindings: amounts.map(amount => ({ amount, currency })) }
  const assign = (field, at) => ({ field, input: field, span: span(at, at + 3), inputSpan: span(at + 2) })
  const branches = ["n", "a"].map((name, i) => {
    const start = 10 + 20 * i
    return { name, span: span(5 + i), execute: span(start + 15), command: {
      model: "Row", items: "rows", span: span(start), recovery: null, minItems: 1, maxItems: i + 1,
      set: [assign(name, start + 2)], key: assign("id", start + 6), version: assign("v", start + 10),
    } }
  })
  const target = operation({ id: "op", name: "change", moduleId: "root", span: span(1), execute: span(9),
    action: { kind: "variantCommand", source: "data", tag: "kind", span: span(2, 8), tagSpan: span(3), branches },
  }, new Map([["Row", model]]))
  const { trace, read, updates } = example()
  const write = updates[2]
  const plain = { ...write, columns: ["n"] }
  const pre = { ...read, inputIndexes: [0], matchedIndexes: [0], bindingElementCount: 2, rowCount: 1,
    currencyChecks: read.currencyChecks.slice(0, 1) }
  const run = (branchIndex, statements, change = {}) => execution(target, "build", {
    ...trace, branchIndex, statements, inputCount: 1, groupCount: 1,
    sqlCount: statements.length, driverCallCount: statements.length, ...change,
  }, [0])
  const cost = (branchIndex, statements) => explain(target, "build", "s", "v", {
    kind: "explain", buildId: "build", operationId: "op", verificationId: "v", sampleId: "s",
    analyzed: false, inputCount: 1, preparation: [], branchIndex,
    plans: statements.map(({ kind, columns, inputIndexes }) => ({
      statement: { kind, columns, inputIndexes, matchedIndexes: [] }, root: { "Node Type": "Result" },
    })),
  })
  const full = run(1, [pre, write])
  assert.deepEqual([full.item.effect, full.groupCount, full.item.statementIndex], ["committed", 1, 1])
  assert.deepEqual(full.item.currencyCheck.currencyChecks[0].paths, ["action.branches[1].command.set[0]"])
  assert.deepEqual(full.statements.map(s => s.execute), [branches[1].execute, branches[1].execute])
  const rollback = run(1, [pre], { outcome: "rolledBack" })
  assert.equal(rollback.item.kind, "not-executed")
  assert.equal(rollback.item.currencyCheck.matched, true)
  assert.equal(run(1, [pre], { outcome: "rolledBack", inputCount: 2 }).reason, "currency-check-mismatch")
  assert.equal(run(1, [write]).reason, "currency-check-unrecorded")
  assert.equal(run(1, [pre, write, write]).reason, "branch-group-mismatch")
  assert.equal(run(0, [plain], { inputCount: 2 }).reason, "input-count-mismatch")
  assert.equal("currencyCheck" in run(0, [plain]).item, false)
  assert.equal(cost(0, [plain]).kind, "explain")
  const estimate = cost(1, [pre, write])
  assert.equal(estimate.branchIndex, 1)
  assert.deepEqual(estimate.plans.map(p => p.execute), full.statements.map(s => s.execute))
  assert.equal(cost(1, [write]).reason, "incomplete-estimate")
  for (const bad of [undefined, -1, 0]) {
    assert.equal(run(bad, [pre, write]).kind, "gap")
    assert.equal(cost(bad, [pre, write]).kind, "gap")
  }
})
