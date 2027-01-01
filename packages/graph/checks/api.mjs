// 用已安装 SDK 的独立工程核对真实编译输出。只在临时副本改变声明。
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { mkdtempDisposable } from "node:fs/promises"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { ApiGraph } from "@nowui/graph"
import { digest } from "../dist/locations.js"
import { writeColumns } from "../dist/write-trace.js"

const projectDir = process.env.NOWUI_PROJECT_DIR
if (!projectDir?.trim()) {
  throw new Error("请设置 NOWUI_PROJECT_DIR，指向已安装同版 SDK 的外部验收工程根目录。")
}
const sample = resolve(projectDir)
if (!existsSync(join(sample, "tsconfig.json"))) {
  throw new Error("NOWUI_PROJECT_DIR 指定的目录下找不到 tsconfig.json。")
}

const target = resolve("packages/graph/dist")
const entry = "src/main.ts"
const read = file => readFileSync(file, "utf8")
const queryErrors = [
  "INVALID_INPUT", "LIMIT", "FORBIDDEN", "BUILD_MISMATCH", "DATABASE_UNVERIFIED", "OVERLOADED", "EXECUTION_FAILED",
]

function lintApi(tsconfig) {
  const args = ["lint", "--api", "--tsconfig", tsconfig, "--entry", entry]
  const result = spawnSync(process.execPath, [join(target, "cli.js"), ...args], { encoding: "utf8" })
  if (result.error) throw result.error
  assert.equal(result.stderr, "")
  return { status: result.status, output: JSON.parse(result.stdout) }
}

function compile(root) {
  const json = execFileSync("nowui-compiler", [join(root, "tsconfig.json"), entry])
  return JSON.parse(json)
}

function lintCandidate(file, approved, actual, status) {
  const args = [join(target, "cli.js"), "lint", "--plan", file, "--scope", approved, "--candidate", actual]
  const result = spawnSync(process.execPath, args, { encoding: "utf8" })
  assert.equal(result.status, status, result.stderr || result.stdout)
  const evidence = JSON.parse(result.stdout)
  assert.equal(evidence.complete, status === 0)
  return evidence
}

function query(plan, ...roots) {
  return new ApiGraph(plan).query({ revision: plan.revision, buildId: plan.buildId, roots })
}

function checkConstraint(plan, root, use, expected) {
  const { fieldId, sourceSpan, span, ...settings } = use.inputConstraint
  assert.equal(fieldId, use.field.id)
  assert.deepEqual(settings, expected)
  const source = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  assert.equal(source(sourceSpan), use.field.name)
  assert.match(source(span), /^\{.*\}$/s)
  const locations = [sourceSpan, span, use.input.span, use.field.span]
  const [model, ...positions] = query(plan, { modelId: use.field.modelId, fieldId },
    ...locations.map(span => ({ span }))).results
  assert.deepEqual(model.fields, [use.field])
  assert.ok(model.inputSites.some(site => site.use.path === use.path))
  assert.equal(model.systemSites, undefined)
  for (const result of positions) {
    assert.ok(result.sites.some(site => site.use?.path === use.path && site.use.field.id === fieldId))
  }
}

function checkOptionalWrites(plan, op, root, prefix) {
  const source = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  for (const [name, initial] of [["adjustment", 0], ["reviewed", false]]) {
    const use = op.uses.find(u => u.role === "write" && u.field.name === name)
    assert.equal(use.permission, "write")
    assert.equal(use.input.optional, true)
    const { modelId, id: fieldId } = use.field
    const [declaration, writes, input] = query(plan, { modelId, fieldId }, { span: use.field.span },
      { span: use.input.span }).results
    const [field] = declaration.fields
    assert.equal(field.nullable, true)
    assert.equal(field.createDefault, initial)
    if (name === "adjustment") assert.deepEqual([field.min, field.max], [-8, 12])
    if (name === "adjustment" && op.origin.kind === "command") {
      checkConstraint(plan, root, use, { min: -4, max: 8, nullable: false })
    } else assert.ok(!("inputConstraint" in use))
    assert.ok(source(field.span).startsWith(name + ": Field." + field.kind))
    assert.equal(source(use.input.span), prefix + name)
    for (const result of [writes, input]) {
      assert.ok(result.sites.some(site => site.operation?.id === op.origin.id && site.use?.field.id === fieldId))
    }
  }
}

test("同一目标的两个外键按各自角色反查有序唯一组合和普通索引", () => {
  const root = join(sample, "apps/links")
  const plan = compile(root)
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const link = plan.models.find(m => m.name === "GroupLink")
  const group = plan.models.find(m => m.name === "Group")
  const parent = group.fields.find(f => f.kind === "primaryKey")
  const source = link.fields.find(f => f.name === "sourceId")
  const target = link.fields.find(f => f.name === "targetId")
  const modelId = link.id
  const [all, from, to, inbound, wrong] = query(plan, { modelId }, { modelId, fieldId: source.id },
    { modelId, fieldId: target.id }, { span: parent.span }, { modelId, fieldId: parent.id }).results
  assert.equal(all.protection.reason, "static-only")
  assert.equal(wrong.reason, "field-not-found")
  assert.deepEqual(all.fields.filter(f => f.kind === "primaryKey").map(f => f.name), ["linkId"])
  assert.deepEqual(from.keyGroups.map(g => g.kind), ["unique"])
  assert.deepEqual(to.keyGroups.map(g => g.kind), ["unique", "index"])
  assert.deepEqual(inbound.sites.filter(s => s.role === "foreignKey").map(s => s.from.id), [source.id, target.id])
  for (const item of [from, to]) {
    assert.deepEqual(item.fields[0].targetKey, { modelId: group.id, fieldId: parent.id })
  }
  const [unique, index] = all.keyGroups
  assert.equal(snippet(unique.span), "[fields.sourceId, fields.targetId]")
  assert.deepEqual(unique.fields.map(member => snippet(member.span)), ["fields.sourceId", "fields.targetId"])
  assert.equal(snippet(index.span), "[fields.targetId]")
  const [definition, member, field] = query(plan, { span: unique.span }, { span: unique.fields[1].span },
    { span: target.span }).results
  assert.deepEqual(definition.sites[0].group, unique)
  assert.equal(member.sites[0].memberIndex, 1)
  assert.deepEqual(field.sites.filter(s => s.role === "keyGroup").map(s => s.group), [unique, index])
})

test("唯一读取从比较、输入和模型声明双向追到同一组条件，不借用普通索引或外表权限", () => {
  for (const app of ["links", "runs"]) {
    const root = join(sample, "apps", app)
    const plan = compile(root)
    const source = ({ file, start, end }) => read(join(root, file)).slice(start, end)
    const selected = plan.operations.find(op => op.action.bound?.kind === "uniqueOne")
    const operationId = selected.id
    const [op] = query(plan, { operationId }).results
    const { bound, resultMaxItems } = op.bounded
    const { group, rowKey } = bound
    assert.equal(resultMaxItems, null)
    assert.equal(op.bounded.resultNullable, true)
    assert.equal(op.bounded.onMissing, undefined)
    assert.equal(source(op.origin.execute), "one")
    assert.equal(rowKey.kind, "primaryKey")
    assert.equal(rowKey.modelId, op.origin.model.id)
    assert.equal(group.kind, app === "links" ? "unique" : "partialUnique")
    assert.equal(op.protection.reason, "static-only")
    assert.equal(op.execution.kind, "gap")
    assert.ok(op.uses.every(u => !u.join && u.field.modelId === rowKey.modelId && u.permission === u.role))
    const filters = op.uses.filter(use => use.role === "filter")
    assert.deepEqual(filters.map(u => u.field.name), app === "links" ? ["sourceId", "targetId"] : ["groupId", "endedAt"])
    assert.deepEqual(filters.map(u => u.conditionIndex), [0, 1])
    assert.equal(source(bound.whereSpan), filters.map(u => source(u.span)).join(" && "))
    for (const use of filters) {
      const spans = [use.span, use.reference, group.span, bound.whereSpan, op.origin.execute]
      if (use.operator === "equal") {
        const member = group.fields[use.conditionIndex]
        assert.equal(use.field.id, member.field.id)
        assert.equal(source(use.input.sourceSpan), use.field.name)
        assert.equal(source(use.input.span), "input." + use.field.name)
        assert.equal(use.input.optional, false)
        spans.push(member.span, use.input.span, use.input.sourceSpan)
      } else {
        assert.equal(use.operator, "isNull")
        assert.equal(use.input, undefined)
        assert.equal(group.predicate.field.id, use.field.id)
        assert.notDeepEqual(group.predicate.span, use.span)
        spans.push(group.predicate.span, group.predicate.fieldSpan)
      }
      for (const site of query(plan, ...spans.map(span => ({ span }))).results) {
        assert.ok(site.sites.some(s => s.operation?.id === operationId && s.use?.path === use.path))
      }
    }
    const reject = change => {
      const copy = structuredClone(plan)
      const { action } = copy.operations.find(op => op.id === operationId)
      change(action.bound, copy.models.find(model => model.id === rowKey.modelId))
      assert.throws(() => new ApiGraph(copy), /唯一读取/)
    }
    reject(b => b.keys[0].input = rowKey.name)
    reject(b => b.keys[0].fieldId = rowKey.id)
    reject(b => b.groupSpan = b.whereSpan)
    reject(b => b.whereSpan.end++)
    reject(b => b.keys[0].sourceSpan = b.keys[0].inputSpan)
    if (app === "links") {
      reject(b => b.keys.reverse())
      reject(b => b.keys.shift())
      reject((_, model) => model.unique = [])
      reject((_, model) => model.unique.push({ ...model.unique[0], fields: [...model.unique[0].fields].reverse() }))
    } else {
      reject(b => delete b.predicate)
      reject(b => b.predicate.fieldSpan = b.predicate.span)
      reject(b => b.predicate.fieldId = rowKey.id)
      reject(b => b.predicate.kind = "isNotNull")
      reject(b => {
        b.predicate.span.start = b.keys[0].span.end - 1
        b.predicate.fieldSpan.start = b.predicate.span.start
      })
    }
  }
})

test("唯一读取要求命中时，换序后的全部条件与声明错误仍归属同一次查询", async () => {
  for (const [app, source, code] of [
    ["links", "group-link/get.ts", "LINK_NOT_FOUND"],
    ["runs", "group-run/active.ts", "ACTIVE_RUN_NOT_FOUND"],
  ]) {
    await using copy = await mkdtempDisposable(join(target, "unique-"))
    const inventory = copyInventory(copy.path, "apps/" + app)
    const file = join(inventory, "api/web", source)
    const text = read(file).replace(", { nullable: true }", "")
      .replace("  execute(input)", `  errors: ["${code}"],\n  execute(input)`)
      .replace(".one()", `.one()\n    if (item === null) return api.fail("${code}")`)
      .replace(/\.where\(row => (.+) && (.+)\)/, ".where(row => $2 && $1)")
    writeFileSync(file, text)
    const plan = compile(join(copy.path, "apps", app))
    const { revision, buildId } = plan
    const { id: operationId, action } = plan.operations.find(o => o.action.bound?.kind === "uniqueOne")
    const { bound, onMissing } = action
    const [op, site] = query(plan, { operationId }, { span: onMissing.failSpan }).results
    assert.equal(op.bounded.resultNullable, false)
    assert.equal(site.sites.find(s => s.operation.id === operationId).declaredError, code)
    const filters = op.uses.filter(use => use.role === "filter")
    assert.deepEqual(filters.map(use => use.conditionIndex), [0, 1])
    assert.ok(filters[1].span.start < filters[0].span.start)
    assert.equal(filters[1].operator, bound.predicate ? "isNull" : "equal")

    // 合成记录只核对归因。缺少第二项时，不能证明完整组合或条件唯一适用。
    const graph = new ApiGraph(plan)
    const observe = conditionIndexes => {
      const traceId = "missing"
      const trace = { traceId, buildId, operationId, outcome: "failed", declaredError: code,
        inputCount: 1, sqlCount: 1, driverCallCount: 1,
        verificationStatus: "checked", verificationId: "verified", verificationAllowed: true,
        statements: [{ kind: "uniqueOne", columns: action.projection.map(p => p.field.field),
          inputIndexes: [], matchedIndexes: [], rowCount: 0, conditionIndexes }] }
      return graph.query({ revision, buildId, roots: [{ operationId, traceId }] }, [trace]).results[0].execution
    }
    const observed = observe([0, 1])
    assert.equal(observed.declaredError, code)
    assert.deepEqual(observed.statements[0].conditions.applied.map(c => c.span), filters.map(u => u.span))
    assert.equal(observe([0]).reason, "declared-error-mismatch")
    assert.equal(observe(undefined).reason, "declared-error-unverified")
    const original = bound.keys[0].sourceSpan
    bound.keys[0].sourceSpan = onMissing.responseSpan
    assert.throws(() => new ApiGraph(plan), /重叠/)
    bound.keys[0].sourceSpan = original
    bound.whereSpan.start = onMissing.bindingSpan.start
    assert.throws(() => new ApiGraph(plan), /未命中分支|唯一读取/)
  }
})

test("复合键集合从同一数组项反查有序键、字段来源和主键行范围", () => {
  const root = join(sample, "apps/links")
  const plan = compile(root)
  const source = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const { id: operationId, action } = plan.operations.find(op => op.action.bound.kind === "uniqueSet")
  const { itemsSpan, whereSpan, groupSpan } = action.bound
  const [op, ...sites] = query(plan, { operationId }, ...[itemsSpan, whereSpan, groupSpan].map(span => ({ span }))).results
  const { bound, resultMaxItems } = op.bounded
  assert.deepEqual([bound.items, bound.minItems, bound.maxItems, resultMaxItems], ["items", 0, 100, 100])
  assert.equal(source(bound.itemsSpan), "input.items")
  assert.equal(bound.group.kind, "unique")
  assert.equal(bound.rowKey.name, "linkId")
  assert.deepEqual(op.uses.map(u => [u.field.name, u.permission]), [
    ["linkId", "read"], ["sourceId", "read"], ["targetId", "read"], ["linkId", "order"],
    ["sourceId", "filter"], ["targetId", "filter"],
  ])
  const filters = op.uses.filter(use => use.role === "filter")
  assert.deepEqual(filters.map(use => use.field.id), bound.group.fields.map(member => member.field.id))
  assert.deepEqual(filters.map(use => use.conditionIndex), [0, 1])
  assert.equal(source(bound.whereSpan), "input.items.some(item => " + filters.map(u => source(u.span)).join(" && ") + ")")
  for (const use of filters) {
    assert.equal(use.input.items, bound.items)
    assert.equal(use.input.optional, false)
    assert.equal(source(use.input.sourceSpan), use.field.name)
    assert.equal(source(use.input.span), "item." + use.field.name)
    assert.equal(source(use.reference), "row." + use.field.name)
  }
  for (const site of sites) {
    const linked = site.sites.filter(s => s.operation?.id === operationId && s.role === "use")
    assert.deepEqual(linked.map(s => s.use), filters)
  }
  for (const change of [
    b => b.keys.pop(),
    b => b.keys.reverse(),
    b => b.keys[1].input = b.keys[0].input,
    b => b.keys[1].inputSpan = b.keys[0].inputSpan,
    b => {
      const { span, fieldSpan, inputSpan } = b.keys[0]
      Object.assign(b.keys[1], { span, fieldSpan, inputSpan })
    },
    b => b.keys[1].sourceSpan.start = b.keys[0].sourceSpan.end - 1,
    b => b.itemsSpan.start++,
    b => b.predicate = {},
    b => b.maxItems = 101,
    (_, a) => a.orderBy[0].direction = "desc",
    (_, a) => a.resultMaxItems = 99,
  ]) {
    const copy = structuredClone(plan)
    const next = copy.operations.find(o => o.id === operationId).action
    change(next.bound, next)
    assert.throws(() => new ApiGraph(copy), /唯一读取|复合键集合/)
  }
})

test("单列外键按完整唯一声明读取，行范围仍用主键，观察到筛选不证明库中已保护", async () => {
  await using copy = await mkdtempDisposable(join(target, "single-unique-"))
  const inventory = copyInventory(copy.path, "apps/links")
  const root = join(copy.path, "apps/links")
  // 单列实验只选原有操作。按完整复合键取集合的操作单独核对原模型。
  const entry = join(inventory, "links.ts")
  writeFileSync(entry, read(entry).replace(/^import .*groupLinkWebByKeys.*\n/m, "").replace(", groupLinkWebByKeys", ""))
  const declaration = join(inventory, "model/group-link.ts")
  const get = join(inventory, "api/web/group-link/get.ts")
  writeFileSync(declaration, read(declaration).replace("[fields.sourceId, fields.targetId]", "[fields.sourceId]"))
  writeFileSync(get, read(get).replace(",\n  targetId: GroupLink.fields.targetId", "")
    .replace(" && row.targetId === input.targetId", ""))
  const plan = compile(root)
  const { buildId, revision } = plan
  const model = plan.models.find(m => m.name === "GroupLink")
  const { id: operationId, action } = plan.operations.find(op => op.action.bound.kind === "uniqueOne")
  const [key] = action.bound.keys
  const [op] = query(plan, { operationId }).results
  const { group, rowKey } = op.bounded.bound
  assert.equal(rowKey.name, "linkId")
  assert.equal(group.kind, "unique")
  assert.deepEqual(group.fields.map(m => m.field.id), [key.fieldId])
  assert.deepEqual(group.span, model.unique[0].span)
  const filters = op.uses.filter(u => u.role === "filter")
  assert.deepEqual(filters.map(u => [u.conditionIndex, u.field.name, u.input.name, u.permission]),
    [[0, "sourceId", "sourceId", "filter"]])
  const shifted = structuredClone(plan)
  shifted.operations.find(op => op.id === operationId).action.bound.whereSpan.start--
  assert.throws(() => new ApiGraph(shifted), /等值比较须覆盖整段筛选条件/)

  // 本地合成语句只核对观察与保护证据的边界。
  const statement = { kind: "uniqueOne", columns: action.projection.map(p => p.field.field),
    inputIndexes: [], matchedIndexes: [], conditionIndexes: [0], rowCount: 1 }
  const trace = { buildId, operationId, traceId: "read", outcome: "read", inputCount: 1, resultCount: 1,
    verificationId: "check", verificationStatus: "checked", verificationAllowed: true, sqlCount: 1, statements: [statement] }
  const [observed] = new ApiGraph(plan).query({ revision, buildId, roots: [{ operationId, traceId: "read" }] }, [trace]).results
  assert.deepEqual(observed.execution.statements[0].conditions.applied.map(c => c.path), ["action.bound.keys[0]"])
  assert.equal(observed.protection.reason, "report-not-found")
  const inspect = inspectProtection(plan, model)
  const unprotected = inspect({ unique: [], newWritesProtected: false, existingRowsValidated: false })
  assert.deepEqual(unprotected.models[0].unique.unconfirmed, [[key.fieldId]])
  model.indexes.push(...model.unique)
  delete model.unique
  assert.throws(() => new ApiGraph(plan), /唯一读取/)
})

// 合成报告只核对证据判定，不代表目标库执行或准入。
function inspectProtection(plan, model) {
  const { revision, buildId } = plan
  const modelId = model.id
  const graph = new ApiGraph(plan)
  const verificationId = "check"
  const report = { buildId, verificationId, targetDigest: "db", snapshot: "s", checkedAt: "then", blockedOperations: [] }
  return changes => {
    const item = {
      modelId, table: model.table, fields: Object.fromEntries(model.fields.map(f => [f.id, f.column])),
      newWritesProtected: true, existingRowsValidated: true, differences: [], ...changes,
    }
    const request = { revision, buildId, targetDigest: "db", roots: [{ modelId, verificationId }] }
    return graph.query(request, [], [{ ...report, models: [item] }]).results[0].protection
  }
}

test("只按本次核验的同类有序字段确认，整体保护不能补出某个组合", () => {
  const plan = compile(join(sample, "apps/links"))
  const model = plan.models.find(m => m.name === "GroupLink")
  const [from, to] = model.unique[0].fields.map(m => m.fieldId)
  const inspect = inspectProtection(plan, model)
  assert.equal(inspect({}).reason, "unique-evidence-missing")
  assert.equal(inspect({}).models[0].unique.reason, "key-groups-unrecorded")
  const verified = inspect({ unique: [[from, to]], indexes: [[to]] }).models[0]
  assert.deepEqual(verified.unique.matched, [[from, to]])
  assert.deepEqual(verified.indexes.matched, [[to]])
  assert.ok(!("indexDifferences" in verified))
  const indexDifferences = ["普通索引缺失"]
  const costOnly = inspect({ unique: [[from, to]], indexes: [], indexDifferences })
  assert.equal(costOnly.kind, "verification")
  assert.equal(costOnly.models[0].newWritesProtected, true)
  assert.equal(costOnly.models[0].existingRowsValidated, true)
  assert.deepEqual(costOnly.models[0].indexes.unconfirmed, [[to]])
  assert.deepEqual(costOnly.models[0].indexDifferences, indexDifferences)
  assert.deepEqual(costOnly.models[0].differences, [])
  assert.equal(inspect({ unique: [[from, to]] }).models[0].indexes.reason, "key-groups-unrecorded")
  const conflict = inspect({ unique: [], indexes: [[from, to]] })
  assert.equal(conflict.reason, "inconsistent-protection")
  assert.ok(!("admission" in conflict))
  const missing = conflict.models[0]
  assert.deepEqual(missing.unique.unconfirmed, [[from, to]])
  assert.deepEqual(missing.indexes.additional, [[from, to]])
  assert.deepEqual(missing.indexes.unconfirmed, [[to]])
  const reversed = inspect({ unique: [[to, from]] }).models[0]
  assert.deepEqual(reversed.unique.matched, [])
  assert.deepEqual(reversed.unique.additional, [[to, from]])
  for (const unique of [[[from, from]], [[to, "foreign"]], [[from, to], [from, to]]]) {
    assert.equal(inspect({ unique }).models[0].unique.reason, "invalid-key-evidence")
  }
})

test("条件唯一从比较、字段访问和声明回查，空值条件不改变列表读取或外键目标", () => {
  const root = join(sample, "apps/runs")
  const plan = compile(root)
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const model = plan.models.find(m => m.name === "GroupRun")
  const group = plan.models.find(m => m.name === "Group")
  const endedAt = model.fields.find(f => f.name === "endedAt")
  const groupId = model.fields.find(f => f.name === "groupId")
  const modelId = model.id
  const [byTime, byKey, operation] = query(plan, { modelId, fieldId: endedAt.id },
    { modelId, fieldId: groupId.id }, { operationId: plan.operations[0].id }).results
  assert.deepEqual(byTime.keyGroups, byKey.keyGroups)
  assert.equal(byTime.protection.reason, "static-only")
  assert.equal(byTime.keyGroups.length, 1)
  const [constraint] = byTime.keyGroups
  assert.equal(constraint.kind, "partialUnique")
  assert.equal(constraint.fields[0].field.targetKey.fieldId, group.fields.find(f => f.kind === "primaryKey").id)
  assert.equal(snippet(constraint.fields[0].span), "fields.groupId")
  const { predicate } = constraint
  assert.equal(predicate.kind, "isNull")
  assert.equal(predicate.field.id, endedAt.id)
  assert.equal(snippet(predicate.span), "row.endedAt === null")
  assert.equal(snippet(predicate.fieldSpan), "row.endedAt")
  const [definition, ...sites] = query(plan, { span: constraint.span }, { span: predicate.span },
    { span: predicate.fieldSpan }, { span: endedAt.span }).results
  assert.deepEqual(definition.sites[0].group, constraint)
  for (const site of sites) {
    assert.deepEqual(site.sites.find(s => s.role === "keyPredicate").group, constraint)
  }
  assert.equal(operation.bounded.bound.kind, "limit")
  assert.equal(operation.bounded.bound.limit, 10)
  const projection = operation.uses.find(use => use.role === "read" && use.field.id === endedAt.id)
  assert.equal(projection.field.kind, "instant")
  assert.equal(projection.field.nullable, true)
  assert.ok(!operation.uses.some(use => use.role === "filter"))
})

test("分页降序和限量升序都将空值排在末尾，按原字段追溯排序与主键收尾", () => {
  const root = join(sample, "apps/runs")
  const plan = compile(root)
  const source = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const model = plan.models.find(m => m.name === "GroupRun")
  const field = model.fields.find(f => f.name === "endedAt")
  const [byField] = query(plan, { modelId: model.id, fieldId: field.id }).results
  const sites = byField.orderSites
  assert.equal(sites.length, 2)
  const page = sites.find(s => s.operation.kind === "query")
  const top = sites.find(s => s.operation.kind === "boundedQuery")
  for (const [site, direction] of [[page, "desc"], [top, "asc"]]) {
    const operationId = site.operation.id
    const { span, reference } = site.use
    const [op, method, column, execution] = query(plan, { operationId }, { span },
      { span: reference }, { span: site.operation.execute }).results
    assert.equal(source(span), "orderBy")
    assert.match(source(reference), /\.endedAt$/)
    assert.equal(op.execution.reason, "no-trace-requested")
    assert.equal(op.protection.reason, "static-only")
    if (site === top) assert.equal(op.bounded.bound.limit, 4)
    const order = op.uses.filter(u => u.role === "order")
    assert.deepEqual(order.map(u => [u.field.name, u.direction, u.nulls, u.permission]), [
      ["endedAt", direction, "last", "order"], ["runId", "asc", undefined, "order"],
    ])
    assert.ok(order.every(u => u.field.modelId === model.id && !u.join))
    for (const result of [method, column, execution]) {
      assert.ok(result.sites.some(s => s.operation?.id === operationId && s.use?.field.id === field.id && s.use.role === "order"))
    }
  }
  for (const change of [
    terms => terms[0].direction = "first",
    terms => terms[0].span = terms[1].span,
    terms => terms[0].field.span = field.span,
    terms => terms[1].field.field = "groupId",
    terms => Object.assign(terms[1].field, { model: "Group", field: "groupId", via: "groupId" }),
    (terms, models) => {
      Object.assign(terms[0].field, { model: "Group", field: "groupName", via: "groupId" })
      models.find(m => m.name === "Group").fields.find(f => f.name === "groupName").nullable = true
    },
  ]) {
    const copy = structuredClone(plan)
    change(copy.operations.find(op => op.id === page.operation.id).action.orderBy, copy.models)
    assert.throws(() => new ApiGraph(copy), /排序/)
  }
})

test("含条件唯一的读取候选只交付本行外键和可空瞬时值，目标主键改换身份后旧核对失效", async () => {
  await using copy = await mkdtempDisposable(join(target, "runs-"))
  const inventory = copyInventory(copy.path, "apps/runs")
  const root = join(copy.path, "apps/runs")
  const plan = compile(root)
  const { buildId, revision } = plan
  const operationId = "4175c880-208f-429a-b091-5d255ac5a63f"
  const selection = { operationId, input: [], output: ["list.runId", "list.groupId", "list.endedAt"] }
  const scope = { providerApplicationId: "189c1e48-049e-4ff9-9ab0-f1eded7d754c",
    consumerProjectId: randomUUID(), target: "web", buildId, operations: [selection] }
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(copy.path, name + ".json"))
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(scope))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
  const check = lintCandidate(file, approved, actual, 0)
  const { candidateId, target: client, consumerProjectId } = check.candidate
  const roots = [{ operationId }]
  const report = new ApiGraph(plan, check).query({ revision, buildId, roots,
    candidate: { candidateId, target: client, consumerProjectId } })
  const [op] = report.results
  assert.equal(report.authorization, "requirements-only")
  assert.equal(op.protection.reason, "static-only")
  assert.deepEqual(op.candidate.contract, { kind: "query", errors: queryErrors, input: { kind: "none" }, output: {
    kind: "list", name: "list", maxItems: 10, fields: [
      { name: "runId", kind: "uuid", nullable: false }, { name: "groupId", kind: "uuid", nullable: false },
      { name: "endedAt", kind: "instant", nullable: true },
    ],
  } })
  assert.deepEqual(op.uses.map(u => [u.field.name, u.permission]), [
    ["runId", "read"], ["groupId", "read"], ["endedAt", "read"], ["runId", "order"],
  ])
  assert.ok(op.uses.every(u => !u.join && u.field.modelId === op.origin.model.id))
  const [, foreign, time] = op.candidate.output.map(path => op.uses.find(u => u.path === path.source))
  const [parent, source] = query(plan, foreign.field.targetKey,
    { modelId: foreign.field.modelId, fieldId: foreign.field.id }).results
  assert.equal(parent.fields[0].kind, "primaryKey")
  assert.equal(parent.origin.moduleId, foreign.field.moduleId)
  assert.notEqual(parent.fields[0].id, foreign.field.id)
  assert.equal(source.keyGroups[0].predicate.field.id, time.field.id)

  // 仅核对篡改后的结构有无矛盾。这些副本不是正式候选。
  for (const change of [
    (p, output) => output.fields[2].nullable = false,
    (p, output) => output.fields[2].kind = "localDateTime",
    (p, output) => output.fields[1].targetKey = foreign.field.targetKey,
    p => p.operations[0].action.orderBy[0].direction = "desc",
    p => p.operations[0].action.orderBy[0].field.field = "groupId",
    p => p.operations[0].action.resultMaxItems = 1,
    (p, output) => {
      const { action } = p.operations[0]
      action.bound.limit = 101
      action.resultMaxItems = 101
      output.maxItems = 101
    },
    p => {
      const op = p.operations[0]
      op.serviceCalls = [{ serviceId: null, moduleId: op.moduleId, name: "readRows",
        declaration: op.span, call: op.execute, argument: op.span, parameter: op.span }]
    },
    p => p.models.find(m => m.id === parent.origin.id).fields[0].nullable = true,
  ]) {
    const altered = structuredClone(plan)
    const evidence = structuredClone(check)
    change(altered, evidence.candidate.operations[0].output)
    evidence.evidenceId = digest([altered, evidence.approval, evidence.candidate])
    assert.throws(() => new ApiGraph(altered, evidence), /类型|可空性|主键/)
  }
  const declaration = join(inventory, "model/group.ts")
  const replacement = randomUUID()
  writeFileSync(declaration, read(declaration).replace(parent.fields[0].id, replacement))
  const next = compile(root)
  const [changed] = query(next, ...roots).results
  assert.equal(changed.uses[1].field.id, foreign.field.id)
  assert.equal(changed.uses[1].field.targetKey.fieldId, replacement)
  assert.throws(() => new ApiGraph(next, check), /证据已变化/)
})

test("条件唯一需要本次核验的键和空值条件，全表唯一、缺失和未匹配分开报告", () => {
  const plan = compile(join(sample, "apps/runs"))
  const model = plan.models.find(m => m.name === "GroupRun")
  const inspect = inspectProtection(plan, model)
  const fields = [model.fields.find(f => f.name === "groupId").id]
  const predicate = { kind: "isNull", fieldId: model.fields.find(f => f.name === "endedAt").id }
  const partialUnique = [{ fields, predicate }]
  const confirmed = inspect({ unique: [], partialUnique })
  assert.equal(confirmed.admission, "snapshot-only")
  assert.deepEqual(confirmed.models[0].unique.matched, [])
  assert.deepEqual(confirmed.models[0].partialUnique.matched, partialUnique)
  const missing = inspect({ unique: [] })
  assert.equal(missing.reason, "unique-evidence-missing")
  assert.equal(missing.models[0].partialUnique.reason, "key-groups-unrecorded")
  assert.equal(inspect({ partialUnique }).reason, "unique-evidence-missing")
  const relaxed = inspect({ unique: [fields], partialUnique: [] })
  assert.equal(relaxed.reason, "inconsistent-protection")
  assert.ok(!("admission" in relaxed))
  assert.deepEqual(relaxed.models[0].unique.additional, [fields])
  assert.deepEqual(relaxed.models[0].partialUnique.unconfirmed, partialUnique)
  const blocked = inspect({ unique: [], partialUnique: [], newWritesProtected: false,
    existingRowsValidated: false, differences: ["条件不匹配"] })
  assert.deepEqual(blocked.models[0].partialUnique.unconfirmed, partialUnique)
  assert.deepEqual(blocked.models[0].differences, ["条件不匹配"])
  for (const changed of [{ ...predicate, kind: "isNotNull" }, { ...predicate, fieldId: fields[0] },
    { ...predicate, fieldId: "endedAt" }, { ...predicate, sql: "ended_at IS NULL" }]) {
    const invalid = inspect({ unique: [], partialUnique: [{ fields, predicate: changed }] })
    assert.equal(invalid.models[0].partialUnique.reason, "invalid-key-evidence")
    assert.ok(!("admission" in invalid))
  }
})

test("从操作查到应用、集合和跨包导入，停用只留下声明", () => {
  const enabled = compile(sample)
  const lint = lintApi(join(sample, "tsconfig.json"))
  assert.equal(lint.status, 0)
  assert.equal(lint.output.complete, true)
  assert.equal(lint.output.buildId, enabled.buildId)
  const disabled = compile(join(sample, "apps/disabled"))
  const group = enabled.assembly.groups.find(group => group.selectedAt)
  const { moduleId, selectedAt } = group
  const roots = group.members.map(({ id }) => ({ operationId: id }))
  const { assembly, results } = query(enabled, { moduleId }, { span: selectedAt }, ...roots)
  const [module, selection, ...operations] = results
  assert.equal(assembly.application.id, enabled.assembly.application.id)
  assert.ok(module.sites.some(site => site.role === "import" && site.consumerId === assembly.project.id))
  assert.equal(selection.sites.filter(site => site.role === "member").length, roots.length)
  assert.equal(read(join(sample, entry)).slice(selectedAt.start, selectedAt.end), group.name)
  for (const op of operations) {
    assert.equal(op.kind, "operation")
    assert.equal(op.membership.group.module.id, moduleId)
    assert.deepEqual(op.origin.span, op.membership.declaration)
    assert.equal(op.execution.reason, "no-trace-requested")
  }
  const update = operations.find(op => op.origin.kind === "command")
  assert.equal(update.batch.recovery, "receipt")
  checkOptionalWrites(enabled, update, sample, "item.")
  for (const op of query(disabled, ...roots).results) {
    assert.equal(op.membership.group.module.id, moduleId)
    assert.equal(op.membership.group.selectedAt, null)
    assert.equal(op.execution.reason, "not-selected")
    assert.ok(!("uses" in op))
  }
})

test("按独立批准范围反查正式分页候选，拒绝替换消费方、缩减路径和改写候选", async () => {
  await using dir = await mkdtempDisposable(join(target, "candidate-"))
  const plan = compile(sample)
  const { revision, buildId } = plan
  const operationId = "5a4ad79f-40a8-48f1-aaac-c04481beb2d2"
  const selection = {
    operationId, input: ["pageIndex", "pageSize", "enabled", "groupName"],
    output: ["list.itemId", "list.name", "list.groupName", "list.quantity", "list.memo", "list.version", "total"],
  }
  const scope = {
    providerApplicationId: "56b63028-5843-4364-9722-868ea9dba1fd", consumerProjectId: randomUUID(),
    target: "web", buildId, operations: [selection],
  }
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(dir.path, name + ".json"))
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(scope))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
  const check = status => lintCandidate(file, approved, actual, status)
  const verified = check(0)
  const graph = new ApiGraph(plan, verified)
  const { consumerProjectId, target: client, candidateId } = verified.candidate
  const candidate = { consumerProjectId, target: client, candidateId }
  const roots = [{ operationId }, { operationId: plan.operations.find(op => op.action.kind === "command").id }]
  const request = { revision, buildId, candidate, roots }
  const altered = structuredClone(verified)
  altered.approval.operations[0].input.pop()
  altered.evidenceId = digest([plan, altered.approval, altered.candidate])
  assert.throws(() => new ApiGraph(plan, altered), /批准/)
  altered.approval = verified.approval
  altered.candidate.operations[0].input.fields.find(f => f.name === "groupName").maxLength = 80
  altered.evidenceId = digest([plan, altered.approval, altered.candidate])
  assert.throws(() => new ApiGraph(plan, altered), /长度上限/)
  verified.candidate.operations[0].input.maxOffset = 1
  assert.throws(() => new ApiGraph(plan, verified), /证据已变化/)
  const [op, excluded] = graph.query(request).results
  assert.equal(op.candidate.status, "candidate-only")
  assert.equal(op.execution.reason, "no-trace-requested")
  assert.equal(excluded.reason, "operation-not-in-candidate")
  assert.deepEqual(op.candidate.input.map(p => p.path), selection.input)
  assert.deepEqual(op.candidate.output.map(p => p.path), selection.output)
  assert.equal(op.candidate.contract.input.maxOffset, 100000)
  assert.equal(op.candidate.contract.output.total.min, "0")
  const quantity = op.candidate.contract.output.fields.find(f => f.name === "quantity")
  assert.equal(quantity.min, 0)
  assert.ok(!("max" in quantity))
  assert.ok(!JSON.stringify(op.candidate.contract).includes("groupId"))
  assert.deepEqual(op.uses.filter(u => u.join).map(u => u.role), ["read", "filter", "order"])
  const [projection, filter, order] = op.uses.filter(u => u.join)
  checkConstraint(plan, sample, filter, { maxLength: 40 })
  assert.equal(filter.input.optional, true)
  assert.equal(filter.field.maxLength, 80)
  assert.deepEqual(projection.field, filter.field)
  assert.ok(!("inputConstraint" in projection) && !("inputConstraint" in order))
  assert.deepEqual(op.candidate.contract.input.fields.find(f => f.name === "groupName"),
    { name: "groupName", kind: "text", nullable: false, optional: true, maxLength: 40 })
  assert.equal(op.candidate.contract.output.fields.find(f => f.name === "groupName").maxLength, 80)
  const other = { ...candidate, consumerProjectId: randomUUID() }
  assert.equal(graph.query({ ...request, candidate: other }).results[0].reason, "candidate-mismatch")
  writeFileSync(actual, JSON.stringify(verified.candidate))
  assert.equal(check(1).kind, "mismatch")
  selection.output.pop()
  writeFileSync(approved, JSON.stringify(scope))
  assert.equal(check(2).kind, "configuration")
})

test("请求局部限制不能串列、放宽或更改键条件，正式 Lint 指向原设置", async () => {
  await using copy = await mkdtempDisposable(join(target, "request-"))
  const inventory = copyInventory(copy.path, "src")
  const plan = compile(copy.path)
  const command = plan.operations.find(op => op.action.kind === "command").action
  const assignment = command.set.find(value => value.field === "adjustment")
  const original = assignment.inputConstraint
  const model = plan.models.find(m => m.name === command.model)
  const quantity = model.fields.find(field => field.name === "quantity")
  for (const change of [
    { fieldId: quantity.id },
    { min: -9 }, { max: 13 }, { min: 5, max: 4 }, { nullable: true }, { maxLength: 40 },
    { sourceSpan: original.span }, { span: null }, { default: 0 },
  ]) {
    assignment.inputConstraint = { ...original, ...change }
    assert.throws(() => new ApiGraph(plan))
  }
  assignment.inputConstraint = original
  command.version.inputConstraint = original
  assert.throws(() => new ApiGraph(plan), /局部限制/)

  const request = join(inventory, "api/web/item/request/list.ts")
  writeFileSync(request, read(request).replace("maxLength: 40", "maxLength: 81"))
  const failed = lintApi(join(copy.path, "tsconfig.json"))
  assert.equal(failed.status, 1)
  assert.equal(failed.output.kind, "source")
  const { file, start, end } = failed.output.diagnostics[0].span
  assert.equal(read(join(copy.path, file)).slice(start, end), "{ maxLength: 81 }")
})

test("分页候选合同相同，仍按每次存在判断反查父子键和同项条件", async () => {
  await using dir = await mkdtempDisposable(join(target, "exists-"))
  const root = join(sample, "apps/exists")
  const plan = compile(root)
  const { revision, buildId } = plan
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const expected = new Map([["groupWebSameItem", [0, 0]], ["groupWebSeparateItems", [0, 1]]])
  assert.equal(plan.operations.length, expected.size)
  const roots = plan.operations.map(({ id }) => ({ operationId: id }))
  const input = ["pageIndex", "pageSize"]
  const output = ["list.groupId", "list.name", "total"]
  const scope = { providerApplicationId: plan.assembly.application.id, consumerProjectId: randomUUID(),
    target: "web", buildId, operations: roots.map(({ operationId }) => ({ operationId, input, output })) }
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(dir.path, name + ".json"))
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(scope))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
  const check = lintCandidate(file, approved, actual, 0)
  const { candidateId, consumerProjectId, target: client } = check.candidate
  const { results } = new ApiGraph(plan, check).query({ revision, buildId, roots,
    candidate: { candidateId, consumerProjectId, target: client } })
  assert.deepEqual(results[0].candidate.contract, results[1].candidate.contract)
  for (const [i, { name, action }] of plan.operations.entries()) {
    const op = results[i]
    assert.deepEqual(op.candidate.input.map(p => p.path), input)
    assert.deepEqual(op.candidate.output.map(p => p.path), output)
    assert.deepEqual(op.candidate.contract.input.fields, [])
    assert.deepEqual(op.candidate.contract.errors, queryErrors)
    assert.equal(op.execution.reason, "no-trace-requested")
    const [page] = query(plan, { span: action.page.span }).results
    assert.deepEqual(page.sites.filter(s => s.use).map(s => s.use), op.uses)
    assert.deepEqual(op.uses.filter(u => u.role === "read").map(u => u.output), ["groupId", "name"])
    const filters = op.uses.filter(u => u.role === "filter")
    assert.deepEqual(filters.map(u => u.conditionIndex), [0, 1])
    assert.deepEqual(filters.map(u => u.exists.index), expected.get(name))
    assert.deepEqual(filters.map(u => snippet(u.span)), ["item.enabled", "item.quantity > 0"])
    assert.deepEqual(filters.map(u => snippet(u.reference)), ["item.enabled", "item.quantity"])
    for (const [index, predicate] of action.exists.entries()) {
      const [call, key, term] = query(plan, { span: predicate.span }, { span: predicate.foreignKey.span },
        { span: predicate.conditions[0].span }).results
      const group = call.sites.map(s => s.use)
      const [join, ...conditions] = group
      assert.equal(snippet(join.exists.span), "whereExists")
      assert.deepEqual(conditions, filters.filter(u => u.exists.index === index))
      assert.deepEqual(key.sites.map(s => s.use), [join])
      assert.deepEqual(term.sites.map(s => s.use), [conditions[0]])
      assert.equal(join.role, "join")
      assert.deepEqual([join.join.from.model, join.join.to.model], ["Item", "Group"])
      assert.deepEqual(join.join.from.targetKey, { modelId: op.origin.model.id, fieldId: join.join.to.id })
      assert.deepEqual(join.exists.rowModelIds, { parent: op.origin.model.id, child: conditions[0].field.modelId })
    }
  }
  const misplaced = structuredClone(plan)
  misplaced.operations[0].action.exists = plan.operations[1].action.exists
  assert.throws(() => new ApiGraph(misplaced), /关联存在筛选/)
  const changed = structuredClone(plan)
  const groups = changed.operations.find(op => op.action.exists.length === 2).action.exists
  const second = groups.pop()
  groups[0].conditions.push(...second.conditions)
  assert.throws(() => new ApiGraph(changed, check), /证据已变化/)
  for (const [key, value] of Object.entries({
    maxOffset: 100001, minPageIndex: 0, defaultPageIndex: 2, maxPageIndex: 50, minPageSize: 0,
  })) {
    const altered = structuredClone(check)
    altered.candidate.operations[0].input[key] = value
    altered.evidenceId = digest([plan, altered.approval, altered.candidate])
    assert.throws(() => new ApiGraph(plan, altered), /分页候选/)
  }
  const leaked = check.candidate.operations[0]
  leaked.input.exists = plan.operations[0].action.exists
  writeFileSync(actual, JSON.stringify(check.candidate))
  assert.equal(lintCandidate(file, approved, actual, 1).kind, "mismatch")
  check.evidenceId = digest([plan, check.approval, check.candidate])
  assert.throws(() => new ApiGraph(plan, check), /候选/)
})

test("从分组结果和预览取值位置反查共享条件、分组键、汇总与稳定排序", () => {
  const plan = compile(sample)
  const operation = plan.operations.find(op => op.action.kind === "groupedQuery")
  const { sites, conditions, preview, aggregate } = operation.action
  const [op, result, lookup] = query(plan, { operationId: operation.id }, { span: sites.result },
    { span: sites.lookupPreview }).results
  assert.equal(op.grouped.preview.limit, preview.limit)
  assert.equal(op.grouped.aggregate.sumName, aggregate.sumName)
  assert.deepEqual(op.uses.filter(use => use.role === "filter").map(use => use.value), conditions.map(c => c.value))
  for (const position of [result, lookup]) {
    const uses = position.sites.filter(site => site.role === "use").map(site => site.use)
    assert.deepEqual(uses.filter(use => use.role === "filter").map(use => use.span), conditions.map(c => c.span))
    assert.deepEqual(uses.filter(use => use.role === "order" && use.stages.includes("groupPreview"))
      .map(use => use.reference), preview.orderBy.map(order => order.field.span))
  }
  assert.deepEqual(op.uses.filter(use => use.role === "aggregate").map(use => use.reference),
    [aggregate.key.span, aggregate.sum.span])
  assert.equal(op.execution.reason, "no-trace-requested")
  aggregate.sum.field = "adjustment"
  assert.throws(() => new ApiGraph(plan), /组内预览的合计/)
})

test("分组缺失错误仅代表同版声明和失败位置，拒绝非法名称和框架保留码", () => {
  const plan = compile(sample)
  const { id, action } = plan.operations.find(op => op.action.kind === "groupedQuery")
  const { file, start, end } = action.sites.fail
  const [op, atFail] = query(plan, { operationId: id }, { span: action.sites.fail }).results
  assert.equal(op.grouped.missingError, "INCOMPLETE_GROUP")
  assert.equal(read(join(sample, file)).slice(start, end), 'api.fail("INCOMPLETE_GROUP")')
  assert.equal(atFail.sites.find(s => s.step === "fail" && s.operation.id === id).declaredError, op.grouped.missingError)
  assert.equal(op.execution.reason, "no-trace-requested")
  for (const code of ["", "bad_case", "1BAD", "BAD-KEY", "A".repeat(64),
    ...queryErrors, "CONFLICT", "COMMIT_UNKNOWN", "CANCELLED"]) {
    action.missingError = code
    assert.throws(() => new ApiGraph(plan), /声明错误码/)
  }
})

test("分组错误重复或冒用框架码时，Lint 保留正式编译器的原位置", async () => {
  await using copy = await mkdtempDisposable(join(target, "errors-"))
  const inventory = copyInventory(copy.path, "src")
  const row = join(inventory, "api/web/group/list.ts")
  const original = read(row)
  for (const [invalid, literal] of [
    [original.replaceAll("INCOMPLETE_GROUP", "COMMIT_UNKNOWN"), '"COMMIT_UNKNOWN"'],
    [original.replace('["INCOMPLETE_GROUP"]', '["INCOMPLETE_GROUP", "INCOMPLETE_GROUP"]'), '"INCOMPLETE_GROUP"'],
  ]) {
    writeFileSync(row, invalid)
    const { status, output } = lintApi(join(copy.path, "tsconfig.json"))
    assert.equal(status, 1)
    assert.equal(output.kind, "source")
    // 指向声明中的保留码或第二个重复项，不能挪到下面的 api.fail。
    const start = invalid.lastIndexOf(literal, invalid.indexOf("]", invalid.indexOf("errors: [")))
    assert.ok(output.diagnostics.some(({ span }) => span && join(copy.path, span.file) === row &&
      span.start === start && span.end === start + literal.length))
  }
})

test("游标候选按完整路径区分父子同名字段、汇总、主游标和每组预览", async () => {
  await using copy = await mkdtempDisposable(join(target, "cursor-"))
  const inventory = copyInventory(copy.path, "src")
  const operationId = "b80dc843-59db-40b1-b014-f06ae8c4f14e"
  const selection = { operationId, input: ["cursor", "pageSize"], output: [
    "list.groupId", "list.name", "list.itemCount", "list.totalQuantity", "list.items.itemId",
    "list.items.name", "list.items.quantity", "list.hasMore", "next",
  ] }
  const scope = { providerApplicationId: "56b63028-5843-4364-9722-868ea9dba1fd",
    consumerProjectId: randomUUID(), target: "web", operations: [selection] }
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(copy.path, name + ".json"))
  function project(plan) {
    const { buildId, revision } = plan
    writeFileSync(file, JSON.stringify(plan))
    writeFileSync(approved, JSON.stringify({ ...scope, buildId }))
    writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
    const check = lintCandidate(file, approved, actual, 0)
    const { candidateId, consumerProjectId, target } = check.candidate
    const [op] = new ApiGraph(plan, check).query({ revision, buildId, roots: [{ operationId }],
      candidate: { candidateId, consumerProjectId, target } }).results
    return { op, check }
  }
  const plan = compile(copy.path)
  const { op, check } = project(plan)
  const { input, output, contract } = op.candidate
  assert.equal(op.execution.reason, "no-trace-requested")
  assert.deepEqual(input.map(p => p.path), selection.input)
  assert.deepEqual(output.map(p => p.path), selection.output)
  assert.deepEqual(contract.errors, [...queryErrors, "INCOMPLETE_GROUP"])
  assert.ok(!("recovery" in contract))
  const link = name => output.find(p => p.path === name)
  const source = name => op.uses.find(use => use.path === link(name).source)
  assert.equal(source("list.name").field.name, "groupName")
  assert.equal(source("list.items.name").field.name, "itemName")
  assert.equal(source("list.items.quantity").field.id, source("list.totalQuantity").field.id)
  assert.equal(source("list.totalQuantity").role, "aggregate")
  assert.equal(source("list.items.quantity").role, "read")
  for (const page of [...input, link("next")]) {
    assert.equal(page.source, "action.page")
    assert.deepEqual(page.span, op.paging.span)
  }
  assert.deepEqual(link("list.itemCount").span, op.grouped.aggregate.span)
  assert.deepEqual(link("list.hasMore").span, op.grouped.preview.span)
  assert.equal(contract.output.preview.maxItems, 2)
  assert.equal(contract.output.maxItems, 100)
  for (const change of [
    c => c.input.kind = "page",
    c => c.output.preview.maxItems++,
    c => c.output.preview.fields[1].fieldId = source("list.name").field.id,
    c => c.output.count.min = "0",
    c => c.output.sum.min = "1",
    c => c.output.hasMore.nullable = true,
    c => c.output.next.nullable = false,
    c => c.errors.pop(),
    c => c.errors[7] = "CONFLICT",
    (_, a) => a.output[5] = "list.name",
  ]) {
    const altered = structuredClone(check)
    change(altered.candidate.operations[0], altered.approval.operations[0])
    altered.evidenceId = digest([plan, altered.approval, altered.candidate])
    assert.throws(() => new ApiGraph(plan, altered), /候选/)
  }
  const row = join(inventory, "api/web/group/response/list-row.ts")
  const list = join(inventory, "api/web/group/list.ts")
  writeFileSync(row, read(row).replace("previewSize = 2", "previewSize = 3"))
  writeFileSync(list, read(list).replaceAll("INCOMPLETE_GROUP", "PARTIAL_RESULT"))
  const next = compile(copy.path)
  assert.throws(() => new ApiGraph(next, check), /证据已变化/)
  const changed = project(next).op.candidate.contract
  assert.equal(changed.output.preview.maxItems, 3)
  assert.deepEqual(changed.errors, [...queryErrors, "PARTIAL_RESULT"])
  assert.deepEqual(changed.output.next, contract.output.next)
})

test("全局前几组的排序复用同一合计与键，计数只追溯通过筛选的贡献行", () => {
  const root = join(sample, "apps/totals")
  const plan = compile(root)
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const [operation] = plan.operations
  const { action, execute } = operation
  assert.equal(action.kind, "aggregateQuery")
  const [op, result, call, count, limit, sum] = query(plan, { operationId: operation.id },
    { span: action.resultSpan }, { span: execute }, { span: action.countSpan },
    { span: action.limitSpan }, { span: action.aggregate.sum.span }).results
  const uses = site => site.sites.filter(s => s.use).map(s => s.use)
  assert.deepEqual(uses(result), op.uses)
  assert.deepEqual(uses(call), op.uses)
  assert.equal(op.aggregate.limit, 10)
  assert.equal(op.aggregate.resultMaxItems, 100)
  assert.equal(op.origin.model.name, "Item")
  assert.ok(op.uses.every(u => u.field.modelId === op.aggregate.rowModelId && !u.join))
  assert.deepEqual(op.uses.map(u => [u.role, u.field.name]), [
    ["filter", "enabled"], ["filter", "quantity"], ["aggregate", "groupId"], ["aggregate", "quantity"],
    ["read", "groupId"], ["order", "quantity"], ["order", "groupId"],
  ])
  assert.deepEqual(uses(count).map(u => u.path), ["action.conditions[0]", "action.conditions[1]", "action.aggregate.key"])
  assert.deepEqual(uses(sum).map(u => u.role), ["aggregate", "order"])
  assert.deepEqual(uses(limit).map(u => [u.orderSource, u.direction, snippet(u.span)]), [
    ["action.aggregate.sum", "desc", "db.value(item, ItemTotals.fields.totalQuantity)"],
    ["action.aggregate.key", "asc", "item.groupId"],
  ])
  assert.deepEqual([op.aggregate.count, op.aggregate.sum].map(u => [u.name, u.kind, u.nullable, u.encoding]),
    [["itemCount", "int64", false, "decimal-string"], ["totalQuantity", "int64", false, "decimal-string"]])
})

test("可空整数合计沿用原列，排序空值在后，计数仍覆盖全部入选行", async () => {
  await using dir = await mkdtempDisposable(join(target, "nullable-sum-"))
  const inventory = copyInventory(dir.path, "apps/totals")
  const source = join(inventory, "api/web/item/top-groups.ts")
  writeFileSync(source, read(source).replaceAll("totalQuantity", "totalAdjustment")
    .replace("Field.sum(Item.fields.quantity)", "Field.sum(Item.fields.adjustment)"))
  const plan = compile(join(dir.path, "apps/totals"))
  const { id: operationId, action } = plan.operations[0]
  const [op, atSum, atCount] = query(plan, { operationId },
    { span: action.aggregate.sum.span }, { span: action.countSpan }).results
  const { count, sum, rowModelId: modelId } = op.aggregate
  assert.deepEqual([sum.name, sum.kind, sum.nullable, sum.encoding], ["totalAdjustment", "int64", true, "decimal-string"])
  assert.equal(count.nullable, false)
  assert.deepEqual(atCount.sites.flatMap(s => s.use ? [s.use.field.name] : []), ["enabled", "quantity", "groupId"])
  const [field] = query(plan, { modelId, fieldId: sum.fieldId }).results
  const aggregate = field.aggregateSites[0].use
  const order = field.orderSites[0].use
  assert.deepEqual(atSum.sites.map(s => s.use), [aggregate, order])
  assert.deepEqual([aggregate.field.name, aggregate.permission, order.permission], ["adjustment", "aggregate", "order"])
  assert.deepEqual([order.orderSource, order.direction, order.nulls], [aggregate.path, "desc", "last"])
  assert.deepEqual(order.span, action.orderBy[0].span)
  assert.equal(op.execution.reason, "no-trace-requested")
})

function groupedCandidate(directory) {
  const file = join(directory, "plan.json")
  const actual = join(directory, "candidate.json")
  const scope = join(sample, "client/totals-scope.json")
  writeFileSync(file, JSON.stringify(compile(join(sample, "apps/totals"))))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, scope]))
  return { file, actual, check: lintCandidate(file, scope, actual, 0) }
}

test("无分组总计按筛选范围计数，只有合计关联原列，不能沿用按组批准的候选", async () => {
  await using dir = await mkdtempDisposable(join(target, "total-"))
  const inventory = copyInventory(dir.path, "apps/totals")
  const source = join(inventory, "api/web/item/top-groups.ts")
  const original = read(source)
  writeFileSync(source, original.replace("  groupId: Item.fields.groupId,\n", "")
    .replace("Field.sum(Item.fields.quantity)", "Field.sum(Item.fields.quantity, { nullable: true })")
    .replace("Field.array(ItemTotals)", "Field.array(ItemTotals, { minItems: 1, maxItems: 1 })")
    .replace(/      \.(groupBy|orderBy|limit)\(.*\n/g, ""))
  const plan = compile(join(dir.path, "apps/totals"))
  const { id: operationId, action, execute } = plan.operations[0]
  const [op, count, sum, field, result, terminal] = query(plan, { operationId },
    ...[action.countSpan, action.sumSpan, action.sum.span, action.resultSpan, execute].map(span => ({ span }))).results
  assert.equal(op.origin.kind, "totalQuery")
  assert.deepEqual([op.total.resultMinItems, op.total.resultMaxItems], [1, 1])
  assert.deepEqual([op.total.count.min, op.total.count.nullable, op.total.sum.nullable], ["0", false, true])
  const uses = site => site.sites.flatMap(s => s.use ? [s.use] : [])
  assert.deepEqual(uses(count).map(u => u.permission), ["filter", "filter"])
  assert.deepEqual(uses(sum), op.uses)
  assert.deepEqual(uses(result), op.uses)
  assert.deepEqual(uses(terminal), op.uses)
  const [column] = uses(field)
  assert.equal(column.field.id, op.total.sum.fieldId)
  assert.deepEqual([column.field.name, column.permission, column.field.nullable], ["quantity", "aggregate", false])
  assert.equal(read(source).slice(column.reference.start, column.reference.end), "quantity")
  assert.equal(op.execution.reason, "no-trace-requested")

  const { check } = groupedCandidate(dir.path)
  check.approval.buildId = plan.buildId
  check.candidate.buildId = plan.buildId
  check.evidenceId = digest([plan, check.approval, check.candidate])
  assert.throws(() => new ApiGraph(plan, check), /无分组总计/)
  for (const change of [
    a => a.resultMinItems = 0,
    a => a.sum.field = "adjustment",
    a => a.sum.span = a.countSpan,
    a => a.countSpan = a.whereSpan,
    a => a.conditions.reverse(),
    a => a.orderBy = [],
  ]) {
    const copy = structuredClone(plan)
    change(copy.operations[0].action)
    assert.throws(() => new ApiGraph(copy), /总计/)
  }
})

test("合计候选按实际限量交付组键、正计数和有符号合计，只读取贡献行", async () => {
  await using dir = await mkdtempDisposable(join(target, "totals-"))
  const plan = compile(join(sample, "apps/totals"))
  const { revision, buildId, operations: [{ id: operationId, action }] } = plan
  const selection = { operationId, input: [], output: ["list.groupId", "list.itemCount", "list.totalQuantity"] }
  const scope = { providerApplicationId: plan.assembly.application.id, consumerProjectId: randomUUID(),
    target: "web", buildId, operations: [selection] }
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(dir.path, name + ".json"))
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(scope))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
  const check = lintCandidate(file, approved, actual, 0)
  const { candidateId, consumerProjectId, target: client } = check.candidate
  const [op] = new ApiGraph(plan, check).query({ revision, buildId, roots: [{ operationId }],
    candidate: { candidateId, consumerProjectId, target: client } }).results
  const { input, output, contract } = op.candidate
  assert.deepEqual(input, [])
  assert.deepEqual(contract.input, { kind: "none" })
  assert.deepEqual(contract.errors, queryErrors)
  assert.equal(contract.output.maxItems, action.limit)
  assert.notEqual(contract.output.maxItems, action.resultMaxItems)
  assert.deepEqual(contract.output.fields, [
    { name: "groupId", kind: "uuid", nullable: false },
    { name: "itemCount", kind: "int64", nullable: false, min: "1" },
    { name: "totalQuantity", kind: "int64", nullable: false, min: "-9223372036854775808" },
  ])
  assert.deepEqual(output.map(p => p.path), selection.output)
  assert.deepEqual(output.map(p => p.span), [action.keySpan, action.countSpan, action.aggregate.sum.span])
  const key = op.uses.find(use => use.path === output[0].source)
  const targetModel = plan.models.find(m => m.id === key.field.targetKey.modelId)
  assert.equal(key.field.targetKey.fieldId, targetModel.fields.find(f => f.kind === "primaryKey").id)
  assert.ok(op.uses.every(use => use.field.modelId === op.aggregate.rowModelId && !use.join))
  assert.deepEqual(op.uses.filter(use => use.role === "order").map(use => use.orderSource),
    [output[2].source, "action.aggregate.key"])
  assert.equal(op.execution.reason, "no-trace-requested")
  for (const edit of [
    c => c.output.maxItems = action.resultMaxItems,
    c => c.output.fields[1].min = "0",
    c => c.output.fields[2].min = "1",
    c => c.output.fields[0].model = targetModel.name,
    c => c.input.conditions = action.conditions,
    c => c.errors.push("INCOMPLETE_GROUP"),
  ]) {
    const altered = structuredClone(check)
    edit(altered.candidate.operations[0])
    altered.evidenceId = digest([plan, altered.approval, altered.candidate])
    assert.throws(() => new ApiGraph(plan, altered), /候选/)
  }
  // 即便公开名称不变，也不能把另一列的可空合计沿用为非空候选。
  action.aggregate.sum.field = "adjustment"
  check.evidenceId = digest([plan, check.approval, check.candidate])
  assert.throws(() => new ApiGraph(plan, check), /可空合计/)
})

test("同一列的最小值和最大值各有来源和聚合用途，不能沿用只含计数与合计的候选", async () => {
  await using dir = await mkdtempDisposable(join(target, "extrema-"))
  const inventory = copyInventory(dir.path, "apps/totals")
  const root = join(dir.path, "apps/totals")
  const source = join(inventory, "api/web/item/top-groups.ts")
  const field = "Item.fields.adjustment"
  writeFileSync(source, read(source).replace("Field.sum(Item.fields.quantity)", `Field.sum(Item.fields.quantity),
  minAdjustment: Field.min(${field}),
  maxAdjustment: Field.max(${field})`))
  const plan = compile(root)
  const { revision, buildId, operations: [{ id: operationId }] } = plan
  const graph = new ApiGraph(plan)
  const [op] = query(plan, { operationId }).results
  const uses = op.uses.filter(u => u.field.name === "adjustment")
  assert.deepEqual(uses.map(u => [u.operator, u.output, u.permission]), [
    ["min", "minAdjustment", "aggregate"], ["max", "maxAdjustment", "aggregate"],
  ])
  const { modelId, id: fieldId } = uses[0].field
  const [column] = query(plan, { modelId, fieldId }).results
  assert.deepEqual(column.aggregateSites.map(s => s.use), uses)
  assert.equal(column.inputSites, undefined)
  for (const [index, item] of op.aggregate.extrema.entries()) {
    assert.equal(item.fieldId, fieldId)
    assert.deepEqual([item.valueKind, item.nullable, item.min, item.max], ["integer", true, -8, 12])
    const snippet = span => read(join(root, span.file)).slice(span.start, span.end)
    assert.equal(snippet(item.span), `${item.name}: Field.${item.kind}(${field})`)
    assert.equal(snippet(item.reference), "adjustment")
    for (const span of [item.span, item.reference]) {
      const [site] = query(plan, { span }).results
      assert.deepEqual(site.sites.map(s => s.use), [uses[index]])
    }
  }
  // 语句记录只提供列序和条件下标。不能据此推断某组的极值或贡献行。
  const observe = columns => {
    const traceId = "aggregate"
    const trace = { buildId, operationId, traceId, outcome: "read", inputCount: 1, sqlCount: 1,
      statements: [{ kind: "aggregate", inputIndexes: [], matchedIndexes: [], columns, conditionIndexes: [0, 1] }] }
    return graph.query({ revision, buildId, roots: [{ operationId, traceId }] }, [trace]).results[0].execution
  }
  const columns = ["groupId", "quantity", "adjustment", "adjustment"]
  assert.deepEqual(observe(columns).statements[0].paths.slice(2), uses.map(u => u.path))
  assert.equal(observe(columns.slice(0, 3)).reason, "projection-mismatch")
  assert.equal(observe(columns.toReversed()).reason, "projection-mismatch")

  const approved = join(dir.path, "scope.json")
  const { file, actual, check } = groupedCandidate(dir.path)
  assert.throws(() => new ApiGraph(plan, check), /证据已变化/)
  check.approval.buildId = buildId
  check.candidate.buildId = buildId
  check.evidenceId = digest([plan, check.approval, check.candidate])
  assert.throws(() => new ApiGraph(plan, check), /极值/)
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(check.approval))
  assert.equal(lintCandidate(file, approved, actual, 2).kind, "configuration")

  for (const change of [
    a => a.extrema[0].name = a.aggregate.countName,
    a => a.extrema[1].field.span = a.extrema[0].field.span,
    a => a.extrema[0].field.field = "enabled",
    a => a.extrema.reverse(),
    a => a.extrema = Array(30).fill(a.extrema[0]),
  ]) {
    const copy = structuredClone(plan)
    change(copy.operations[0].action)
    assert.throws(() => new ApiGraph(copy), /极值|分组投影/)
  }
})

test("合计独立采样只接受同版单语句，排序与限量声明不补作实测", () => {
  const plan = compile(join(sample, "apps/totals"))
  const graph = new ApiGraph(plan)
  const { id: operationId, action } = plan.operations[0]
  const { revision, buildId } = plan
  // 仅构造核对规则的测试输入，不作为数据库观测。
  const root = { operationId, verificationId: "verification", sampleId: "sample" }
  const statement = { kind: "aggregate", columns: ["groupId", "quantity"], inputIndexes: [], matchedIndexes: [] }
  const evidence = {
    ...root, buildId, kind: "explain", analyzed: true, inputCount: 1, preparation: [],
    plans: [{ statement, root: { "Node Type": "Limit", Plans: [{ "Node Type": "Sort" }] } }],
  }
  const check = changes => graph.query({ revision, buildId, roots: [root] }, [], [], [{ ...evidence, ...changes }]).results[0]
  const result = check()
  assert.equal(result.kind, "explain")
  const [target] = result.plans
  assert.deepEqual(target.paths, ["action.aggregate.key", "action.aggregate.sum"])
  assert.deepEqual(target.aggregateSource.orderBy.map(u => u.span), action.orderBy.map(term => term.span))
  assert.deepEqual(target.aggregateSource.limitSpan, action.limitSpan)
  assert.equal(target.conditions.reason, "conditions-unrecorded")
  assert.equal(result.nodes[0].metrics["Actual Rows"], null)
  assert.equal(result.nodes[1].metrics["Sort Method"], null)
  assert.equal(result.preparationDriverCallCount, null)
  assert.ok(!("execution" in result))
  assert.equal(check({ buildId: "other" }).reason, "sample-mismatch")
  assert.equal(check({ preparation: [statement] }).reason, "sample-stage-mismatch")
  assert.equal(check({ preparationDriverCallCount: 1 }).reason, "sample-count-mismatch")
  statement.kind = "groupTotals"
  assert.equal(check().reason, "read-stage-mismatch")
})

test("从有界读取的交付和执行位置查回别名、必要条件、排序与上限", () => {
  const root = join(sample, "apps/reads")
  const plan = compile(root)
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const bounded = plan.operations.filter(op => op.action.kind === "boundedQuery")
  assert.deepEqual(bounded.map(op => op.action.bound.kind).sort(), ["keySet", "limit", "one", "one"])
  for (const { id, execute, action } of bounded) {
    const [op, result, call] = query(plan, { operationId: id }, { span: action.resultSpan }, { span: execute }).results
    const { bound, resultSpan, resultMaxItems } = op.bounded
    assert.equal(snippet(resultSpan), op.bounded.result)
    assert.equal(resultMaxItems, action.resultMaxItems)
    for (const position of [result, call]) {
      const uses = position.sites.filter(site => site.role === "use").map(site => site.use)
      assert.deepEqual(uses, op.uses)
      assert.equal(uses.find(use => use.output === "name").field.name, "itemName")
    }
    const order = op.uses.filter(use => use.role === "order")
    assert.deepEqual(order.map(use => [use.field.name, use.direction]),
      action.orderBy.map(item => [item.field.field, item.direction]))
    const filter = op.uses.find(use => use.role === "filter")
    if (bound.kind === "limit") {
      assert.equal(filter, undefined)
      assert.equal(snippet(bound.span), String(bound.limit))
      const [limit] = query(plan, { span: bound.span }).results
      assert.deepEqual(limit.sites.filter(site => site.use).map(site => site.use), order)
      for (const position of [order.at(-1).reference, execute]) {
        const changed = structuredClone(plan)
        changed.operations.find(op => op.id === id).action.bound.span = position
        assert.throws(() => new ApiGraph(changed), /位置/)
      }
    } else {
      assert.equal(filter.field.kind, "primaryKey")
      assert.equal(snippet(filter.input.span), "input." + action.bound.key.input)
      assert.deepEqual(filter.span, bound.span)
      if (bound.kind === "keySet") assert.deepEqual([bound.minItems, bound.maxItems], [0, 100])
      else assert.equal(op.bounded.resultNullable, !action.onMissing)
    }
    assert.equal(op.execution.reason, "no-trace-requested")
  }
})

test("必须命中的单行查询能从错误声明、响应字段和实际分支位置反查，不能借用旧查询", () => {
  const root = join(sample, "apps/reads")
  const plan = compile(root)
  const operationId = "a3ab3fba-66d0-439d-845b-67989aa852b3"
  const { action } = plan.operations.find(op => op.id === operationId)
  const expected = {
    declarationSpan: '"ITEM_NOT_FOUND"', responseSpan: "item: Field.object(ItemWebReadRow)",
    bindingSpan: "item", testSpan: "item === null", failSpan: 'api.fail("ITEM_NOT_FOUND")',
  }
  const steps = Object.keys(expected)
  const [op, ...positions] = query(plan, { operationId }, ...steps.map(step => ({ span: action.onMissing[step] }))).results
  assert.equal(op.bounded.resultNullable, false)
  assert.equal(op.bounded.onMissing.code, "ITEM_NOT_FOUND")
  for (const [index, step] of steps.entries()) {
    const { file, start, end } = op.bounded.onMissing[step]
    assert.equal(read(join(root, file)).slice(start, end), expected[step])
    const site = positions[index].sites.find(s => s.role === "onMissing")
    assert.deepEqual([site.operation.id, site.step, site.declaredError], [operationId, step, op.bounded.onMissing.code])
  }
  assert.equal(op.execution.reason, "no-trace-requested")
  for (const other of plan.operations.filter(o => o.id !== operationId && o.action.bound)) {
    other.action.onMissing = action.onMissing
    assert.throws(() => new ApiGraph(plan), /未命中分支/)
    delete other.action.onMissing
  }
  action.onMissing.responseSpan = action.resultSpan
  assert.throws(() => new ApiGraph(plan), /响应字段/)
})

test("同路径的可空与非空单行候选分别核准结果形状、来源和声明错误", async () => {
  await using dir = await mkdtempDisposable(join(target, "one-"))
  const plan = compile(join(sample, "apps/reads"))
  const { revision, buildId } = plan
  const file = join(dir.path, "plan.json")
  const actual = join(dir.path, "candidate.json")
  writeFileSync(file, JSON.stringify(plan))
  const singles = plan.operations.filter(o => o.action.bound?.kind === "one")
  const roots = singles.map(o => ({ operationId: o.id }))
  for (const name of ["reads", "require"]) {
    const approved = join(sample, "client", name + "-scope.json")
    writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
    const check = lintCandidate(file, approved, actual, 0)
    const { candidateId, consumerProjectId, target } = check.candidate
    const { results } = new ApiGraph(plan, check).query({ revision, buildId, roots,
      candidate: { candidateId, consumerProjectId, target } })
    const op = results.find(r => r.kind === "operation")
    assert.equal(results.find(r => r.kind === "gap").reason, "operation-not-in-candidate")
    const { onMissing } = op.bounded
    const { contract, input, output } = op.candidate
    assert.equal(!!onMissing, name === "require")
    assert.equal(op.candidate.status, "candidate-only")
    assert.equal(op.candidate.consumer, undefined)
    assert.equal(op.execution.reason, "no-trace-requested")
    assert.equal(contract.output.kind, onMissing ? "object" : "nullableObject")
    assert.deepEqual(contract.errors, onMissing ? [...queryErrors, onMissing.code] : queryErrors)
    assert.deepEqual(input[0].span, op.uses.find(u => u.role === "filter").input.span)
    for (const path of output) {
      const use = op.uses.find(u => u.path === path.source)
      assert.equal(path.path, op.bounded.result + "." + use.output)
      assert.deepEqual(path.span, use.span)
    }
    for (const change of [
      c => c.output.kind = onMissing ? "nullableObject" : "object",
      c => c.errors[c.errors.length - 1] = "OTHER_ERROR",
      c => c.errors.pop(),
      c => c.output.fields.pop(),
    ]) {
      const altered = structuredClone(check)
      change(altered.candidate.operations.find(c => c.operationId === op.origin.id))
      altered.evidenceId = digest([plan, altered.approval, altered.candidate])
      assert.throws(() => new ApiGraph(plan, altered), /可空性|错误合同|缺少/)
    }
  }
})

test("分页按原位置区分必填和可空筛选，语句只证明条件是否采用", async () => {
  await using copy = await mkdtempDisposable(join(target, "filters-"))
  const inventory = copyInventory(copy.path, "apps/reads")
  const root = join(copy.path, "apps/reads")
  const plan = compile(root)
  const { revision, buildId } = plan
  const { id: operationId, action } = plan.operations.find(op => op.name === "itemWebFilteredPage")
  const graph = new ApiGraph(plan)
  const lookup = (...roots) => graph.query({ revision, buildId, roots }).results
  const [page] = lookup({ operationId })
  const filters = page.uses.filter(u => u.role === "filter")
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  assert.deepEqual(filters.map(u => [u.conditionIndex, snippet(u.span), u.input.name, u.input.optional, u.input.whenNull]), [
    [0, "where", "groupId", false, "reject"],
    [1, "where", "enabled", false, "reject"],
    [2, "wherePresent", "memo", true, "isNull"],
  ])
  for (const use of filters) {
    const { id: fieldId, modelId, name } = use.field
    assert.equal(use.permission, "filter")
    assert.equal(use.inputAlias, undefined)
    assert.equal(use.operator, "equal")
    assert.equal(snippet(use.input.span), "input." + name)
    assert.equal(snippet(use.reference), "row." + name)
    const [column, ...positions] = lookup({ modelId, fieldId },
      ...[use.span, use.reference, use.input.span].map(span => ({ span })))
    assert.ok(column.inputSites.some(s => s.operation.id === operationId && s.use.path === use.path))
    for (const { sites } of positions) assert.ok(sites.some(s => s.use?.path === use.path && s.use.field.id === fieldId))
  }
  // 本地合成脱敏记录。显式 null 和普通值都采用第三项，不能用绑定数反推输入值。
  function conditions(conditionIndexes, parameterCount) {
    const statements = [{ kind: "page", columns: action.projection.map(p => p.field.field),
      inputIndexes: [], matchedIndexes: [], conditionIndexes, parameterCount }]
    const trace = { buildId, operationId, traceId: "page", outcome: "read", inputCount: 1, sqlCount: 1, statements }
    const roots = [{ operationId, traceId: trace.traceId }]
    return graph.query({ revision, buildId, roots }, [trace]).results[0].execution.statements[0].conditions
  }
  assert.deepEqual(conditions([0, 1, 2], 5), conditions([0, 1, 2], 6))
  assert.deepEqual(conditions([0, 1, 2]).applied.map(c => c.span), filters.map(u => u.span))
  assert.deepEqual(conditions([0, 1]).skipped.map(c => c.index), [2])
  assert.deepEqual(conditions([2]).missing.map(c => c.index), [0, 1])
  assert.equal(conditions(undefined).reason, "conditions-unrecorded")
  for (const position of [page.origin.span, filters[2].span]) {
    const changed = structuredClone(plan)
    changed.operations.find(op => op.id === operationId).action.orderBy[0].span = position
    assert.throws(() => new ApiGraph(changed), /位置/)
  }
  for (const change of [
    filters => delete filters[1].required,
    filters => filters.reverse(),
    filters => { filters[2].operator = "includes" },
  ]) {
    const changed = structuredClone(plan)
    change(changed.operations.find(op => op.id === operationId).action.filters)
    assert.throws(() => new ApiGraph(changed), /位置|严格等值/)
  }

  const request = join(inventory, "api/web/item/request/filtered-page.ts")
  writeFileSync(request, read(request).replace("memo.optional()", "memo"))
  const failure = lintApi(join(root, "tsconfig.json"))
  assert.equal(failure.status, 1)
  assert.equal(snippet(failure.output.diagnostics[0].span), "wherePresent")
})

test("wherePresent 按使用顺序编号，原输入、别名声明和传参处都指向同一筛选", async () => {
  await using copy = await mkdtempDisposable(join(target, "alias-"))
  const inventory = copyInventory(copy.path, "src")
  const file = join(inventory, "api/web/item/list.ts")
  // 两项按相反顺序声明，局部变量与回调参数同名。
  const source = read(file).replace("return db.select", `const name = input.groupName
    const enabled = input.enabled
    return db.select`).replace("wherePresent(input.enabled,", "wherePresent(enabled,")
    .replace("wherePresent(input.groupName,", "wherePresent(name,")
  writeFileSync(file, source)
  const plan = compile(copy.path)
  const { id: operationId, action, span } = plan.operations.find(op => op.name === "itemWebList")
  const [page] = query(plan, { operationId }).results
  const filters = page.uses.filter(use => use.role === "filter")
  const snippet = ({ file, start, end }) => read(join(copy.path, file)).slice(start, end)
  for (const [index, input, local] of [[0, "enabled", "enabled"], [1, "groupName", "name"]]) {
    const use = filters[index]
    const positions = [use.inputAlias.sourceSpan, use.inputAlias.span, use.input.span]
    assert.deepEqual(positions.map(snippet), ["input." + input, local, local])
    assert.deepEqual([use.input.name, use.input.optional, use.conditionIndex], [input, true, index])
    for (const { sites } of query(plan, ...positions.map(span => ({ span }))).results) {
      assert.deepEqual(sites.map(s => [s.operation.id, s.use]), [[operationId, use]])
    }
  }
  const [first, second] = action.filters
  first.required = true
  assert.throws(() => new ApiGraph(plan), /wherePresent/)
  delete first.required
  const original = first.inputAlias
  for (const invalid of [
    { span }, { sourceSpan: first.span }, { sourceSpan: original.span },
    { sourceSpan: { ...original.sourceSpan, file: second.inputConstraint.sourceSpan.file } }, second.inputAlias,
  ]) {
    first.inputAlias = { ...original, ...invalid }
    assert.throws(() => new ApiGraph(plan), /别名/)
  }
})

test("同一目标列经两个外键展示，只有可空路径需要读取原键判空", async () => {
  await using copy = await mkdtempDisposable(join(target, "via-"))
  const inventory = copyInventory(copy.path, "apps/reads")
  const model = join(inventory, "model/item.ts")
  const item = join(inventory, "api/web/item")
  const row = join(item, "response/list-row.ts")
  const page = join(item, "filtered-page.ts")
  const request = join(item, "request/filtered-page.ts")
  writeFileSync(model, read(model).replace("groupId: Field.reference(() => Group)", `groupId: Field.reference(() => Group, { nullable: true }),
  /** @nowuiId ${randomUUID()} */
  backupId: Field.reference(() => Group)`))
  writeFileSync(row, read(row).replace("export class", `export const backupName = Field.via(Item.fields.backupId, Group.fields.groupName)

export class`).replace("  groupName,", "  groupName,\n  backupName,"))
  writeFileSync(page, read(page).replaceAll("ItemWebReadRow", "ItemWebListRow")
    .replace("response/read.js", "response/list-row.js").replace(/^ +\.where\(row => row\.groupId .*\n/m, ""))
  writeFileSync(request, read(request).replace(/^ +groupId: .*\n/m, ""))
  const plan = compile(join(copy.path, "apps/reads"))
  const { id: operationId, action } = plan.operations.find(op => op.name === "itemWebFilteredPage")
  const [op] = query(plan, { operationId }).results
  const [primary, backup] = op.uses.filter(u => u.join)
  assert.equal(primary.field.id, backup.field.id)
  assert.equal(primary.field.nullable, false)
  assert.equal(primary.join.to.id, backup.join.to.id)
  assert.deepEqual(primary.join.projection.nullCheck, { fieldId: primary.join.from.id, permission: "read" })
  assert.equal(backup.join.projection.nullCheck, undefined)
  for (const [use, key, output, nullable] of [
    [primary, "groupId", "groupName", true], [backup, "backupId", "backupName", false],
  ]) {
    const { from, to, projection } = use.join
    assert.deepEqual([from.name, use.output, use.permission], [key, output, "read"])
    assert.deepEqual([projection.required, projection.nullable, projection.keyPermission], [true, nullable, "join"])
    assert.deepEqual(projection.rowModelIds, { from: op.origin.model.id, to: use.field.modelId })
    assert.deepEqual(from.targetKey, { modelId: to.modelId, fieldId: to.id })
    const [column, position] = query(plan, { modelId: from.modelId, fieldId: from.id }, { span: use.span }).results
    assert.deepEqual(column.projectionSites.map(s => s.use), [use])
    assert.deepEqual(position.sites.map(s => s.use), [use])
    assert.ok(!op.uses.some(u => u.output && u.field.id === from.id))
  }
  assert.equal(op.execution.reason, "no-trace-requested")
  const projected = primary.field
  const [column] = query(plan, { modelId: projected.modelId, fieldId: projected.id }).results
  assert.deepEqual(column.projectionSites.map(s => s.use), [primary, backup])
  const link = action.projection.find(p => p.name === primary.output)
  link.name = backup.output
  assert.throws(() => new ApiGraph(plan), /名称不能重复/)
  link.name = primary.output
  link.optional = true
  assert.throws(() => new ApiGraph(plan), /必须返回键/)
  delete link.optional
  Object.assign(link.field, { model: action.model, field: primary.join.from.name, via: null })
  assert.throws(() => new ApiGraph(plan), /可空外键/)
})

test("分页候选逐项对应原条件，筛选外键只使用本行，必填与可空分别核对", async () => {
  await using dir = await mkdtempDisposable(join(target, "filtered-"))
  const plan = compile(join(sample, "apps/reads"))
  const { revision, buildId } = plan
  const approved = join(sample, "client/filtered-scope.json")
  const file = join(dir.path, "plan.json")
  const actual = join(dir.path, "candidate.json")
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
  const check = lintCandidate(file, approved, actual, 0)
  const { candidateId, consumerProjectId, target: client } = check.candidate
  const operationId = plan.operations.find(op => op.name === "itemWebFilteredPage").id
  const roots = [{ operationId }, { operationId: plan.operations[0].id }]
  const [page, other] = new ApiGraph(plan, check).query({ revision, buildId, roots,
    candidate: { candidateId, consumerProjectId, target: client } }).results
  assert.equal(other.reason, "operation-not-in-candidate")
  assert.equal(page.candidate.status, "candidate-only")
  assert.equal(page.execution.reason, "no-trace-requested")
  assert.deepEqual(page.candidate.contract.input.fields, [
    { name: "groupId", kind: "uuid", nullable: false, optional: false },
    { name: "enabled", kind: "boolean", nullable: false, optional: false },
    { name: "memo", kind: "text", nullable: true, optional: true, maxLength: 200 },
  ])
  const filters = page.uses.filter(u => u.role === "filter")
  for (const use of filters) {
    const path = page.candidate.input.find(p => p.path === use.input.name)
    assert.equal(path.source, use.path)
    assert.deepEqual(path.span, use.input.span)
  }
  const [targetKey] = query(plan, filters[0].field.targetKey).results
  assert.equal(targetKey.origin.name, "Group")
  assert.equal(targetKey.fields[0].kind, "primaryKey")
  assert.ok(page.uses.every(use => !use.join && use.field.modelId === page.origin.model.id))
  // 主键同样是 UUID，不能用它冒充本次筛选的外键。
  const otherKey = structuredClone(plan)
  otherKey.operations.find(op => op.id === operationId).action.filters[0].field.field = "itemId"
  const changed = { ...check, evidenceId: digest([otherKey, check.approval, check.candidate]) }
  assert.throws(() => new ApiGraph(otherKey, changed), /非空外键/)
  for (const change of [
    fields => fields.reverse(),
    fields => fields[0].targetKey = filters[0].field.targetKey,
    fields => fields[1].optional = true,
    fields => fields[2].nullable = false,
    fields => fields[2].maxLength = 201,
  ]) {
    const altered = structuredClone(check)
    change(altered.candidate.operations[0].input.fields)
    altered.evidenceId = digest([plan, altered.approval, altered.candidate])
    assert.throws(() => new ApiGraph(plan, altered), /顺序|合同|可省略性|可空性|长度/)
  }
})

test("跨包 Service 从每次调用、实参和形参回到根操作与提供方模型", () => {
  const root = join(sample, "apps/services")
  const plan = compile(root)
  const operation = plan.operations.find(op => op.action.kind === "boundedQuery")
  const [service] = operation.serviceCalls
  const { serviceId, moduleId, declaration, call, argument, parameter } = service
  const positions = [declaration, call, argument, parameter, operation.execute]
  const [op, callers, asOperation, ...byPosition] = query(plan, { operationId: operation.id },
    { serviceId }, { operationId: serviceId }, ...positions.map(span => ({ span }))).results
  assert.notEqual(moduleId, operation.moduleId)
  assert.equal(op.membership.group.module.id, operation.moduleId)
  assert.equal(op.origin.model.moduleId, moduleId)
  assert.ok(op.uses.every(use => use.field.moduleId === moduleId))
  assert.deepEqual(op.serviceCalls, operation.serviceCalls)
  assert.equal(asOperation.reason, "operation-not-found")
  assert.throws(() => query(plan, { serviceId, traceId: "attempt" }), /根操作身份/)
  assert.equal(callers.sites.length, 1)
  const [site] = callers.sites
  assert.equal(site.callerModuleId, operation.moduleId)
  assert.equal(site.operation.id, operation.id)
  assert.equal(site.index, 0)
  assert.deepEqual(site.service, service)
  for (const [i, span] of positions.entries()) {
    const { sites } = byPosition[i]
    assert.deepEqual(sites.find(site => site.role === "serviceCall"), site)
    if (span === argument || span === parameter) {
      assert.deepEqual(sites.find(site => site.use?.role === "filter").use.span, operation.action.bound.key.span)
    }
    const { file, start, end } = span
    assert.ok(read(join(root, file)).slice(start, end).trim())
  }
  assert.equal(op.execution.reason, "no-trace-requested")
  const missing = structuredClone(plan)
  missing.operations.find(op => op.id === operation.id).serviceCalls[0].serviceId = null
  assert.throws(() => new ApiGraph(missing), /跨包调用/)
})

test("跨包更新按根命令查原项、匹配条件与可选赋值，普通命令必须明确标为 null", () => {
  const root = join(sample, "apps/services")
  const plan = compile(root)
  const command = plan.operations.find(op => op.action.kind === "command")
  const [service] = command.serviceCalls
  const positions = [service.call, service.argument, service.parameter, command.action.span, command.execute]
  const [op, callers, asOperation, ...byPosition] = query(plan, { operationId: command.id },
    { serviceId: service.serviceId }, { operationId: service.serviceId }, ...positions.map(span => ({ span }))).results
  assert.equal(op.batch.recovery, null)
  assert.equal(op.batch.minItems, 1)
  assert.ok(!("result" in op))
  assert.equal(op.membership.group.module.id, command.moduleId)
  assert.notEqual(service.moduleId, command.moduleId)
  assert.equal(callers.sites[0].operation.id, command.id)
  assert.equal(asOperation.reason, "operation-not-found")
  const [written, parent, unknown] = query(plan, { modelId: op.origin.model.id },
    { modelId: plan.models.find(model => model.name === "Group").id }, { modelId: service.serviceId }).results
  assert.deepEqual(written.writeSites.map(site => site.operation.id), [command.id])
  assert.deepEqual(written.writeSites[0].serviceCalls, command.serviceCalls)
  assert.equal(written.writeSites[0].model.moduleId, service.moduleId)
  assert.deepEqual(parent.writeSites, [])
  assert.deepEqual(parent.writeCoverage, { scope: "selected-operations", siteCount: 0, otherWriters: "unverified" })
  assert.equal(unknown.reason, "model-not-found")
  assert.ok(op.uses.every(use => use.field.moduleId === service.moduleId))
  assert.deepEqual(op.uses.map(use => [use.field.name, use.permission, use.input.optional]), [
    ["itemId", "filter", false], ["version", "filter", false],
    ["quantity", "write", true], ["memo", "write", true],
  ])
  for (const { sites } of byPosition) {
    assert.deepEqual(sites.filter(site => site.use).map(site => site.use), op.uses)
  }
  for (const { file, start, end } of op.uses.map(use => use.input.span)) {
    assert.ok(read(join(root, file)).slice(start, end).trim())
  }
  assert.equal(op.execution.reason, "no-trace-requested")
  delete command.action.recovery
  assert.throws(() => new ApiGraph(plan), /recovery/)
})

test("集合更新按原列反查前置状态，状态只用于筛选，三项比较可换序", async () => {
  await using copy = await mkdtempDisposable(join(target, "update-state-"))
  const inventory = copyInventory(copy.path, "src")
  const file = join(inventory, "api/web/item/update.ts")
  const original = read(file).replace('  recovery: "receipt",\n', "")
  const version = "row.version === item.version"
  for (const value of [false, true]) {
    const guard = "row.enabled === " + value
    const source = original.replace(version, value ? guard + " && " + version : version + " && " + guard)
    writeFileSync(file, source)
    const plan = compile(copy.path)
    const { id: operationId, action, execute } = plan.operations.find(op => op.action.precondition)
    const { span, field } = action.precondition
    const [op, ...positions] = query(plan, { operationId }, ...[span, field.span, execute].map(span => ({ span }))).results
    const state = op.uses.find(use => use.path === "action.precondition")
    assert.deepEqual([state.role, state.permission, state.operator, state.value, state.conditionIndex],
      ["filter", "filter", "equal", value, 0])
    assert.equal(state.input, undefined)
    assert.equal(source.slice(state.span.start, state.span.end), guard)
    assert.equal(source.slice(state.reference.start, state.reference.end), "row.enabled")
    assert.ok(positions.every(p => p.sites.some(s => s.operation?.id === operationId && s.use?.path === state.path)))
    const [column] = query(plan, { modelId: state.field.modelId, fieldId: state.field.id }).results
    assert.deepEqual(column.preconditionSites.map(s => s.use), [state])
    assert.ok(!column.inputSites?.some(s => s.operation.id === operationId))
    assert.equal(op.execution.reason, "no-trace-requested")
    if (value) continue
    for (const edit of [
      a => a.precondition.span = a.key.span,
      a => a.precondition.field.span = a.version.inputSpan,
      a => a.precondition.field.field = "reviewed",
      a => a.precondition.value = 0,
      a => a.recovery = "receipt",
      a => a.result = {},
    ]) {
      const bad = structuredClone(plan)
      edit(bad.operations.find(op => op.id === operationId).action)
      assert.throws(() => new ApiGraph(bad), /前置条件|布尔/)
    }
  }
})

test("普通命令候选按根操作单独批准，区分守卫、可选写入、隐含读取和结果", async () => {
  await using dir = await mkdtempDisposable(join(target, "commands-"))
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(dir.path, name + ".json"))
  function project(root, providerApplicationId, operationId, input, output) {
    const plan = compile(root)
    const { buildId, revision } = plan
    const selection = { operationId, input, output, kind: "command" }
    const scope = { providerApplicationId, consumerProjectId: randomUUID(), target: "web", buildId, operations: [selection] }
    writeFileSync(file, JSON.stringify(plan))
    writeFileSync(approved, JSON.stringify(scope))
    writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
    const check = lintCandidate(file, approved, actual, 0)
    const { candidateId, consumerProjectId, target } = check.candidate
    const roots = [{ operationId }, { operationId: plan.operations.find(op => op.action.kind === "boundedQuery").id }]
    const graph = new ApiGraph(plan, check)
    const report = graph.query({ revision, buildId, roots, candidate: { candidateId, consumerProjectId, target } })
    const [op, excluded] = report.results
    assert.equal(excluded.reason, "operation-not-in-candidate")
    assert.equal(report.authorization, "requirements-only")
    assert.equal(op.execution.reason, "no-trace-requested")
    assert.equal(op.protection.reason, "static-only")
    const { contract } = op.candidate
    assert.equal(contract.kind, "command")
    assert.equal(contract.recovery, null)
    assert.deepEqual(contract.errors.slice(-2), ["CONFLICT", "COMMIT_UNKNOWN"])
    assert.deepEqual([contract.input.kind, contract.input.minItems, contract.input.maxItems],
      ["batchUpdate", 1, op.batch.maxItems])
    assert.deepEqual(op.candidate.input.map(p => p.path), input)
    assert.deepEqual(op.candidate.output.map(p => p.path), output)
    const uses = op.candidate.input.map(p => op.uses.find(u => u.path === p.source))
    assert.deepEqual(uses.slice(0, 2).map(u => [u.role, u.operator, u.permission, u.input.optional]),
      [["key", "equal", "filter", false], ["version", "equal", "filter", false]])
    assert.ok(uses.slice(2).every(u => u.permission === "write" && u.input.optional))
    assert.deepEqual(contract.input.fields.map(f => f.optional), uses.map(u => u.input.optional))
    assert.ok(!read(actual).includes(op.origin.model.id))
    assert.ok(!read(actual).includes(JSON.stringify(op.origin.model.name)))
    for (const call of op.serviceCalls ?? []) assert.ok(!read(actual).includes(call.name))
    const reject = change => {
      const altered = structuredClone(check)
      change(altered.candidate.operations[0], altered.approval.operations[0])
      altered.evidenceId = digest([plan, altered.approval, altered.candidate])
      assert.throws(() => new ApiGraph(plan, altered), /命令|候选|批准/)
    }
    reject((_, approval) => delete approval.kind)
    reject(c => delete c.recovery)
    reject(c => c.recovery = "receipt")
    reject(c => c.input.fields[1].optional = true)
    reject(c => c.input.fields[2].optional = false)
    reject(c => c.errors.pop())
    const incorrect = structuredClone(check.candidate)
    incorrect.operations[0].errors.pop()
    writeFileSync(actual, JSON.stringify(incorrect))
    assert.equal(lintCandidate(file, approved, actual, 1).kind, "mismatch")
    delete selection.kind
    writeFileSync(approved, JSON.stringify(scope))
    assert.equal(lintCandidate(file, approved, actual, 2).kind, "configuration")
    return { op, contract, reject, uses }
  }
  const service = project(join(sample, "apps/services"), "747c5cab-b576-4ad0-9c21-b6d1634b3303",
    "5e08e8ff-17fd-4cb1-a1aa-ea6147661c7d",
    ["items.itemId", "items.version", "items.quantity", "items.memo"], [])
  const [call] = service.op.serviceCalls
  assert.notEqual(call.moduleId, service.op.origin.moduleId)
  assert.ok(service.uses.every(use => use.field.moduleId === call.moduleId))
  assert.deepEqual(service.contract.output, { kind: "void" })
  assert.deepEqual(service.contract.input.fields.slice(2), [
    { name: "quantity", kind: "integer", nullable: false, min: 0, optional: true },
    { name: "memo", kind: "text", nullable: true, maxLength: 200, optional: true },
  ])
  service.reject(c => c.output.fields = [])
  service.reject(c => c.input.fields[3].nullable = false)
  service.reject(c => c.input.fields[2].min = -1)

  // 在副本里缩小请求上限并改用输入别名，防止误用响应容量或读取候选的币种路径。
  const inventory = copyInventory(dir.path, "apps/decimals")
  const request = join(inventory, "api/web/decimal-sample/request/update.ts")
  const update = join(inventory, "api/web/decimal-sample/update.ts")
  writeFileSync(request, read(request).replace("maxItems: 100", "maxItems: 7").replace("currencyCode:", "inputUnit:"))
  writeFileSync(update, read(update).replace("item.currencyCode", "item.inputUnit"))
  const { op, contract, reject, uses } = project(join(dir.path, "apps/decimals"), "f51c18b2-afe6-4527-81f6-f5fc2cd4ee25",
    "a1f398cb-f679-4012-a6af-76bbdffd6371", ["items.sampleId", "items.version", "items.amount",
      "items.secondAmount", "items.inputUnit"], ["list.sampleId", "list.version"])
  for (const i of [2, 3]) {
    assert.equal(contract.input.fields[i].currency, "inputUnit")
    assert.equal(uses[i].currencyRead.permission, "read")
    assert.equal(uses[i].currencyRead.field.id, uses[4].field.id)
  }
  assert.equal(op.result.order, "keyAsc")
  assert.deepEqual([contract.input.maxItems, contract.output.maxItems, op.result.maxItems], [7, 7, 100])
  assert.deepEqual(op.uses.filter(u => u.resultName).map(u => u.permission), ["read", "read", "filter", "order"])
  assert.deepEqual(op.candidate.output.map(p => op.uses.find(u => u.path === p.source).field.id),
    uses.slice(0, 2).map(u => u.field.id))
  reject(c => c.input.fields[2].currency = "unit")
  reject(c => c.output.maxItems = 100)
  reject(c => c.output.fields[1].kind = "int64")
})

test("删除只批准两项守卫，互斥更新按声明键分别批准同路径的必填字段", async () => {
  await using dir = await mkdtempDisposable(join(target, "branch-scope-"))
  const plan = compile(join(sample, "apps/writes"))
  const { buildId, revision } = plan
  const remove = { operationId: "831288ac-c2f1-497b-9aa8-04c355282e5c", kind: "command",
    input: ["items.itemId", "items.version"], output: [] }
  // 批准次序与 if、else 的顺序相反，不能按下标把同名路径指派给另一支。
  const adjust = { operationId: "ccb1a7eb-1b1d-4512-a1b7-90f196a4a5d3", kind: "command",
    input: ["source.sourceType"], output: [], branches: [
      { name: "memo", input: ["source.items.itemId", "source.items.version", "source.items.memo"] },
      { name: "quantity", input: ["source.items.itemId", "source.items.version", "source.items.quantity"] },
    ] }
  const scope = { providerApplicationId: plan.assembly.application.id, consumerProjectId: randomUUID(),
    target: "web", buildId, operations: [remove, adjust] }
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(dir.path, name + ".json"))
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(scope))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
  const check = lintCandidate(file, approved, actual, 0)
  const { candidateId, consumerProjectId, target: client } = check.candidate
  const roots = scope.operations.map(({ operationId }) => ({ operationId }))
  roots.push({ operationId: plan.operations.find(op => op.action.kind === "create").id })
  const [deletion, update, create] = new ApiGraph(plan, check).query({ revision, buildId, roots,
    candidate: { candidateId, consumerProjectId, target: client } }).results
  assert.equal(create.reason, "operation-not-in-candidate")
  for (const op of [deletion, update]) {
    const { contract } = op.candidate
    assert.equal(contract.kind, "command")
    assert.equal(contract.recovery, null)
    assert.deepEqual(contract.output, { kind: "void" })
    assert.deepEqual(contract.errors, [...queryErrors, "CONFLICT", "COMMIT_UNKNOWN"])
    assert.ok(op.uses.every(use => use.input.optional === false))
    assert.equal(op.execution.reason, "no-trace-requested")
  }
  assert.equal(deletion.candidate.contract.input.kind, "batchDelete")
  assert.deepEqual(deletion.candidate.input.map(p => p.path), remove.input)
  assert.deepEqual(deletion.uses.map(u => [u.role, u.operator, u.permission]),
    [["key", "equal", "filter"], ["version", "equal", "filter"]])
  assert.ok(!("recovery" in deletion.batch))
  assert.deepEqual(update.candidate.input, [{ path: "source.sourceType", source: "action.tag", span: update.variant.tagSpan }])
  for (const { name, input } of update.candidate.branches) {
    const branch = update.variant.branches.find(b => b.name === name)
    const assigned = update.uses.filter(u => u.branchIndex === branch.index)
    assert.deepEqual(input.map(p => p.path), adjust.branches.find(b => b.name === name).input)
    assert.deepEqual(input.map(p => p.source), assigned.map(u => u.path))
    assert.deepEqual(input.map(p => p.span), assigned.map(u => u.input.span))
    const row = update.candidate.contract.input.branches.find(b => b.name === name).input
    assert.ok(row.fields.every(field => field.optional === false))
    assert.equal(row.fields[2].nullable, name === "memo")
  }
  for (const change of [
    d => delete d.recovery,
    d => d.input.fields[1].optional = true,
    (_, u) => u.recovery = true,
    (_, u) => u.input.branches[0].name = "unknown",
    (_, u) => u.input.branches[1].input.fields[2].optional = true,
    (_, u) => u.input.branches[0].input = u.input.branches[1].input,
    (_, u) => u.output = { kind: "list" },
    (_, u, a) => a.input.push("source.items.itemId"),
    (_, u, a) => a.branches.pop(),
    (_, u, a) => a.branches[1].input[2] = "source.items.memo",
  ]) {
    const altered = structuredClone(check)
    change(...altered.candidate.operations, altered.approval.operations[1])
    altered.evidenceId = digest([plan, altered.approval, altered.candidate])
    assert.throws(() => new ApiGraph(plan, altered), /命令|候选|批准/)
  }
  adjust.branches[1].name = "memo"
  writeFileSync(approved, JSON.stringify(scope))
  assert.equal(lintCandidate(file, approved, actual, 2).kind, "configuration")
})

test("同一候选逐个核对查询与命令的错误清单和回执声明", async () => {
  await using dir = await mkdtempDisposable(join(target, "joint-"))
  const plan = compile(join(sample, "apps/services"))
  const { buildId, revision } = plan
  const operations = [
    { operationId: "7fffbf0a-70f4-4a14-bc2c-80fc1e008f1a", input: ["ids"],
      output: ["list.itemId", "list.name", "list.quantity", "list.version"] },
    { operationId: "5e08e8ff-17fd-4cb1-a1aa-ea6147661c7d", kind: "command",
      input: ["items.itemId", "items.version", "items.quantity", "items.memo"], output: [] },
  ]
  const scope = { providerApplicationId: "747c5cab-b576-4ad0-9c21-b6d1634b3303",
    consumerProjectId: randomUUID(), target: "web", buildId, operations }
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(dir.path, name + ".json"))
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(scope))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
  const check = lintCandidate(file, approved, actual, 0)
  const { candidateId, consumerProjectId, target: client } = check.candidate
  const roots = operations.map(({ operationId }) => ({ operationId })).reverse()
  const [write, read] = new ApiGraph(plan, check).query({ revision, buildId, roots,
    candidate: { candidateId, consumerProjectId, target: client } }).results.map(op => op.candidate.contract)
  assert.equal(read.kind, "query")
  assert.ok(!("recovery" in read))
  assert.deepEqual(read.errors, queryErrors)
  assert.equal(write.kind, "command")
  assert.equal(write.recovery, null)
  assert.deepEqual(write.errors, [...queryErrors, "CONFLICT", "COMMIT_UNKNOWN"])

  for (const kind of ["query", "command"]) {
    for (const change of [
      op => delete op.errors,
      op => op.errors.pop(),
      op => op.errors.reverse(),
      op => op.errors.push("CONFLICT"),
      (op, other) => op.errors = other.errors,
    ]) {
      const altered = structuredClone(check)
      const all = altered.candidate.operations
      const op = all.find(item => item.kind === kind)
      change(op, all.find(item => item.kind !== kind))
      altered.evidenceId = digest([plan, altered.approval, altered.candidate])
      assert.throws(() => new ApiGraph(plan, altered), new RegExp(op.name + ".*错误合同"))
    }
  }
})

test("独立写入应用从按原项展开和返回位置查到生成键，删除保留键与旧版本", () => {
  const root = join(sample, "apps/writes")
  const plan = compile(root)
  const create = plan.operations.find(op => op.action.kind === "create")
  const remove = plan.operations.find(op => op.action.kind === "delete")
  const { span, returnSpan, projection } = create.action.result
  const [insert, foreign, deletion, ...positions] = query(plan, { operationId: create.id },
    { span: create.action.sites.parentKey }, { operationId: remove.id }, { span }, { span: returnSpan },
    { span: projection[0].span }, { span: projection[0].field.span }).results
  assert.equal(insert.creation.maxTotalItems, 100)
  const key = insert.uses.find(use => use.path === "action.parent.key").field
  assert.equal(foreign.sites.find(site => site.use?.join).use.keySource.id, key.id)
  assert.deepEqual(insert.result, { name: "groups", order: "parentInput", maxItems: 100, span, returnSpan })
  assert.ok(!("result" in insert.creation.sites))
  const [output] = insert.uses.filter(use => use.role === "read")
  assert.deepEqual([output.output, output.field.id, output.permission], ["groupId", key.id, "read"])
  for (const { sites } of positions) {
    assert.deepEqual(sites.find(site => site.use?.role === "read").use, output)
  }
  assert.ok(insert.uses.filter(use => use.role === "write").every(use => use.permission === "write"))
  const defaults = insert.uses.filter(use => use.input?.optional).map(({ field }) => [field.name, field.createDefault])
  assert.deepEqual(Object.fromEntries(defaults), { enabled: true, memo: null, adjustment: 0, reviewed: false })
  checkOptionalWrites(plan, insert, root, "entry.child.")
  const name = insert.uses.find(use => use.field.name === "itemName")
  assert.equal(name.input.name, "name")
  assert.equal(name.input.optional, false)
  assert.equal(name.field.maxLength, 80)
  checkConstraint(plan, root, name, { maxLength: 40 })
  assert.deepEqual(deletion.uses.map(use => use.role), ["key", "version"])
  assert.equal(deletion.systemWrites, undefined)
  const { parent, child } = insert.creation
  const [groups, items, atChild] = query(plan, { modelId: parent.model.id },
    { modelId: child.model.id }, { span: child.execute }).results
  assert.deepEqual(groups.writeSites.map(site => site.stage), ["insertParent"])
  assert.deepEqual(items.writeSites.map(site => site.branch?.name ?? site.stage),
    ["insertChild", "delete", "quantity", "memo"])
  assert.equal(items.writeCoverage.siteCount, 4)
  assert.equal(items.writeSites[0].operation.id, create.id)
  assert.deepEqual(items.writeSites[0].model, child.model)
  assert.deepEqual(atChild.sites.find(site => site.role === "writeTarget"), items.writeSites[0])
  for (const [stage, part] of [["insertParent", insert.creation.parent], ["insertChild", insert.creation.child]]) {
    const writes = insert.systemWrites.filter(w => w.stage === stage)
    assert.deepEqual(writes.map(w => w.field.kind), ["version", "createdAt", "updatedAt"])
    const sites = query(plan, ...writes.map(({ field }) => ({ modelId: part.model.id, fieldId: field.id }))).results
    for (const [i, write] of writes.entries()) {
      assert.deepEqual(write.execute, part.execute)
      assert.equal(write.field.id, part.model.id + "/" + write.field.kind)
      const maintenance = sites[i].systemSites.filter(site => site.role === "systemWrite" && site.operation.id === create.id)
      assert.deepEqual(maintenance.map(site => site.write), [write])
    }
  }
  assert.ok(insert.uses.every(use => !use.field.system))
  for (const use of [...insert.uses, ...deletion.uses]) {
    const { file, start, end } = use.span
    assert.ok(read(join(root, file)).slice(start, end).trim())
  }
  assert.equal(insert.execution.reason, "no-trace-requested")
  projection[0].name = "another"
  assert.throws(() => new ApiGraph(plan), /公开名称/)
})

test("互斥更新从判别条件和声明键查到本支的整组赋值，必填与可空分开", () => {
  const root = join(sample, "apps/writes")
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const plan = compile(root)
  const command = plan.operations.find(op => op.action.kind === "variantCommand")
  const { source, tag, span, tagSpan } = command.action
  const [op, selector, declaration, tagSite] = query(plan, { operationId: command.id },
    { span: command.execute }, { span }, { span: tagSpan }).results
  assert.equal(snippet(command.execute), 'input.source.sourceType === "quantity"')
  assert.equal(snippet(tagSpan), '"sourceType"')
  assert.equal(source, "source")
  assert.equal(tag, "sourceType")
  for (const result of [selector, declaration, tagSite]) {
    assert.deepEqual(result.sites.filter(s => s.role === "branch").map(s => s.branch.name), ["quantity", "memo"])
  }
  for (const branch of op.variant.branches) {
    const { index, name, batch } = branch
    assert.equal(snippet(branch.span), name)
    assert.equal(snippet(batch.span), "input.source.items")
    assert.match(snippet(branch.execute), /execute/)
    assert.deepEqual([batch.minItems, batch.maxItems, batch.recovery], [1, 100, null])
    const uses = op.uses.filter(u => u.branchIndex === index)
    assert.deepEqual(uses.map(u => [u.field.name, u.permission, u.input.optional]), [
      ["itemId", "filter", false], ["version", "filter", false], [name, "write", false],
    ])
    assert.equal(uses[2].field.nullable, name === "memo")
    const writes = op.systemWrites.filter(w => w.branchIndex === index)
    assert.deepEqual(writes.map(w => w.field.name), ["version", "updatedAt"])
    for (const write of writes) assert.deepEqual(write.execute, branch.execute)
    const [column, version] = query(plan, { modelId: op.origin.model.id, fieldId: uses[2].field.id },
      { modelId: op.origin.model.id, fieldId: uses[1].field.id }).results
    assert.deepEqual(column.inputSites.filter(site => site.operation.id === command.id).map(s => s.use), [uses[2]])
    assert.deepEqual(version.systemSites.filter(s => s.operation.id === command.id && s.role === "systemWrite")
      .map(s => s.write.branchIndex), [0, 1])
    for (const result of query(plan, { span: branch.span }, { span: branch.execute }, { span: batch.span }).results) {
      assert.deepEqual(result.sites.filter(s => s.role === "use").map(s => s.use), uses)
    }
  }
  command.action.branches[1].command.result = plan.operations.find(op => op.action.kind === "create").action.result
  assert.throws(() => new ApiGraph(plan), /不支持返回结果/)
  delete command.action.branches[1].command.result
  command.action.branches[1].command.recovery = "receipt"
  assert.throws(() => new ApiGraph(plan), /回执/)
})

test("交换声明次序仍按条件选支，未声明的判别值由正式 Lint 拒绝", async () => {
  await using copy = await mkdtempDisposable(join(target, "variant-"))
  const inventory = copyInventory(copy.path, "apps/writes")
  const root = join(copy.path, "apps/writes")
  const field = join(inventory, "api/web/item/request/adjust.ts")
  writeFileSync(field, read(field).replace("quantity: QuantitySource,\n    memo: MemoSource",
    "memo: MemoSource,\n    quantity: QuantitySource"))
  const plan = compile(root)
  const command = plan.operations.find(op => op.action.kind === "variantCommand")
  const [op] = query(plan, { operationId: command.id }).results
  const [first, second] = op.variant.branches
  assert.ok(first.span.start > second.span.start)
  assert.deepEqual([first.name, second.name], ["quantity", "memo"])
  const code = join(inventory, "api/web/item/adjust.ts")
  writeFileSync(code, read(code).replace('=== "quantity"', '=== "other"'))
  const failed = lintApi(join(root, "tsconfig.json"))
  assert.equal(failed.status, 1)
  assert.equal(failed.output.kind, "source")
  assert.ok(failed.output.diagnostics.some(d => d.span?.file.endsWith("/item/adjust.ts")))
})

test("按同版分支记录核对原项和事务，缺证、错支与未执行分开", () => {
  const plan = compile(join(sample, "apps/writes"))
  const operationId = plan.operations.find(op => op.action.kind === "variantCommand").id
  const { revision, buildId } = plan
  const graph = new ApiGraph(plan)
  const traceId = "local"
  // 仅用合成记录检查归因，不能作为实库执行证据。
  const request = { revision, buildId, roots: [{ operationId, traceId, inputPath: [1] }] }
  const trace = { buildId, operationId, traceId, inputCount: 2, outcome: "rejected", sqlCount: 0, statements: [] }
  const check = changes => graph.query(request, [{ ...trace, ...changes }]).results[0].execution
  const update = { kind: "update", columns: ["memo"], inputIndexes: [0, 1], matchedIndexes: [1, 0], rowCount: 2 }
  const commit = { branchIndex: 1, outcome: "committed", sqlCount: 1, driverCallCount: 1, statements: [update] }
  const result = check(commit)
  assert.equal(result.branchIndex, 1)
  assert.equal(result.item.effect, "committed")
  assert.deepEqual(result.item.fields.map(f => [f.path, f.permission]), [["action.branches[1].command.set[0]", "write"]])
  const partial = { ...update, columns: ["quantity"], matchedIndexes: [0], rowCount: 1 }
  const conflict = check({ ...commit, branchIndex: 0, outcome: "rolledBack", statements: [partial] })
  assert.equal(conflict.item.matched, false)
  assert.equal(conflict.item.effect, "rolledBack")
  const invalid = check({ branchIndex: 0, invalidInputIndex: 1 })
  assert.equal(invalid.invalidInputPath, "source.items[1]")
  assert.equal(invalid.item.kind, "not-executed")
  assert.equal(check({ branchIndex: 1 }).invalidInputIndex, undefined)
  assert.equal(check({}).branchIndex, null)
  assert.equal(check({}).item.reason, "branch-unrecorded")
  assert.equal(check({ ...commit, branchIndex: undefined }).reason, "branch-unrecorded")
  assert.equal(check({ ...commit, branchIndex: 0 }).reason, "assignment-not-found")
  assert.equal(check({ ...commit, branchIndex: 2 }).reason, "invalid-branch-index")
  assert.equal(check({ ...commit, driverCallCount: 0 }).reason, "driver-count-mismatch")
  assert.equal(check({ ...commit, invalidInputIndex: 1 }).reason, "invalid-rejection-index")
  assert.equal(check({ branchIndex: 1, invalidInputIndex: 2 }).reason, "invalid-rejection-index")
  assert.equal(check({ ...commit, statements: [{ ...update, inputIndexes: [0] }] }).reason, "branch-input-mismatch")
  assert.equal(check({ ...commit, buildId: "other" }).reason, "trace-mismatch")
})

function copyInventory(destination, app) {
  for (const path of ["modules/inventory", app, "package.json", "tsconfig.json"]) {
    cpSync(join(sample, path), join(destination, path), { recursive: true, filter: file => !file.endsWith("node_modules") })
  }
  const modules = join(destination, "node_modules")
  mkdirSync(join(modules, "@sample"), { recursive: true })
  for (const name of ["@nowui", "@types"]) {
    symlinkSync(join(sample, "node_modules", name), join(modules, name), "junction")
  }
  const folder = join(destination, "modules/inventory")
  symlinkSync(folder, join(modules, "@sample/inventory"), "junction")
  return folder
}

test("创建输入未开放的字段只追到模型默认值，记录不能冒充原项写入", async () => {
  await using copy = await mkdtempDisposable(join(target, "default-"))
  const inventory = copyInventory(copy.path, "apps/writes")
  for (const path of ["request/create.ts", "create.ts"]) {
    const file = join(inventory, "api/web/group", path)
    writeFileSync(file, read(file).replace(/^ +adjustment: .*\n/m, ""))
  }
  const plan = compile(join(copy.path, "apps/writes"))
  const create = plan.operations.find(op => op.action.kind === "create")
  const [insert] = query(plan, { operationId: create.id }).results
  const source = insert.uses.find(use => use.field.name === "adjustment")
  assert.equal(source.role, "createDefault")
  assert.equal(source.field.createDefault, 0)
  assert.equal(source.input, undefined)
  assert.equal(source.permission, undefined)
  const columns = ["itemId", "groupId", "itemName", "quantity"]
  assert.ok(writeColumns(insert, "insertChild", columns).defaulted.includes(source.path))
  assert.equal(writeColumns(insert, "insertChild", [...columns, "adjustment"]), null)
})

test("隔离投影按原字段核对可空整数和布尔值，不把创建默认带入候选", async () => {
  await using copy = await mkdtempDisposable(join(target, "bounds-"))
  const inventory = copyInventory(copy.path, "apps/reads")
  const row = join(inventory, "api/web/item/response/read.ts")
  writeFileSync(row, read(row).replace("version: Item.fields.version", `version: Item.fields.version,
  delta: Item.fields.adjustment,
  checked: Item.fields.reviewed`))
  const root = join(copy.path, "apps/reads")
  const plan = compile(root)
  const { revision, buildId } = plan
  const scope = JSON.parse(read(join(sample, "client/keys-scope.json")))
  scope.buildId = buildId
  const [selection] = scope.operations
  selection.output.push("list.delta", "list.checked")
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(copy.path, name + ".json"))
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(scope))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
  const verified = lintCandidate(file, approved, actual, 0)
  const { consumerProjectId, target: client, candidateId } = verified.candidate
  const candidate = { consumerProjectId, target: client, candidateId }
  const roots = [{ operationId: selection.operationId }]
  const [op] = new ApiGraph(plan, verified).query({ revision, buildId, roots, candidate }).results
  assert.deepEqual(op.candidate.contract.output.fields.slice(-2), [
    { name: "delta", kind: "integer", nullable: true, min: -8, max: 12 },
    { name: "checked", kind: "boolean", nullable: true },
  ])
  for (const [name, source] of [["delta", "adjustment"], ["checked", "reviewed"]]) {
    const path = op.candidate.output.find(p => p.path === "list." + name)
    assert.equal(op.uses.find(use => use.path === path.source).field.name, source)
  }
  const fields = verified.candidate.operations[0].output.fields
  const delta = fields.find(f => f.name === "delta")
  const checked = fields.find(f => f.name === "checked")
  // 即使核对记录内部摘要一致，也须拒绝与来源不符的公开字段。
  function reject(reason) {
    verified.evidenceId = digest([plan, verified.approval, verified.candidate])
    assert.throws(() => new ApiGraph(plan, verified), reason)
  }
  checked.nullable = false
  reject(/可空性/)
  checked.nullable = true
  checked.default = false
  reject(/默认值/)
  delete checked.default
  delete delta.max
  writeFileSync(actual, JSON.stringify(verified.candidate))
  assert.equal(lintCandidate(file, approved, actual, 1).kind, "mismatch")
  reject(/整数范围/)
})

test("Graph 拒绝被舍入的计划数字，Lint 沿用编译器在原始字面量处的诊断", async () => {
  await using copy = await mkdtempDisposable(join(target, "integer-"))
  const inventory = copyInventory(copy.path, "apps/reads")
  const root = join(copy.path, "apps/reads")
  const plan = compile(root)
  const file = join(copy.path, "plan.json")
  const { revision, buildId } = plan
  const roots = [{ operationId: plan.operations[0].id }]
  writeFileSync(file, JSON.stringify(plan).replace('"max":12', '"max":12.0000000000000001'))
  const invalid = spawnSync(process.execPath, [join(target, "cli.js"), "graph", "--plan", file, "--query",
    JSON.stringify({ revision, buildId, roots })], { encoding: "utf8" })
  assert.equal(invalid.status, 2)
  assert.match(invalid.stderr, /安全整数/)

  const model = join(inventory, "model/item.ts")
  writeFileSync(model, read(model).replace("default: 0", "default: 1e-400"))
  const failed = lintApi(join(root, "tsconfig.json"))
  assert.equal(failed.status, 1)
  assert.equal(failed.output.kind, "source")
  const { file: path, start, end } = failed.output.diagnostics[0].span
  assert.equal(read(join(root, path)).slice(start, end), "1e-400")
})

test("普通小数保留位数，两笔金额按同一币种查投影别名、原项赋值和原币种读取依赖", () => {
  const root = join(sample, "apps/decimals")
  const plan = compile(root)
  const { revision, buildId } = plan
  const graph = new ApiGraph(plan)
  const lookup = (...roots) => graph.query({ revision, buildId, roots }).results
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const [result, command] = lookup(...["boundedQuery", "command"].map(kind =>
    ({ operationId: plan.operations.find(op => op.action.kind === kind).id })))
  const reads = result.uses.filter(use => use.role === "read")
  assert.deepEqual(reads.map(use => use.output),
    ["sampleId", "fraction", "price", "unit", "secondPrice", "version", "createdAt", "updatedAt"])
  const [key, fraction, price, unit, second, version, created, updated] = reads
  assert.deepEqual(fraction.field.decimal, { precision: 6, scale: 6 })
  assert.ok(!("currencyPaths" in fraction))
  assert.equal(snippet(unit.reference), "currencyCode")
  assert.equal(unit.field.kind, "currency")
  assert.deepEqual([command.batch.minItems, command.batch.maxItems, command.batch.recovery], [1, 100, null])
  const [primary, old, firstWrite, secondWrite, codeWrite] = command.uses
  assert.deepEqual([primary.field.id, old.field.id], [key.field.id, version.field.id])
  assert.deepEqual(command.uses.filter(use => !use.resultName).map(use => [use.permission, use.input.optional]), [
    ["filter", false], ["filter", false], ["write", true], ["write", true], ["write", true],
  ])
  assert.equal(snippet(codeWrite.input.span), "item.currencyCode")
  const modelId = price.field.modelId
  assert.deepEqual(command.systemWrites.map(w => w.field.id), [version.field.id, updated.field.id])
  for (const use of [created, updated]) {
    const { field } = use
    assert.equal(field.id, modelId + "/" + use.output)
    assert.deepEqual(field.system, { readOnly: true, valueKind: "instant" })
    assert.deepEqual(field.span, result.origin.model.span)
    assert.equal(snippet(use.reference), field.name)
    assert.equal(use.permission, "read")
    const [column, source] = lookup({ modelId, fieldId: field.id }, { span: use.reference })
    assert.deepEqual(source.sites.find(site => site.role === "use").use, use)
    assert.deepEqual(column.systemSites.filter(site => site.use).map(site => site.use), [use])
    const writes = column.systemSites.filter(site => site.role === "systemWrite")
    assert.deepEqual(writes.map(site => site.write.execute), use === updated ? [command.origin.execute] : [])
  }
  const [code] = lookup({ modelId, fieldId: unit.field.id })
  assert.deepEqual(code.currencyBindings.map(b => b.amount.id), [price.field.id, second.field.id])
  assert.notDeepEqual(price.field.decimal.currency.span, second.field.decimal.currency.span)
  for (const [read, write, name] of [[price, firstWrite, "amount"], [second, secondWrite, "secondAmount"]]) {
    const { precision, scale, currency } = read.field.decimal
    assert.deepEqual([precision, scale, currency.fieldId], [18, 2, unit.field.id])
    assert.equal(snippet(currency.span), '"currencyCode"')
    assert.equal(snippet(read.reference), name)
    assert.deepEqual(read.currencyPaths, [unit.path])
    assert.equal(snippet(write.input.span), "item." + name)
    assert.equal(write.field.id, read.field.id)
    assert.deepEqual(write.currencyRead, { field: unit.field, permission: "read", amountCount: 2 })
    assert.deepEqual(write.currencyRead, codeWrite.currencyRead)
    assert.ok(!("currencyPaths" in write))
    const [amount] = lookup({ modelId, fieldId: read.field.id })
    const binding = { amount: read.field, currency: unit.field, span: currency.span }
    assert.deepEqual(amount.currencyBindings, [binding])
    const common = [currency.span, read.field.span, unit.field.span]
    const sites = spans => lookup(...spans.map(span => ({ span })))
    for (const position of sites([...common, read.span, unit.span, read.reference, unit.reference])) {
      const pair = position.sites.find(site => site.role === "currencyProjection" && site.amount.path === read.path)
      assert.deepEqual([pair.operation.id, pair.currency.path], [result.origin.id, unit.path])
    }
    for (const position of sites([...common, write.span, codeWrite.span, write.input.span, codeWrite.input.span])) {
      const pair = position.sites.find(site => site.role === "currencyUpdate" && site.amountWrite.path === write.path)
      assert.deepEqual(pair.binding, binding)
      assert.deepEqual([pair.operation.id, pair.currencyWrite.path], [command.origin.id, codeWrite.path])
    }
  }
  assert.equal(result.execution.reason, "no-trace-requested")
  assert.equal(command.execution.reason, "no-trace-requested")
  // 篡改同一份正式计划，确认不能按字段拼写、同一个模型位置或时间值冒充旧版本。
  const reject = (change, reason) => {
    const altered = structuredClone(plan)
    change(altered.models[0], altered.operations.find(op => op.action.kind === "command").action)
    assert.throws(() => new ApiGraph(altered), reason)
  }
  reject(m => m.fields.at(-1).id = "another/updatedAt", /系统字段/)
  reject(m => m.fields.at(-2).span = key.field.span, /系统字段/)
  reject(m => m.fields[0].column = "created_at", /系统字段/)
  reject((m, action) => action.version.field = "updatedAt", /旧版本/)
  reject((m, action) => action.set[0].field = "createdAt", /系统字段/)
})

test("小数候选只按直接投影核对精度、共用币种别名和两列系统时间", async () => {
  await using copy = await mkdtempDisposable(join(target, "decimal-"))
  const inventory = copyInventory(copy.path, "apps/decimals")
  const root = join(copy.path, "apps/decimals")
  const plan = compile(root)
  const { buildId, revision } = plan
  const operationId = "5d2254d3-c07d-4d18-b845-9bfe89013fe8"
  const output = ["sampleId", "fraction", "price", "unit", "secondPrice", "version", "createdAt", "updatedAt"]
  const selection = { operationId, input: [], output: output.map(name => "list." + name) }
  const scope = { providerApplicationId: "f51c18b2-afe6-4527-81f6-f5fc2cd4ee25",
    consumerProjectId: randomUUID(), target: "web", buildId, operations: [selection] }
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(copy.path, name + ".json"))
  writeFileSync(file, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(scope))
  writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
  const check = lintCandidate(file, approved, actual, 0)
  const { target: client, consumerProjectId, candidateId } = check.candidate
  const roots = [{ operationId }, { operationId: plan.operations.find(op => op.action.kind === "command").id }]
  const [op, excluded] = new ApiGraph(plan, check).query({ revision, buildId, roots,
    candidate: { target: client, consumerProjectId, candidateId } }).results
  assert.equal(excluded.reason, "operation-not-in-candidate")
  assert.equal(op.execution.reason, "no-trace-requested")
  const fields = op.candidate.contract.output.fields
  assert.deepEqual(fields.map(f => f.name), output)
  assert.ok(fields.every(f => f.nullable === false))
  assert.deepEqual(fields[1], { name: "fraction", kind: "decimal", nullable: false, precision: 6, scale: 6 })
  const reads = op.candidate.output.map(p => op.uses.find(u => u.path === p.source))
  assert.ok(reads.every(u => u.permission === "read" && !u.join && u.field.modelId === op.origin.model.id))
  assert.deepEqual(fields[3], { name: "unit", kind: "currency", nullable: false })
  for (const i of [2, 4]) {
    assert.deepEqual(fields[i], { name: output[i], kind: "decimal", nullable: false,
      precision: 18, scale: 2, currency: "unit" })
    assert.deepEqual(reads[i].currencyPaths, [reads[3].path])
    assert.equal(reads[i].field.decimal.currency.fieldId, reads[3].field.id)
  }
  for (const i of [6, 7]) {
    assert.deepEqual(fields[i], { name: output[i], kind: "instant", nullable: false })
    assert.equal(reads[i].field.id, op.origin.model.id + "/" + output[i])
  }

  // 只在隔离副本中验证离线核对，不向候选添加私有字段或推测行值。
  for (const [i, change] of [[1, { currency: "unit" }], [2, { precision: 17 }], [4, { scale: 3 }],
    [2, { currency: "currencyCode" }], [4, { currency: "price" }], [3, { fieldId: reads[3].field.id }],
    [6, { kind: "createdAt" }], [7, { nullable: true }]]) {
    const altered = structuredClone(check)
    Object.assign(altered.candidate.operations[0].output.fields[i], change)
    altered.evidenceId = digest([plan, altered.approval, altered.candidate])
    assert.throws(() => new ApiGraph(plan, altered), /候选/)
  }
  const row = join(inventory, "api/web/decimal-sample/list.ts")
  const original = read(row)
  const unit = "  unit: DecimalSample.fields.currencyCode,"
  writeFileSync(row, original.replace(unit, unit + "\n  otherUnit: DecimalSample.fields.currencyCode,"))
  const duplicate = compile(root)
  writeFileSync(file, JSON.stringify(duplicate))
  selection.output.push("list.otherUnit")
  writeFileSync(approved, JSON.stringify({ ...scope, buildId: duplicate.buildId }))
  const refusal = lintCandidate(file, approved, actual, 2)
  assert.equal(refusal.kind, "configuration")
  assert.equal(refusal.diagnostics[0].code, "NUI9002")
  assert.equal(refusal.diagnostics[0].span, null)
  writeFileSync(row, original.replace(unit, ""))
  const { status, output: failure } = lintApi(join(root, "tsconfig.json"))
  assert.equal(status, 1)
  assert.equal(failure.kind, "source")
  const { file: source, start, end } = failure.diagnostics[0].span
  assert.equal(read(join(root, source)).slice(start, end), "amount")
})

test("更新结果从返回、主键收集、读回和排序位置反查同版键与新版本", () => {
  const root = join(sample, "apps/decimals")
  const plan = compile(root)
  const { id, action } = plan.operations.find(op => op.action.kind === "command")
  const [op] = query(plan, { operationId: id }).results
  const { name, span, returnSpan, maxItems, order, readBack } = op.result
  const source = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  assert.deepEqual([name, maxItems, order, source(span), source(returnSpan)],
    ["list", 100, "keyAsc", "list: Field.array(UpdatedSample)", "list"])
  assert.deepEqual([readBack.inputKeySpan, readBack.keySpan, readBack.execute].map(source),
    ["item.sampleId", "row.sampleId", "list"])
  const [key, version] = op.uses
  assert.equal(readBack.modelId, key.field.modelId)
  const uses = op.uses.filter(use => use.resultName === name)
  assert.deepEqual(uses.map(use => [use.permission, use.field.id, use.output]), [
    ["read", key.field.id, "sampleId"], ["read", version.field.id, "version"],
    ["filter", key.field.id, undefined], ["order", key.field.id, undefined],
  ])
  const [keyRead, versionRead, filter, sort] = uses
  assert.equal(filter.input.name, key.input.name)
  assert.notDeepEqual(filter.input.span, key.input.span)
  assert.equal(filter.conditionIndex, undefined)
  assert.equal(sort.direction, "asc")
  const [column, system, ...positions] = query(plan,
    ...[key, version].map(use => ({ modelId: readBack.modelId, fieldId: use.field.id })),
    ...[span, returnSpan, readBack.execute, readBack.inputKeySpan, readBack.keySpan, sort.reference]
      .map(span => ({ span }))).results
  assert.deepEqual(column.resultSites.map(s => s.use), [keyRead, filter, sort])
  assert.equal(column.inputSites, undefined)
  assert.deepEqual(system.resultSites.map(s => s.use), [versionRead])
  for (const { sites } of positions.slice(0, 3)) {
    assert.deepEqual(sites.filter(s => s.use).map(s => s.use), uses)
  }
  assert.deepEqual(positions.slice(3).map(({ sites }) => sites.find(s => s.use).use), [filter, filter, sort])
  for (const change of [
    result => delete result.readBack, result => delete result.orderBy, result => result.maxItems--,
    result => result.orderBy.direction = "desc", result => result.projection[1].field.model = "Other",
    result => result.projection[1].field.field = "updatedAt",
  ]) {
    const original = action.result
    action.result = structuredClone(original)
    change(action.result)
    assert.throws(() => new ApiGraph(plan))
    action.result = original
  }
  action.recovery = "receipt"
  assert.throws(() => new ApiGraph(plan), /不能声明回执/)
})

test("更新结果的公开别名沿原列定位，错误的读回键由正式 Lint 定位", async () => {
  await using copy = await mkdtempDisposable(join(target, "result-"))
  const inventory = copyInventory(copy.path, "apps/decimals")
  const root = join(copy.path, "apps/decimals")
  const file = join(inventory, "api/web/decimal-sample/update.ts")
  const aliased = read(file).replace("version: DecimalSample.fields.version", "next: DecimalSample.fields.version")
  writeFileSync(file, aliased)
  const plan = compile(root)
  const command = plan.operations.find(op => op.action.kind === "command")
  const [op] = query(plan, { operationId: command.id }).results
  const next = op.uses.find(use => use.output === "next")
  assert.equal(next.field.id, op.origin.model.id + "/version")
  assert.equal(aliased.slice(next.reference.start, next.reference.end), "version")
  const invalid = aliased.replace("ids.includes(row.sampleId)", "ids.includes(row.version)")
  writeFileSync(file, invalid)
  const failed = lintApi(join(root, "tsconfig.json"))
  assert.equal(failed.status, 1)
  assert.equal(failed.output.kind, "source")
  assert.ok(failed.output.diagnostics.some(({ span }) => span?.file.endsWith("decimal-sample/update.ts") &&
    invalid.slice(span.start, span.end).includes("version")))
})

test("日期、钟点和本地日期时间沿读取投影各自回到原声明", () => {
  const root = join(sample, "apps/calendar")
  const plan = compile(root)
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const [result] = query(plan, { operationId: plan.operations[0].id }).results
  assert.equal(result.bounded.bound.kind, "limit")
  assert.equal(result.bounded.bound.limit, 10)
  const order = result.uses.filter(use => use.role === "order")
  assert.deepEqual(order.map(use => [use.field.name, use.direction]), [["calendarId", "asc"]])
  const reads = result.uses.filter(use => use.role === "read")
  assert.deepEqual(reads.map(use => [use.output, use.field.kind]), [
    ["calendarId", "primaryKey"], ["day", "dateOnly"], ["clock", "timeOnly"], ["local", "localDateTime"],
  ])
  for (const use of reads.slice(1)) {
    const { field } = use
    assert.equal(field.nullable, false)
    assert.ok(!("createDefault" in field))
    assert.equal(snippet(use.reference), field.name)
    assert.ok(snippet(field.span).includes("Field." + field.kind + "()"))
    const [source, projection] = query(plan, { span: field.span }, { span: use.span }).results
    assert.deepEqual(source.sites.find(site => site.role === "use").use, use)
    assert.equal(projection.sites.find(site => site.role === "use").use.field.id, field.id)
  }
  assert.equal(result.execution.reason, "no-trace-requested")
})

test("本地时间候选按本次投影关联原列，换用同类型日期仍须重新核准", async () => {
  await using copy = await mkdtempDisposable(join(target, "calendar-"))
  const inventory = copyInventory(copy.path, "apps/calendar")
  const root = join(copy.path, "apps/calendar")
  const model = join(inventory, "model/calendar-sample.ts")
  const row = join(inventory, "api/web/calendar-sample/list.ts")
  const otherId = randomUUID()
  writeFileSync(model, read(model).replace("day: Field.dateOnly(),", `day: Field.dateOnly(),
  /** @nowuiId ${otherId} */
  otherDay: Field.dateOnly(),`))
  const operationId = "f5fefc5b-ffa4-48d4-b333-6066e8c5ec82"
  const selection = { operationId, input: [], output: ["list.calendarId", "list.day", "list.clock", "list.local"] }
  const scope = { providerApplicationId: "8c6595c0-9518-46df-9df9-ee04e0b2490d",
    consumerProjectId: randomUUID(), target: "web", operations: [selection] }
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(copy.path, name + ".json"))
  function project(plan) {
    const { buildId, revision } = plan
    writeFileSync(file, JSON.stringify(plan))
    writeFileSync(approved, JSON.stringify({ ...scope, buildId }))
    writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
    const check = lintCandidate(file, approved, actual, 0)
    const { candidateId, target, consumerProjectId } = check.candidate
    const graph = new ApiGraph(plan, check)
    const [op] = graph.query({ buildId, revision, roots: [{ operationId }],
      candidate: { candidateId, target, consumerProjectId } }).results
    const day = op.candidate.output.find(p => p.path === "list.day")
    const use = op.uses.find(u => u.path === day.source)
    assert.equal(read(row).slice(use.reference.start, use.reference.end), use.field.name)
    return { check, field: use.field, contract: op.candidate.contract }
  }

  const first = compile(root)
  const before = project(first)
  assert.equal(before.field.name, "day")
  writeFileSync(row, read(row).replace("CalendarSample.fields.day", "CalendarSample.fields.otherDay"))
  const second = compile(root)
  assert.notEqual(first.buildId, second.buildId)
  assert.throws(() => new ApiGraph(second, before.check), /证据已变化/)
  writeFileSync(file, JSON.stringify(second))
  writeFileSync(approved, JSON.stringify({ ...scope, buildId: second.buildId }))
  assert.equal(lintCandidate(file, approved, actual, 1).kind, "mismatch")
  const after = project(second)
  assert.deepEqual(after.contract, before.contract)
  assert.equal(after.field.id, otherId)
  assert.notEqual(before.field.id, after.field.id)
  assert.deepEqual(after.contract.output.fields.slice(1), [
    { name: "day", kind: "dateOnly", nullable: false },
    { name: "clock", kind: "timeOnly", nullable: false },
    { name: "local", kind: "localDateTime", nullable: false },
  ])
  for (const change of [{ kind: "instant" }, { kind: "timeOnly" }, { nullable: true }, { zone: "UTC" }]) {
    const altered = structuredClone(after.check)
    Object.assign(altered.candidate.operations[0].output.fields[3], change)
    altered.evidenceId = digest([second, altered.approval, altered.candidate])
    assert.throws(() => new ApiGraph(second, altered), /类型|可空性/)
  }
})

test("枚举键按所属字段反查到投影别名，语句只核对记录的列序", () => {
  const root = join(sample, "apps/values")
  const plan = compile(root)
  const { revision, buildId } = plan
  const { id: operationId } = plan.operations[0]
  const snippet = ({ file, start, end }) => read(join(root, file)).slice(start, end)
  const [result] = query(plan, { operationId }).results
  const projection = result.uses.filter(use => use.role === "read")
  const [, status, delta] = projection
  assert.deepEqual(projection.map(use => use.output), ["valueId", "status", "delta"])
  assert.equal(snippet(status.reference), "state")
  assert.match(snippet(status.span), /^status:/)
  assert.equal(status.field.kind, "enum")
  assert.equal(delta.field.kind, "int64")
  assert.equal(delta.field.nullable, true)
  assert.ok(!("createDefault" in delta.field))
  const origin = { modelId: status.field.modelId, fieldId: status.field.id }
  const [domain, alias, declaration] = query(plan, origin, { span: status.span }, { span: status.field.span }).results
  const keys = ["A", "a", "甲", "😀"]
  assert.deepEqual(domain.enumValues.map(item => item.key).sort(), keys.toSorted())
  for (const site of [alias, declaration]) assert.deepEqual(site.sites.find(s => s.role === "use").use, status)
  for (const member of domain.enumValues) {
    assert.equal(JSON.parse(snippet(member.span)), member.key)
    const [position, identity] = query(plan, { span: member.span }, { ...origin, enumKey: member.key }).results
    assert.deepEqual(position.sites, [{ role: "enumValue", declaration: member }])
    assert.deepEqual(identity.enumValues, [member])
    assert.deepEqual(member.field, status.field)
  }
  // 故意夹带额外数据，检查反查结果不会回传行值或推断驱动编码。
  const traceId = "synthetic"
  const trace = { traceId, buildId, operationId, inputCount: 1, sqlCount: 1, outcome: "read", resultCount: 1 }
  const statement = { kind: "limit", inputIndexes: [], matchedIndexes: [], conditionIndexes: [], rowCount: 1,
    values: ["private"], encoding: "unverified" }
  const graph = new ApiGraph(plan)
  const inspect = columns => graph.query({ revision, buildId, roots: [{ operationId, traceId }] },
    [{ ...trace, statements: [{ ...statement, columns }] }]).results[0].execution
  const [observed] = inspect(["valueId", "state", "delta"]).statements
  assert.deepEqual(observed.paths, projection.map(use => use.path))
  assert.ok(!("values" in observed || "encoding" in observed || "enumValues" in observed))
  assert.equal(inspect(["valueId", "status", "delta"]).reason, "projection-mismatch")
})

test("只按本次核准的读取候选关联枚举别名和可空 Int64，换序或增删后须重新核对", async () => {
  await using copy = await mkdtempDisposable(join(target, "values-"))
  const inventory = copyInventory(copy.path, "apps/values")
  const root = join(copy.path, "apps/values")
  const source = join(inventory, "model/value-sample.ts")
  const original = read(source)
  const [file, approved, actual] = ["plan", "scope", "candidate"].map(name => join(copy.path, name + ".json"))
  const operationId = "d545b60f-89dd-4fd5-9733-f09799140b96"
  const selection = { operationId, input: [], output: ["list.valueId", "list.status", "list.delta"] }
  const scope = { providerApplicationId: "67efd668-1f98-4f8c-abda-3263a906f857",
    consumerProjectId: randomUUID(), target: "web", operations: [selection] }

  function project(keys, previous) {
    writeFileSync(source, original.replace(/Field\.enum\(.*\)/, "Field.enum(" + JSON.stringify(keys) + ")"))
    const plan = compile(root)
    const { revision, buildId } = plan
    writeFileSync(file, JSON.stringify(plan))
    if (previous) {
      assert.throws(() => new ApiGraph(plan, previous.check), /证据已变化/)
      assert.equal(lintCandidate(file, approved, actual, 2).kind, "configuration")
    }
    writeFileSync(approved, JSON.stringify({ ...scope, buildId }))
    writeFileSync(actual, execFileSync("nowui-compiler", ["candidate", file, approved]))
    const check = lintCandidate(file, approved, actual, 0)
    const graph = new ApiGraph(plan, check)
    const candidate = { consumerProjectId: scope.consumerProjectId, target: scope.target,
      candidateId: check.candidate.candidateId }
    const request = { revision, buildId, roots: [{ operationId }], candidate }
    if (previous) {
      const [old] = graph.query({ ...request, candidate: previous.candidate }).results
      assert.equal(old.reason, "candidate-mismatch")
    }
    const [op] = graph.query(request).results
    assert.deepEqual(op.candidate.input, [])
    assert.deepEqual(op.candidate.output.map(p => p.path), selection.output)
    const fields = op.candidate.contract.output.fields
    assert.deepEqual(fields[2], { name: "delta", kind: "int64", nullable: true, min: "-9223372036854775808" })
    assert.ok(!JSON.stringify(op.candidate.contract).includes("ValueSample"))
    for (const [name, column] of [["status", "state"], ["delta", "delta"]]) {
      const path = op.candidate.output.find(p => p.path === "list." + name)
      const use = op.uses.find(u => u.path === path.source)
      assert.equal(use.field.name, column)
      assert.deepEqual(use.span, path.span)
    }
    return { check, plan, candidate, fields }
  }

  const first = project(["A", "a", "甲", "😀"])
  assert.deepEqual(first.fields[1], { name: "status", kind: "enum", nullable: false, values: ["A", "a", "甲", "😀"] })
  const reordered = project(["😀", "甲", "a", "A"], first)
  assert.deepEqual(reordered.fields, first.fields)
  // U+E000 在 UTF-8 中排在补充平面之前。两个写法不同的重音字符不能合并。
  const changed = project(["😀", "\uE000", "a", 'q"\\', "甲", "é", "e\u0301"], reordered)
  assert.deepEqual(changed.fields[1].values, ["a", "e\u0301", 'q"\\', "é", "甲", "\uE000", "😀"])
  const { plan, check } = changed
  for (const change of [
    status => status.values.sort(), status => status.values.pop(), status => status.values[0] = "A",
    status => status.values[0] = status.values[1], status => status.values[0] = "",
    status => status.values[0] = "\0", status => status.values[0] = "\ud800",
    (_, delta) => delta.min = "0", (_, delta) => delta.max = "9223372036854775807",
    (_, delta) => delta.nullable = false, (_, delta) => delta.optional = true,
  ]) {
    const altered = structuredClone(check)
    const [, status, delta] = altered.candidate.operations[0].output.fields
    change(status, delta)
    altered.evidenceId = digest([plan, altered.approval, altered.candidate])
    assert.throws(() => new ApiGraph(plan, altered), /枚举|Int64|可空性|省略/)
  }
})

test("两个枚举共用同一键时，删除一处不会借用另一处的声明或投影", async () => {
  await using copy = await mkdtempDisposable(join(target, "enum-"))
  const folder = copyInventory(copy.path, "apps/values")
  const root = join(copy.path, "apps/values")
  const source = join(folder, "model/value-sample.ts")
  const otherId = randomUUID()
  const original = read(source).replace(/  state: .+/, `$&
  /** @nowuiId ${otherId} */
  status: Field.enum(["A", "a"]),`)
  writeFileSync(source, original)
  const before = compile(root)
  const { id: modelId, fields } = before.models.find(m => m.name === "ValueSample")
  const byName = name => ({ modelId, fieldId: fields.find(f => f.name === name).id, enumKey: "A" })
  const roots = [byName("state"), byName("status")]
  const [state, status] = query(before, ...roots).results
  assert.notDeepEqual(state.enumValues[0].span, status.enumValues[0].span)
  const [sourceSites, otherSites] = query(before, { span: state.fields[0].span }, { span: status.fields[0].span }).results
  assert.equal(sourceSites.sites.find(s => s.use)?.use.output, "status")
  assert.ok(!otherSites.sites.some(s => s.use))
  writeFileSync(source, original.replace('status: Field.enum(["A", "a"])', 'status: Field.enum(["a"])'))
  const after = compile(root)
  const [unchanged, removed] = query(after, ...roots).results
  assert.equal(unchanged.enumValues[0].field.id, state.fields[0].id)
  assert.equal(removed.reason, "enum-key-not-found")
  assert.equal(new ApiGraph(after).query({ ...before, roots }).results[0].reason, "revision-mismatch")
})

test("同名模块改换身份后撤下旧绑定，重复选用的草稿精确指向第二处引用", async () => {
  const baseline = compile(sample)
  await using copy = await mkdtempDisposable(join(target, "graph-"))
  const folder = copyInventory(copy.path, entry)
  const manifest = join(folder, "package.json")
  const data = JSON.parse(read(manifest))
  const old = data.nowui.id
  data.nowui.id = randomUUID()
  writeFileSync(manifest, JSON.stringify(data))
  const current = compile(copy.path)
  assert.notEqual(current.buildId, baseline.buildId)
  const root = { operationId: baseline.operations[0].id }
  const [missing, found] = query(current, { moduleId: old }, root).results
  assert.equal(missing.reason, "module-not-found")
  assert.equal(found.membership.group.module.id, data.nowui.id)
  assert.equal(new ApiGraph(current).query({ ...baseline, roots: [root] }).results[0].kind, "gap")

  const original = read(join(copy.path, entry))
  const { selectedAt: span, name } = current.assembly.groups.find(group => group.selectedAt)
  const text = original.slice(0, span.end) + ", " + name + original.slice(span.end)
  const edits = join(copy.path, "edits.json")
  writeFileSync(edits, JSON.stringify([{ file: entry, text }]))
  const lint = spawnSync(process.execPath, [join(target, "cli.js"), "lint",
    "--tsconfig", join(copy.path, "tsconfig.json"), "--entry", entry, "--revision", "draft", "--edits", edits])
  assert.equal(lint.status, 1, lint.stderr.toString())
  const [error] = JSON.parse(lint.stdout).diagnostics
  assert.equal(error.code, "NUI1001")
  assert.deepEqual(error.span, { file: entry, start: span.end + 2, end: span.end + 2 + name.length })
  assert.equal(read(join(copy.path, entry)), original)
  writeFileSync(join(copy.path, entry), text)
  const failed = lintApi(join(copy.path, "tsconfig.json"))
  assert.equal(failed.status, 1)
  assert.deepEqual(failed.output.diagnostics, [error])
})

test("跨包草稿只覆盖已加载的源码，修正和删除都不写回磁盘", async () => {
  await using copy = await mkdtempDisposable(join(target, "module-draft-"))
  copyInventory(copy.path, "apps/totals")
  const root = join(copy.path, "apps/totals")
  const file = "../../modules/inventory/api/web/item/top-groups.ts"
  const source = join(root, file)
  const original = read(source)
  const edits = join(copy.path, "edits.json")
  function lint(revision, changes, status) {
    writeFileSync(edits, JSON.stringify(changes))
    const result = spawnSync(process.execPath, [join(target, "cli.js"), "lint", "--tsconfig", join(root, "tsconfig.json"),
      "--entry", entry, "--revision", revision, "--edits", edits], { encoding: "utf8" })
    assert.equal(result.status, status, result.stderr || result.stdout)
    const output = JSON.parse(result.stdout)
    if (status !== 2) assert.equal(output.revision, revision)
    return output
  }
  const invalid = original.replace("Item.fields.quantity", "Item.fields.unknownAmount")
  const error = lint("disk", [{ file, text: invalid }], 1)
  assert.equal(error.kind, "source")
  const { span } = error.diagnostics[0]
  assert.equal(span.file, file)
  assert.equal(invalid.slice(span.start, span.end), "unknownAmount")
  const removed = lint("base", [{ file, text: null }], 1)
  assert.equal(removed.diagnostics[0].code, "TS2307")
  assert.equal(read(source), original)

  const unused = "../../modules/inventory/api/web/group/list.ts"
  const denied = lint("draft", [{ file, text: invalid }, { file: unused, text: null }], 2)
  assert.equal(denied.kind, "tool")
  assert.deepEqual(denied.diagnostics, [])
  writeFileSync(source, invalid)
  const fixed = lint("disk", [{ file, text: original }], 0)
  assert.deepEqual(fixed.diagnostics, [])
  assert.equal(read(source), invalid)
})

test("正式 Lint 逐条保留原诊断、UTF-16 位置和截断信息，独立报告配置错误", async () => {
  await using dir = await mkdtempDisposable(join(target, "diagnostics-"))
  const config = join(dir.path, "tsconfig.json")
  const missing = lintApi(config)
  assert.equal(missing.status, 2)
  assert.equal(missing.output.kind, "configuration")
  assert.equal(missing.output.complete, false)

  mkdirSync(join(dir.path, "src"))
  writeFileSync(config, JSON.stringify({ compilerOptions: { types: [], target: "ES2024" } }))
  const lines = Array.from({ length: 35 }, (_, index) => `/* 🚀 */ const name${index}: number = "x"`)
  const source = lines.join("\n")
  writeFileSync(join(dir.path, entry), source)
  const compiler = spawnSync("nowui-compiler", ["--diagnostics=json", config, entry],
    { encoding: "utf8" })
  assert.equal(compiler.status, 1, compiler.stderr)
  assert.equal(compiler.stdout, "")
  const report = JSON.parse(compiler.stderr)
  const { status, output } = lintApi(config)
  assert.equal(status, 1)
  assert.deepEqual(output, { scope: "api", complete: false, ...report })
  assert.equal(output.truncated, true)
  assert.equal(output.omitted + output.diagnostics.length, lines.length)
  for (const [i, diagnostic] of output.diagnostics.entries()) {
    assert.equal(diagnostic.code, "TS2322")
    assert.ok(diagnostic.suggestion)
    const { file, start, end } = diagnostic.span
    assert.equal(file, entry)
    assert.equal(source.slice(start, end), "name" + i)
  }
})
