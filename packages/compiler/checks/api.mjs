// 只消费独立工程已经安装的公开 SDK。修改只发生在本次创建的副本。
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import test from "node:test"
import { Compiler } from "@nowui/compiler"

const sample = resolve(process.env.NOWUI_TEST ?? "../nowui-test")
const target = resolve(process.env.CARGO_TARGET_DIR ?? "target")
const compiler = join(target, "debug", "nowui-compiler")

function compile(project, args = [], env = process.env) {
  const result = spawnSync(compiler, [...args, join(project, "tsconfig.json"), "src/main.ts"], {
    encoding: "utf8", timeout: 30_000, env,
  })
  if (result.error) throw result.error
  return result
}

function failure(project, kind, env) {
  const result = compile(project, ["--diagnostics=json"], env)
  assert.equal(result.status, kind === "source" ? 1 : 2, result.stderr)
  assert.equal(result.stdout, "")
  const report = JSON.parse(result.stderr)
  assert.equal(report.kind, kind)
  assert.ok(report.diagnostics.length)
  for (const item of report.diagnostics) {
    assert.equal(item.severity, "error")
    assert.ok(item.code && item.message && item.suggestion)
    assert.ok(item.span === null || item.span.file)
  }
  return report
}

function plan(project) {
  const { status, stdout, stderr } = compile(project)
  assert.equal(status, 0, stderr)
  return JSON.parse(stdout)
}

function copyProject(t, extra = []) {
  const copy = mkdtempSync(join(target, "api-check-"))
  t.after(() => rmSync(copy, { recursive: true }))
  for (const file of ["modules/inventory", "src/main.ts", "tsconfig.json", "package.json", ...extra]) {
    cpSync(join(sample, file), join(copy, file), { recursive: true, filter: file => !file.endsWith("node_modules") })
  }
  mkdirSync(join(copy, "node_modules/@sample"), { recursive: true })
  for (const name of ["@nowui", "@types"]) {
    symlinkSync(join(sample, "node_modules", name), join(copy, "node_modules", name), "junction")
  }
  symlinkSync(join(copy, "modules/inventory"), join(copy, "node_modules/@sample/inventory"), "junction")
  return copy
}

function diff(copy, before, after, evidence) {
  const previous = join(copy, "previous.json")
  const current = join(copy, "current.json")
  writeFileSync(previous, JSON.stringify(before))
  writeFileSync(current, JSON.stringify(after))
  const args = ["diff", previous, current]
  if (evidence) {
    const path = join(copy, "evidence.json")
    writeFileSync(path, JSON.stringify(evidence))
    args.push("--evidence", path)
  }
  const result = spawnSync(compiler, args, { encoding: "utf8", timeout: 30_000 })
  if (result.error) throw result.error
  return result
}

function compare(copy, before, after, evidence) {
  const result = diff(copy, before, after, evidence)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

function changes(copy, before, after) {
  return compare(copy, before, after).changes
}

test("实际工程换目录后计划一致，配置与语义变更分别使旧构建失效", t => {
  const baseline = plan(sample)
  const copy = copyProject(t)
  assert.deepEqual(plan(copy), baseline)
  const bytes = JSON.stringify({ ...baseline, buildId: "" })
  assert.equal(baseline.buildId, createHash("sha256").update(bytes).digest("hex"))

  const configFile = join(copy, "tsconfig.json")
  const config = readFileSync(configFile, "utf8")
  const changed = JSON.parse(config)
  changed.compilerOptions.target = "ES2023"
  writeFileSync(configFile, JSON.stringify(changed))
  assert.notEqual(plan(copy).revision, baseline.revision)
  writeFileSync(configFile, config)

  const model = join(copy, "modules/inventory/model/item.ts")
  const source = readFileSync(model, "utf8")
  writeFileSync(model, source.replace("min: 0", "min: 4294967296"))
  const updated = plan(copy)
  assert.notEqual(updated.buildId, baseline.buildId)
  const item = updated.models.find(model => model.name === "Item")
  assert.equal(item.fields.find(field => field.name === "quantity").min, 4294967296)
  const report = compare(copy, baseline, updated)
  const [proposal] = report.migration.proposals
  assert.equal(proposal.kind, "constraintTightened")
  const change = report.changes[proposal.changeIndex]
  assert.equal(change.aspect, "min")
  assert.equal(change.before, 0)
  assert.equal(change.after, 4294967296)
  assert.ok(change.operationIds.includes(updated.operations.find(op => op.name === "itemWebUpdate").id))
  assert.equal(diff(copy, baseline, { ...updated, buildId: baseline.buildId }).status, 2)
  writeFileSync(model, source)

  const update = join(copy, "modules/inventory/api/web/item/update.ts")
  const command = readFileSync(update, "utf8")
  writeFileSync(update, command.replace("row.version === item.version", "row.version === row.version"))
  const captured = compile(copy)
  assert.equal(captured.status, 1)
  assert.equal(captured.stdout, "")
  assert.match(captured.stderr, /update\.ts:\d+:\d+ .*回调参数/)

  writeFileSync(update, command.replace("row.version === item.version", "row.itemId === item.itemId"))
  const repeated = compile(copy)
  assert.equal(repeated.status, 1)
  assert.equal(repeated.stdout, "")
  assert.match(repeated.stderr, /update\.ts:\d+:\d+ .*行键与旧版本/)
})

test("祖先目录别名不改变编译计划和编写时的跨包源码位置", async t => {
  const copy = copyProject(t, ["apps/totals"])
  const alias = copy + "-alias"
  symlinkSync(copy, alias, "junction")
  t.after(() => rmSync(alias))
  const project = join(copy, "apps/totals")
  const linked = join(alias, "apps/totals")
  const baseline = compile(project)
  assert.equal(baseline.status, 0, baseline.stderr)
  const result = compile(linked)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, baseline.stdout)

  await using editor = new Compiler({ tsconfig: join(linked, "tsconfig.json"), entry: "src/main.ts" })
  const initial = await editor.analyze({ revision: "initial" })
  assert.deepEqual(initial.diagnostics, [])
  const file = JSON.parse(baseline.stdout).operations[0].span.file
  const path = resolve(project, file)
  const text = readFileSync(path, "utf8").replace(".limit(10)", ".limit(101)")
  const draft = await editor.analyze({ revision: "draft", edits: [{ file, text }] })
  assert.equal(draft.diagnostics[0].span.file, file)
  writeFileSync(path, text)
  assert.deepEqual(draft.diagnostics, failure(project, "source").diagnostics)
})

test("配置文件链接保留应用归属，内存入口不要求已落盘", async t => {
  const copy = copyProject(t, ["apps/totals"])
  const project = join(copy, "apps/totals")
  const baseline = plan(project)
  const tsconfig = join(project, "tsconfig.json")
  const shared = join(copy, "shared.json")
  writeFileSync(shared, readFileSync(tsconfig))
  rmSync(tsconfig)
  assert.equal(failure(project, "configuration").diagnostics[0].code, "NUI9002")
  symlinkSync(shared, tsconfig, "file")
  assert.deepEqual(plan(project), baseline)

  const entry = "src/draft.ts"
  await using editor = new Compiler({ tsconfig, entry })
  const draft = await editor.analyze({ revision: "draft", edits: [{ file: entry, text: "export const value = 1" }] })
  assert.deepEqual(draft.diagnostics, [])
  assert.equal(draft.facts.declarations[0].span.file, entry)
  rmSync(join(project, "src/main.ts"))
  assert.equal(failure(project, "configuration").diagnostics[0].code, "NUI9002")
})

test("区分原字段改名和同名换身份，缺少发布与部署证据时阻断迁移", t => {
  const copy = copyProject(t)
  const baseline = plan(copy)
  const file = join(copy, "modules/inventory/model/group.ts")
  const source = readFileSync(file, "utf8")
  const model = baseline.models.find(m => m.name === "Group")
  const path = model.fields.find(f => f.name === "treePath")
  writeFileSync(file, source.replace("treePath:", "fullPath:"))
  const renamed = compare(copy, baseline, plan(copy), { dataState: "present", ledger: null })
  assert.equal(renamed.migration.status, "blocked")
  assert.ok(renamed.migration.blockers.includes("existingDataWithoutLedger"))
  assert.ok(renamed.migration.blockers.includes("missingVerification"))
  assert.equal(renamed.migration.proposals.length, 1)
  const [proposal] = renamed.migration.proposals
  assert.equal(proposal.kind, "rename")
  assert.equal(renamed.changes[proposal.changeIndex].id, path.id)
  assert.equal(proposal.before.column, "tree_path")
  assert.equal(proposal.after.column, "full_path")

  const other = "35c5bd95-1f86-475f-88b6-d0e0bb3166cc"
  writeFileSync(file, source.replace(path.id, other))
  const replaced = compare(copy, baseline, plan(copy))
  assert.equal(replaced.migration.structureChanged, true)
  assert.equal(replaced.migration.proposals.length, 2)
  for (const step of replaced.migration.proposals) {
    const id = replaced.changes[step.changeIndex].id
    assert.equal(step.kind, "sameNameReplacement")
    assert.deepEqual(new Set([id, step.conflictingId]), new Set([path.id, other]))
    assert.equal(step.requiresRule, true)
  }
  assert.ok(replaced.migration.blockers.includes("manualResolutionRequired"))

  writeFileSync(file, source.replace("maxLength: 512", "maxLength: 256"))
  const { migration } = compare(copy, baseline, plan(copy))
  assert.equal(migration.proposals[0].kind, "constraintTightened")
  assert.ok(migration.unsupported.includes("decimalDataPreflight"))
})

function testEvidence(copy, baseline) {
  const { previousStructureDigest } = compare(copy, baseline, baseline).migration
  // 仅验证输入合同的对照样本，不作为实际部署或存量核对记录。
  const targetDigest = "a".repeat(64)
  return {
    dataState: "present",
    targetDigest,
    ledger: {
      releaseId: "test-only", targetDigest, buildId: baseline.buildId,
      structureDigest: previousStructureDigest, migrationDigest: "b".repeat(64),
    },
    verification: {
      verificationId: "test-only", buildId: baseline.buildId, targetDigest,
      checkedAt: "test-only", snapshot: "test-only", blockedOperations: [],
      models: baseline.models.map(model => ({
        modelId: model.id, table: model.table,
        fields: Object.fromEntries(model.fields.map(field => [field.id, field.column])),
        newWritesProtected: true, existingRowsValidated: true, differences: [],
      })),
    },
  }
}

test("账本与快照须分别匹配上版结构、目标库和已选范围", t => {
  const copy = copyProject(t)
  const baseline = plan(copy)
  const evidence = testEvidence(copy, baseline)
  assert.equal(compare(copy, baseline, baseline, evidence).migration.status, "reviewRequired")
  evidence.ledger.structureDigest = "c".repeat(64)
  evidence.verification.targetDigest = "d".repeat(64)
  evidence.verification.models.pop()
  const { migration } = compare(copy, baseline, baseline, evidence)
  assert.equal(migration.status, "blocked")
  assert.deepEqual(migration.blockers, ["ledgerMismatch", "verificationMismatch", "protectionUnconfirmed"])
})

test("重读计划时按实际提供方核对更新批界、原项守卫和分组限量", t => {
  const copy = copyProject(t)
  const main = plan(sample)
  const services = plan(join(sample, "apps/services"))
  function reject(baseline, kind, edit, reason) {
    const next = structuredClone(baseline)
    const op = next.operations.find(o => o.action.kind === kind)
    const span = edit(op.action)
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    const result = diff(copy, baseline, next)
    assert.equal(result.status, 2)
    assert.match(result.stderr, reason)
    assert.ok(result.stderr.includes(`${span.file} [${span.start},${span.end})`), result.stderr)
  }
  for (const baseline of [main, services]) {
    assert.deepEqual(changes(copy, baseline, baseline), [])
    reject(baseline, "command", c => { c.maxItems = 101; return c.span }, /1 至 100/)
    reject(baseline, "command", c => { c.minItems = 0; return c.span }, /1 至 100/)
    reject(baseline, "command", c => { c.version.field = "quantity"; return c.version.span }, /主键和旧版本/)
    reject(baseline, "command", c => { c.set[1].input = c.set[0].input; return c.set[1].span }, /一一对应/)
  }
  for (const limit of [0, 101]) {
    reject(main, "groupedQuery", q => { q.preview.limit = limit; return q.preview.span }, /预览上限/)
  }
  reject(main, "groupedQuery", q => { q.page.maxPageSize = 101; return q.page.span }, /页长/)
})

test("分组查询按永久身份比较筛选值，单独移动源码不会产生合同变化", t => {
  const copy = copyProject(t)
  const file = join(copy, "modules/inventory/api/web/group/list.ts")
  const baseline = plan(copy)
  const group = baseline.operations.find(op => op.name === "groupWebList")
  const changed = readFileSync(file, "utf8").replace("item.quantity > 0", "item.quantity > 7")
  writeFileSync(file, changed)
  const updated = plan(copy)
  const { changes: delta, migration } = compare(copy, baseline, updated)
  assert.equal(migration.structureChanged, false)
  assert.equal(migration.previousStructureDigest, migration.targetStructureDigest)
  assert.deepEqual(migration.proposals, [])
  assert.equal(delta.length, 1)
  assert.equal(delta[0].entity, "operation")
  assert.equal(delta[0].id, group.id)
  assert.deepEqual(delta[0].operationIds, [group.id])
  assert.equal(delta[0].aspect, "filter")
  assert.equal(delta[0].before[1].value, 0)
  assert.equal(delta[0].after[1].value, 7)

  writeFileSync(file, "\n\n" + changed)
  const moved = plan(copy)
  assert.notEqual(moved.buildId, updated.buildId)
  assert.equal(moved.operations.find(op => op.id === group.id).span.start, group.span.start + 2)
  assert.deepEqual(changes(copy, updated, moved), [])
})

test("具名筛选按单次调用核对原列与各项位置，独立条件组可以复用同一函数", t => {
  const copy = copyProject(t, ["apps/exists", "apps/totals"])
  const baseline = plan(copy)
  const exists = plan(join(copy, "apps/exists"))
  const totals = plan(join(copy, "apps/totals"))
  for (const [input, terms] of [
    [baseline, p => p.operations.find(op => op.action.kind === "groupedQuery").action.conditions],
    [totals, p => p.operations[0].action.conditions],
    [exists, p => p.operations[0].action.exists[0].conditions],
  ]) {
    for (const edit of [
      c => { c[1].span = c[0].span },
      c => { c[1].field.span = c[0].field.span },
      c => { c[1].span = c[1].field.span },
      c => { c[1].field.span.file = c[1].span.file = "other.ts" },
      c => c.reverse(),
    ]) {
      const next = structuredClone(input)
      edit(terms(next))
      next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
      const result = diff(copy, input, next)
      assert.equal(result.status, 2)
      assert.match(result.stderr, /位置不一致/)
    }
  }
  const root = join(copy, "modules/inventory/api/web/group")
  const file = join(root, "list.ts")
  const source = readFileSync(file, "utf8")
  const predicate = source.match(/function qualifies[^}]+}/)[0]
  writeFileSync(join(root, "predicate.ts"), 'import { Item } from "../../../model/item.js"\n' +
    predicate + "\nexport { qualifies }")
  writeFileSync(file, source.replace(predicate, 'import { qualifies } from "./predicate.js"'))
  assert.deepEqual(changes(copy, baseline, plan(copy)), [])
  const split = join(root, "separate-items.ts")
  writeFileSync(split, readFileSync(split, "utf8").replace(", hasQuantity)", ", isEnabled)")
    .replace(/function hasQuantity[^}]+}/, ""))
  const repeated = plan(join(copy, "apps/exists"))
  const [first, second] = repeated.operations[1].action.exists
  assert.deepEqual(first.conditions, second.conditions)
  assert.deepEqual(changes(copy, repeated, repeated), [])
})

test("分组查询的额外错误码不能冒用框架状态，源码诊断指向原字面量，重读计划同样拒绝", async t => {
  const copy = copyProject(t)
  const file = "modules/inventory/api/web/group/list.ts"
  const path = join(copy, file)
  const original = readFileSync(path, "utf8")
  const baseline = plan(copy)
  const group = p => p.operations.find(op => op.action.kind === "groupedQuery").action
  assert.equal(group(baseline).missingError, "INCOMPLETE_GROUP")
  await using session = new Compiler({ tsconfig: join(copy, "tsconfig.json"), entry: "src/main.ts" })
  for (const code of ["bad_case", "COMMIT_UNKNOWN", "FORBIDDEN", "A".repeat(64)]) {
    const text = original.replaceAll("INCOMPLETE_GROUP", code)
    const { diagnostics } = await session.analyze({ revision: code, edits: [{ file, text }] })
    const start = text.indexOf(`"${code}"`)
    assert.equal(diagnostics[0].code, "NUI2001")
    assert.deepEqual(diagnostics[0].span, { file, start, end: start + code.length + 2 })
  }
  const reserved = original.replaceAll("INCOMPLETE_GROUP", "COMMIT_UNKNOWN")
  writeFileSync(path, reserved)
  const [error] = failure(copy, "source").diagnostics
  assert.equal(error.span.start, reserved.indexOf('"COMMIT_UNKNOWN"'))
  assert.match(error.message, /框架错误码/)
  const duplicate = original.replace('["INCOMPLETE_GROUP"]', '["INCOMPLETE_GROUP", "INCOMPLETE_GROUP"]')
  writeFileSync(path, duplicate)
  const [second] = failure(copy, "source").diagnostics
  assert.equal(second.span.start, duplicate.indexOf('"INCOMPLETE_GROUP"]'))
  assert.match(second.message, /重复/)
  const different = original.replace('api.fail("INCOMPLETE_GROUP")', 'api.fail("OTHER")')
  writeFileSync(path, different)
  const [mismatch] = failure(copy, "source").diagnostics
  assert.equal(mismatch.span.start, different.indexOf('"OTHER"'))

  const valid = "A".repeat(63)
  writeFileSync(path, original.replaceAll("INCOMPLETE_GROUP", valid))
  const updated = plan(copy)
  assert.deepEqual(changes(copy, baseline, updated).map(c => [c.aspect, c.after]), [["error", valid]])
  group(updated).missingError = "FORBIDDEN"
  updated.buildId = createHash("sha256").update(JSON.stringify({ ...updated, buildId: "" })).digest("hex")
  candidate(t, updated, approval(updated, [page]), /框架错误码/)
})

test("分组读取必须保留页内条件、按原键对齐并限制预览，禁止在回调里读写", async () => {
  await using session = new Compiler({ tsconfig: join(sample, "tsconfig.json"), entry: "src/main.ts" })
  const file = "modules/inventory/api/web/group/list.ts"
  const original = readFileSync(join(sample, file), "utf8")
  const discarded = "db.select(ItemTotals).from(Item).where(inPage)"
  const mutation = "Object.assign(item, { quantity: 5 })"
  const perRow = "db.select(ItemTotals).from(Item).where(inPage).groupBy(item => item.groupId).list()"
  for (const [revision, from, to, fragment, code = "NUI1001"] of [
    ["discard", "const totals =", discarded + "\n    const totals =", discarded],
    ["scope", ".where(inPage)", ".where(qualifies)", "qualifies"],
    ["mutation", "return item.enabled", mutation + "\n  return item.enabled", mutation],
    ["per-row", "const total =", perRow + "\n      const total =", "list"],
    ["lookup", "byGroup.get(group.groupId)", "byGroup.get(group.name)", "group.name"],
    ["limit", "item.groupId, previewSize)", "item.groupId, 3)", "takePer", "NUI2001"],
  ]) {
    const text = original.replace(from, to)
    const { diagnostics } = await session.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1, revision)
    const [error] = diagnostics
    assert.equal(error.code, code, error.message)
    assert.equal(error.span.file, file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, revision)
    if (revision === "per-row") {
      assert.match(error.message, /N\+1/)
      assert.equal(error.span.start, text.indexOf(perRow) + perRow.lastIndexOf("list"))
    }
  }
})

test("两个应用导入同一集合，未选用的应用只保留声明", () => {
  const enabled = plan(sample)
  const disabled = plan(join(sample, "apps/disabled"))
  assert.notEqual(enabled.assembly.application.id, disabled.assembly.application.id)
  assert.equal(enabled.assembly.groups[0].moduleId, disabled.assembly.groups[0].moduleId)
  assert.equal(enabled.assembly.groups[0].selectedAt.file, "src/main.ts")
  assert.equal(disabled.assembly.groups[0].selectedAt, null)
  assert.ok(enabled.operations.length >= 2)
  assert.deepEqual(disabled.operations, [])
  assert.deepEqual(disabled.models, [])
})

test("单行、有限主键集合与稳定排序后的限量分别核对，取一条仍是列表", t => {
  const copy = copyProject(t, ["apps/reads"])
  const project = join(copy, "apps/reads")
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/reads")))
  const [one, set, top] = baseline.operations.map(op => op.action)
  assert.deepEqual([one.bound.kind, set.bound.kind, top.bound.kind], ["one", "keySet", "limit"])
  assert.equal(one.bound.key.field, "itemId")
  assert.equal(one.resultMaxItems, null)
  assert.equal(set.bound.key.input, "ids")
  assert.deepEqual([set.bound.minItems, set.bound.maxItems], [0, 100])
  assert.deepEqual(top.orderBy.map(t => [t.field.field, t.direction]), [["quantity", "desc"], ["itemId", "asc"]])
  assert.deepEqual(top.projection.map(p => p.field.field), ["itemId", "itemName", "quantity", "version"])

  const directory = join(copy, "modules/inventory/api/web/item")
  for (const [file, from, to, fragment] of [
    ["get.ts", "row.itemId", "row.groupId", "row.groupId === input.itemId"],
    ["by-ids.ts", "includes(row.itemId)", "includes(row.groupId)", "input.ids.includes(row.groupId)"],
    ["request/by-ids.ts", "Item.fields.itemId", "Item.fields.groupId", "groupId"],
    ["top.ts", '.orderBy(row => row.itemId, "asc")', "", "orderBy"],
    ["top.ts", ".limit(10)", ".limit(101)", "101"],
    ["response/read.ts", "Field.array(ItemWebReadRow)", "Field.array(ItemWebReadRow, { maxItems: 9 })",
      "list: Field.array(ItemWebReadRow, { maxItems: 9 })"],
  ]) {
    const path = join(directory, file)
    const original = readFileSync(path, "utf8")
    const text = original.replace(from, to)
    writeFileSync(path, text)
    const [error] = failure(project, "source").diagnostics
    assert.equal(error.code, "NUI2001", error.message)
    assert.equal(resolve(project, error.span.file), path)
    assert.equal(text.slice(error.span.start, error.span.end), fragment)
    writeFileSync(path, original)
  }
  const path = join(directory, "top.ts")
  writeFileSync(path, readFileSync(path, "utf8").replace(".limit(10)", ".limit(1)"))
  const limited = plan(project)
  const result = limited.operations[2].action
  assert.equal(result.bound.kind, "limit")
  assert.equal(result.bound.limit, 1)
  assert.equal(result.result, "list")
  const delta = compare(copy, baseline, limited)
  assert.deepEqual(delta.changes.map(d => d.aspect), ["bound"])
  assert.equal(delta.migration.structureChanged, false)
})

function requiredRead(t) {
  const copy = copyProject(t, ["apps/reads"])
  const project = join(copy, "apps/reads")
  const baseline = plan(project)
  const op = baseline.operations.find(o => o.name === "itemWebRequire")
  const file = resolve(project, op.span.file)
  return { copy, project, baseline, op, file, source: readFileSync(file, "utf8") }
}

test("必须命中的单行查询保留原绑定和错误来源，只有非空性和错误码影响返回合同", t => {
  const { copy, project, baseline, op, file, source } = requiredRead(t)
  const get = baseline.operations.find(o => o.name === "itemWebGet")
  const query = op.action
  assert.equal(query.bound.kind, "one")
  assert.equal(query.bound.key.field, get.action.bound.key.field)
  assert.equal(query.resultMaxItems, null)
  assert.ok(!("onMissing" in get.action))
  const missing = query.onMissing
  assert.equal(missing.code, "ITEM_NOT_FOUND")
  const sites = [missing.responseSpan, missing.declarationSpan, missing.bindingSpan, op.execute,
    missing.testSpan, missing.failSpan, query.resultSpan]
  assert.deepEqual(sites.map(s => readFileSync(resolve(project, s.file), "utf8").slice(s.start, s.end)), [
    "item: Field.object(ItemWebReadRow)", '"ITEM_NOT_FOUND"', "item", "one",
    "item === null", 'api.fail("ITEM_NOT_FOUND")', "item",
  ])
  const required = { ...one, operationId: op.id }
  const scope = approval(baseline, [required])
  const previous = candidate(t, baseline, approval(baseline, [one]))
  assert.deepEqual(previous.operations.map(o => o.operationId), [get.id])
  const [optional] = previous.operations
  assert.equal(optional.output.kind, "nullableObject")
  assert.equal(optional.errors.length, 7)
  assert.deepEqual(candidate(t, baseline, scope).operations, [{
    ...optional, operationId: op.id, name: op.name,
    output: { ...optional.output, kind: "object" }, errors: [...optional.errors, missing.code],
  }])
  candidate(t, baseline, approval(baseline, [{ ...required, output: one.output.slice(1) }]), /item\.itemId/)
  const delivery = after => compareScopes(copy, baseline, after, scope, approval(after, [required])).changes

  const alias = source.replace("api, db", "api as sdk, db").replaceAll("api.", "sdk.")
    .replace("const item =", "const found =").replace("item === null", "found === null")
    .replace("return { item }", "return { item: found }")
  writeFileSync(file, alias)
  const moved = plan(project)
  assert.deepEqual(changes(copy, baseline, moved), [])
  assert.deepEqual(delivery(moved), [])
  candidate(t, moved, scope, /构建版本/)
  writeFileSync(file, source.replaceAll("ITEM_NOT_FOUND", "NO_MATCH"))
  const renamed = plan(project)
  const changed = changes(copy, baseline, renamed)
  assert.deepEqual(changed.map(c => [c.aspect, c.after, c.operationIds]), [["error", "NO_MATCH", [op.id]]])
  const changedError = delivery(renamed)
  assert.deepEqual(changedError.map(c => c.aspect), ["contract", "error"])
  assert.deepEqual(changedError[0].after.errors, [...optional.errors, "NO_MATCH"])
  const nullable = source.replace("Field.object(ItemWebReadRow)", "Field.object(ItemWebReadRow, { nullable: true })")
    .replace('  errors: ["ITEM_NOT_FOUND"],', "").replace('    if (item === null) return api.fail("ITEM_NOT_FOUND")', "")
  writeFileSync(file, nullable)
  const allowed = plan(project)
  const delta = compare(copy, baseline, allowed)
  assert.equal(delta.migration.structureChanged, false)
  assert.deepEqual(delta.changes.map(c => [c.aspect, c.before, c.after]),
    [["error", "ITEM_NOT_FOUND", null], ["resultNullable", false, true]])
  const relaxed = delivery(allowed)
  assert.deepEqual(relaxed.map(c => c.aspect), ["contract", "error", "resultNullable"])
  assert.deepEqual(relaxed[0].after, { ...optional, operationId: op.id, name: op.name })
})

test("单行查询严格判空，声明、失败和成功返回的错误均指向实际表达式", async t => {
  const { project, op, file, source } = requiredRead(t)
  await using editor = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  assert.deepEqual((await editor.analyze({ revision: "original" })).diagnostics, [])
  const declaration = 'errors: ["ITEM_NOT_FOUND"],'
  const fail = 'api.fail("ITEM_NOT_FOUND")'
  for (const [revision, text, fragment, reason] of [
    ["missing", source.replace(declaration, ""), "item === null", /声明未命中错误/],
    ["extra", source.replace(declaration, 'errors: ["ITEM_NOT_FOUND", "EXTRA"],'), '"EXTRA"', /追加/],
    ["reserved", source.replaceAll("ITEM_NOT_FOUND", "FORBIDDEN"), '"FORBIDDEN"', /框架错误码/],
    ["different", source.replace(fail, 'api.fail("OTHER")'), '"OTHER"', /同一错误码/],
    ["truthy", source.replace("item === null", "!item"), "!item", /=== null/],
    ["capture", source.replace("item === null", "input === null").replace("return { item }", "return { item: item! }"),
      "input", /原始绑定/],
    ["replace", source.replace("return { item }", "return { item: { ...item } }"), "{ ...item }", /原始绑定/],
    ["else", source.replace("return { item }", "else return { item }"), "return { item }", /成功时直接返回/],
    ["nullable", source.replace("ItemWebReadRow)", "ItemWebReadRow, { nullable: true })"),
      "item: Field.object(ItemWebReadRow, { nullable: true })", /非空对象/],
  ]) {
    const { diagnostics } = await editor.analyze({ revision, edits: [{ file: op.span.file, text }] })
    const [error] = diagnostics
    assert.match(error.message, reason, revision)
    assert.equal(error.span.file, op.span.file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, revision)
    if (revision === "different" || revision === "reserved") {
      writeFileSync(file, text)
      const [formal] = failure(project, "source").diagnostics
      assert.deepEqual([formal.code, formal.span], [error.code, error.span])
    }
  }
})

test("单行错误只属于本次根操作，重算摘要也不能借用其他分支、位置或键", t => {
  const { copy, baseline, op } = requiredRead(t)
  for (const [edit, reason] of [
    [q => { q.onMissing.code = "FORBIDDEN" }, /框架错误码/],
    [q => { q.onMissing.testSpan = q.onMissing.failSpan }, /判空/],
    [q => { q.onMissing.declarationSpan = op.execute }, /判空/],
    [q => { q.onMissing.responseSpan = q.resultSpan }, /判空/],
    [q => { q.bound.key.field = "groupId" }, /完整主键/],
    [q => { q.bound.key.inputSpan = q.onMissing.bindingSpan }, /判空/],
    [q => { q.resultMaxItems = 1 }, /判空/],
    [(q, p) => { p.operations[0].action.onMissing = q.onMissing }, /判空/],
    [(q, p) => { p.operations[1].action.onMissing = q.onMissing }, /主键/],
    [(q, p) => { p.operations.find(o => o.id === op.id).id = one.operationId }, /原操作声明/],
  ]) {
    const next = structuredClone(baseline)
    edit(next.operations.find(o => o.id === op.id).action, next)
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    const result = diff(copy, baseline, next)
    assert.equal(result.status, 2, result.stderr)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, reason)
  }
})

test("独立写入入口按原项绑定父键、子项和可选列，删除同时核对键与版本", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/writes")))
  assert.deepEqual(baseline.operations.map(op => op.action.kind), ["create", "delete", "variantCommand"])
  const [create, deletion] = baseline.operations.map(op => op.action)
  assert.equal(create.parent.key, "groupId")
  assert.equal(create.foreignKey.field, "groupId")
  assert.equal(create.maxTotalItems, 100)
  assert.equal(create.child.minItems, 0)
  assert.deepEqual(create.child.values.map(v => [v.input, v.field, v.optional]), [
    ["name", "itemName", false], ["quantity", "quantity", false],
    ["enabled", "enabled", true], ["memo", "memo", true],
    ["adjustment", "adjustment", true], ["reviewed", "reviewed", true],
  ])
  assert.deepEqual([deletion.key.field, deletion.version.field], ["itemId", "version"])

  const directory = join(copy, "modules/inventory/api/web")
  const createFile = join(directory, "group/create.ts")
  const source = readFileSync(createFile, "utf8")
  const alias = source.replace("({ item, key })", "({ item, key: assigned })")
    .replace("groupId: key.groupId", "groupId: assigned.groupId")
  writeFileSync(createFile, alias)
  assert.deepEqual(changes(copy, baseline, plan(project)), [])
  writeFileSync(createFile, alias.replace('"/" + key.', '"/root/" + key.'))
  const delta = changes(copy, baseline, plan(project))
  assert.deepEqual(delta.map(d => d.aspect), ["path"])
  assert.equal(delta[0].after.prefix, "/root/")

  for (const [text, code, fragment] of [
    [source.replace("groupId: key.groupId", "groupId: item.name"), "NUI1001", "item"],
    [source.replace(", child }", ", child: { ...child } }"), "NUI1001", "{ ...child }"],
    [source.replace("groupName: item.name", "treePath: item.name").replace('treePath: "/"', 'groupName: "/"'),
      "NUI2001", "item.name"],
  ]) {
    writeFileSync(createFile, text)
    const [error] = failure(project, "source").diagnostics
    assert.equal(error.code, code, error.message)
    assert.equal(resolve(project, error.span.file), createFile)
    assert.equal(text.slice(error.span.start, error.span.end), fragment)
  }
  writeFileSync(createFile, source)
  const remove = join(directory, "item/delete.ts")
  const deleteSource = readFileSync(remove, "utf8")
  writeFileSync(remove, deleteSource.replace("=== item.version", "=== item.version && row.enabled === true"))
  assert.match(failure(project, "source").diagnostics[0].message, /删除只支持行键与旧版本/)
  const repeated = deleteSource.replace("row.version === item.version", "row.itemId === item.itemId")
  writeFileSync(remove, repeated)
  const [error] = failure(project, "source").diagnostics
  assert.equal(error.code, "NUI2001")
  assert.equal(resolve(project, error.span.file), remove)
  assert.equal(error.span.start, repeated.lastIndexOf("row.itemId"))
})

test("创建按原父项交付生成键，更新保留原键筛选、排序与读回终点，只确认的操作没有结果", () => {
  const writes = join(sample, "apps/writes")
  const [create, remove, adjust] = plan(writes).operations.map(op => op.action)
  const fragment = (root, span) => readFileSync(resolve(root, span.file), "utf8").slice(span.start, span.end)
  const groups = create.result
  assert.deepEqual([groups.name, groups.maxItems], ["groups", 100])
  assert.equal(fragment(writes, groups.span), "groups: Field.array(CreatedGroup)")
  assert.equal(fragment(writes, groups.returnSpan), "parents.map(({ key }) => key)")
  assert.deepEqual(groups.projection.map(p => [p.name, p.field.model, p.field.field, fragment(writes, p.field.span)]),
    [["groupId", "Group", "groupId", "groupId"]])
  assert.ok(!("result" in create.sites) && !("orderBy" in groups) && !("readBack" in groups))
  assert.ok(!("result" in remove) && adjust.branches.every(b => !("result" in b.command)))
  assert.ok(!("result" in plan(sample).operations.find(op => op.name === "itemWebUpdate").action))

  const decimals = join(sample, "apps/decimals")
  const update = plan(decimals).operations.find(op => op.name === "decimalSampleWebUpdate")
  const { result, key } = update.action
  const text = span => fragment(decimals, span)
  assert.deepEqual([result.name, result.maxItems], ["list", 100])
  assert.equal(text(result.span), "list: Field.array(UpdatedSample)")
  assert.equal(text(result.returnSpan), "list")
  assert.deepEqual(result.projection.map(p => [p.name, p.field.model, text(p.field.span), text(p.span)]), [
    ["sampleId", "DecimalSample", "sampleId", "sampleId: DecimalSample.fields.sampleId"],
    ["version", "DecimalSample", "version", "version: DecimalSample.fields.version"],
  ])
  assert.deepEqual([result.orderBy.field.field, result.orderBy.direction], [key.field, "asc"])
  const { inputKeySpan, keySpan, execute } = result.readBack
  assert.deepEqual([inputKeySpan, keySpan, execute].map(text), ["item.sampleId", "row.sampleId", "list"])
  assert.ok(update.execute.end < inputKeySpan.start && keySpan.end < result.orderBy.field.span.start)
})

test("创建结果只接受同名生成键，输出容量须覆盖全部父项", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const before = plan(project)
  const result = before.operations.find(op => op.name === "groupWebCreate").action.result
  const file = resolve(project, result.span.file)
  const text = readFileSync(file, "utf8").replace("Field.array(CreatedGroup)", "Field.array(CreatedGroup, { maxItems: 1 })")
  writeFileSync(file, text)
  const [error] = failure(project, "source").diagnostics
  assert.equal(error.code, "NUI2001")
  assert.equal(text.slice(error.span.start, error.span.end), "groups: Field.array(CreatedGroup, { maxItems: 1 })")
  result.projection[0].name = "otherId"
  before.buildId = createHash("sha256").update(JSON.stringify({ ...before, buildId: "" })).digest("hex")
  const rejected = diff(copy, before, before)
  assert.equal(rejected.status, 2)
  assert.match(rejected.stderr, /保留原主键名/)
})

test("命令结果比较按公开名、实际投影和容量核对，位置变化不影响合同或数据库", t => {
  const copy = copyProject(t, ["apps/decimals"])
  const project = join(copy, "apps/decimals")
  const file = join(copy, "modules/inventory/api/web/decimal-sample/update.ts")
  const request = join(copy, "modules/inventory/api/web/decimal-sample/request/update.ts")
  const source = readFileSync(file, "utf8")
  writeFileSync(request, readFileSync(request, "utf8").replace("maxItems: 100", "maxItems: 10"))
  const baseline = plan(project)
  const op = baseline.operations.find(o => o.action.kind === "command")
  const query = text => {
    writeFileSync(file, text)
    const report = compare(copy, baseline, plan(project))
    assert.equal(report.migration.structureChanged, false)
    return report.changes
  }
  assert.deepEqual(query(source.replace("const ids", "/* 🚩 */ const ids")), [])
  const [alias] = query(source.replace("sampleId: DecimalSample.fields", "id: DecimalSample.fields")
    .replace("list: Field.array", "rows: Field.array").replace("return { list }", "return { rows: list }"))
  assert.deepEqual([alias.id, alias.aspect, alias.operationIds], [op.id, "output", [op.id]])
  assert.deepEqual(alias.after.projection.map(p => p.name), ["id", "version"])
  assert.deepEqual(alias.after.projection[0].source, alias.before.projection[0].source)
  assert.equal(alias.after.name, "rows")
  assert.deepEqual(alias.after.order, [{ direction: "asc", source: alias.after.projection[0].source }])
  const [capacity] = query(source.replace("Field.array(UpdatedSample)", "Field.array(UpdatedSample, { maxItems: 10 })"))
  assert.deepEqual([capacity.aspect, capacity.before.maxItems, capacity.after.maxItems], ["output", 100, 10])
  const confirm = source.slice(0, source.indexOf("    const ids")).replace("  response: DecimalSampleWebUpdateResponse,\n", "")
  const [removed] = query(confirm + "  }\n})\n")
  assert.deepEqual([removed.aspect, removed.after], ["output", null])

  // 即便重新计算摘要，写入守卫的位置也不能冒充实际读回。
  op.action.result.readBack.inputKeySpan = op.action.key.inputSpan
  baseline.buildId = createHash("sha256").update(JSON.stringify({ ...baseline, buildId: "" })).digest("hex")
  const rejected = diff(copy, baseline, baseline)
  assert.equal(rejected.status, 2)
  assert.match(rejected.stderr, /依次定位/)
})

test("命令结果在错列、额外筛选、替换原项、丢失版本和容量不足时定位到原行", async t => {
  const project = join(sample, "apps/decimals")
  const file = "../../modules/inventory/api/web/decimal-sample/update.ts"
  const source = readFileSync(resolve(project, file), "utf8")
  await using editor = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  assert.deepEqual((await editor.analyze({ revision: "initial" })).diagnostics, [])
  for (const [from, to, code, fragment] of [
    ["input.items.map", "input.items.slice(1).map", "NUI1001", "input.items.slice(1)"],
    ["ids.includes(row.sampleId)", "ids.includes(row.sampleId) && row.version > 0n",
      "NUI1001", "ids.includes(row.sampleId) && row.version > 0n"],
    ["row => row.sampleId", "row => row.version", "NUI2001", "row.version"],
    ['"asc"', '"desc"', "NUI2001", "orderBy"],
    ["version: DecimalSample.fields.version", "version: DecimalSample.fields.sampleId", "NUI2001", "sampleId"],
    [",\n  version: DecimalSample.fields.version", "", "NUI2001", "list: Field.array(UpdatedSample)"],
    ["Field.array(UpdatedSample)", "Field.array(UpdatedSample, { maxItems: 99 })",
      "NUI2001", "list: Field.array(UpdatedSample, { maxItems: 99 })"],
    ["return { list }", "return { list, extra: true }", "NUI1001", "{ list, extra: true }"],
    ["execute(input)", 'recovery: "receipt", execute(input)', "NUI1001", '"receipt"'],
  ]) {
    const text = source.replace(from, to)
    const { diagnostics } = await editor.analyze({ revision: from, edits: [{ file, text }] })
    const [error] = diagnostics
    assert.equal(error?.code, code, JSON.stringify(diagnostics))
    assert.equal(error.span.file, file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, error.message)
  }
  const wrong = 'import { Group } from "../../../model/group.js"\n' + source.replace("DecimalSample.fields.version", "Group.fields.version")
  const [wrongField] = (await editor.analyze({ revision: "other-model", edits: [{ file, text: wrong }] })).diagnostics
  assert.equal(wrongField.code, "NUI2001", wrongField.message)
  assert.equal(wrong.slice(wrongField.span.start, wrongField.span.end), "version")
  assert.deepEqual((await editor.analyze({ revision: "fixed", edits: [{ file, text: source }] })).diagnostics, [])
})

test("互斥命令保留判别位置、每支来源与单次集合更新，不能单独交付分支", t => {
  const project = join(sample, "apps/writes")
  const writes = plan(project)
  const op = writes.operations.find(o => o.name === "itemWebAdjust")
  const action = op.action
  const fragment = span => readFileSync(resolve(project, span.file), "utf8").slice(span.start, span.end)
  assert.equal(fragment(op.execute), 'input.source.sourceType === "quantity"')
  assert.deepEqual([action.source, action.tag], ["source", "sourceType"])
  assert.ok(fragment(action.span).startsWith('Field.variant("sourceType", {'))
  assert.equal(fragment(action.tagSpan), '"sourceType"')
  assert.deepEqual(action.branches.map(b => b.name), ["quantity", "memo"])
  for (const { name, span, execute, command } of action.branches) {
    assert.equal(fragment(span), name)
    assert.equal(fragment(execute), "execute")
    assert.equal(fragment(command.span), "input.source.items")
    assert.deepEqual([command.model, command.items, command.minItems, command.maxItems], ["Item", "items", 1, 100])
    assert.deepEqual(command.set.map(a => [a.field, a.input, fragment(a.inputSpan)]), [[name, name, "item." + name]])
    assert.deepEqual([command.key, command.version].map(a => fragment(a.span)),
      ["row.itemId === item.itemId", "row.version === item.version"])
    assert.equal(command.recovery, null)
  }
  candidate(t, writes, approval(writes, [{ operationId: op.id, input: [], output: [] }]), /显式指定/)
  candidate(t, writes, approval(writes, [{ ...itemChange, operationId: op.id }]), /判别字段/)
})

test("重读删除和互斥更新时核对本模型守卫、分支声明和显式回执状态", t => {
  const copy = copyProject(t, ["apps/writes"])
  const source = plan(join(copy, "apps/writes"))
  for (const [edit, reason] of [
    [d => { d.key.field = "groupId" }, /主键和旧版本/],
    [d => { d.version.input = d.key.input }, /共用一个输入/],
    [d => { d.maxItems = 101 }, /1 至 100/],
    [(d, v, batch, root) => { root.moduleId = source.assembly.project.id }, /本模块/],
    [(d, v) => { v.tagSpan = v.branches[0].execute }, /同一互斥声明/],
    [(d, v, batch) => { batch.set[0].field = "version" }, /禁止写入/],
    [(d, v, batch) => { batch.set[0].input = batch.key.input }, /独立的原项输入/],
    [(d, v, batch) => { batch.recovery = "receipt" }, /回执/],
    [(d, v, batch) => { batch.recovery = true }, /boolean/],
    [(d, v, batch) => { delete batch.recovery }, /missing field .recovery/],
  ]) {
    const changed = structuredClone(source)
    const [, deletion, { action: variant }] = changed.operations
    edit(deletion.action, variant, variant.branches[1].command, deletion)
    changed.buildId = createHash("sha256").update(JSON.stringify({ ...changed, buildId: "" })).digest("hex")
    const result = diff(copy, source, changed)
    assert.equal(result.status, 2, result.stderr)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, reason)
  }
})

test("互斥命令按实际分支键比较，换序不改语义，局部限制只影响对应一支", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const baseline = plan(project)
  const op = baseline.operations.find(o => o.action.kind === "variantCommand")
  const approved = approval(baseline, [itemAdjust])
  const delivery = (after, selection = itemAdjust) =>
    compareScopes(copy, baseline, after, approved, approval(after, [selection])).changes
  const request = resolve(project, op.action.span.file)
  const command = resolve(project, op.execute.file)
  const contract = readFileSync(request, "utf8")
  const body = readFileSync(command, "utf8")
  const reversed = contract.replace("quantity: QuantitySource,\n    memo: MemoSource", "memo: MemoSource,\n    quantity: QuantitySource")
  assert.notEqual(reversed, contract)
  writeFileSync(request, reversed)
  const redeclared = plan(project)
  assert.deepEqual(redeclared.operations.at(-1).action.branches.map(b => b.name), ["quantity", "memo"])
  assert.deepEqual(changes(copy, baseline, redeclared), [])

  const first = body.indexOf("      db.update")
  const separator = "    } else {\n"
  const end = body.lastIndexOf("    }\n")
  const [quantity, memo] = body.slice(first, end).split(separator)
  writeFileSync(command, body.slice(0, first).replace('"quantity"', '"memo"') + memo + separator + quantity + body.slice(end))
  const inverted = plan(project)
  assert.deepEqual(inverted.operations.at(-1).action.branches.map(b => b.name), ["memo", "quantity"])
  assert.deepEqual(changes(copy, baseline, inverted), [])
  assert.deepEqual(delivery(inverted), [])

  writeFileSync(request, contract.replace("memo: Item.fields.memo", "memo: Item.fields.memo.with({ maxLength: 40 })"))
  const shorter = plan(project)
  const changed = changes(copy, baseline, shorter)
  assert.deepEqual(changed.map(c => [c.id, c.aspect, c.operationIds]), [[op.id, "branches", [op.id]]])
  const { before, after } = changed[0]
  assert.deepEqual(after.quantity, before.quantity)
  const input = before.memo.inputConstraints["source.items.memo"]
  assert.deepEqual(before.memo.input.required, ["itemId", "version", "memo"])
  assert.deepEqual([input.optional, input.nullable, input.maxLength], [false, true, 200])
  assert.deepEqual(after.memo.inputConstraints["source.items.memo"], { ...input, maxLength: 40 })
  const narrowed = delivery(shorter)
  assert.deepEqual(narrowed.map(c => c.aspect), ["branches", "contract"])
  assert.deepEqual(narrowed[0], changed[0])
  assert.equal(narrowed[1].after.input.branches.find(b => b.name === "memo").input.fields[2].maxLength, 40)

  writeFileSync(request, contract.replace("sourceType", "selection"))
  writeFileSync(command, body.replace("sourceType", "selection"))
  const renamed = plan(project)
  assert.deepEqual(changes(copy, baseline, renamed).map(c => [c.aspect, c.after]), [["tag", "selection"]])
  assert.deepEqual(delivery(renamed, { ...itemAdjust, input: ["source.selection"] }).map(c => c.aspect), ["contract", "tag"])

  writeFileSync(request, contract.replace("source: Field.variant", "choice: Field.variant"))
  writeFileSync(command, body.replaceAll("input.source.", "input.choice."))
  const moved = delivery(plan(project), {
    ...itemAdjust, input: ["choice.sourceType"],
    branches: itemAdjust.branches.map(({ name, input }) => ({
      name, input: input.map(path => path.replace("source.", "choice.")),
    })),
  })
  assert.deepEqual(moved.map(c => c.aspect), ["branches", "contract", "source"])
  assert.equal(moved[0].after.memo.inputConstraints["choice.items.memo"].nullable, true)

  // 输入路径和分支名都没变，仍须发现真正更新的目标列改变。
  writeFileSync(request, contract.replace("Item.fields.memo", "Item.fields.itemName"))
  writeFileSync(command, body.replace("memo: item.memo", "itemName: item.memo"))
  const [retargeted] = changes(copy, baseline, plan(project))
  const item = baseline.models.find(m => m.name === "Item")
  const nameId = item.fields.find(f => f.name === "itemName").id
  assert.deepEqual(retargeted.after.memo.write, [{ fieldId: nameId, input: "memo" }])
  assert.deepEqual(retargeted.after.quantity, retargeted.before.quantity)

  // 不能让伪造的重复声明键在按键比较时覆盖另一支。
  const duplicate = structuredClone(baseline)
  const [a, b] = duplicate.operations.at(-1).action.branches
  b.name = a.name
  duplicate.buildId = createHash("sha256").update(JSON.stringify({ ...duplicate, buildId: "" })).digest("hex")
  const rejected = diff(copy, baseline, duplicate)
  assert.equal(rejected.status, 2)
  assert.match(rejected.stderr, /不同的声明键/)
})

test("互斥命令拒绝不完整的判别、副作用、错源与可省略的分支赋值，定位实际声明或用法", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const op = plan(project).operations.find(o => o.action.kind === "variantCommand")
  const request = resolve(project, op.action.span.file)
  const command = resolve(project, op.execute.file)
  const body = readFileSync(command, "utf8")
  const contract = readFileSync(request, "utf8")
  const test = 'input.source.sourceType === "quantity"'
  const first = body.slice(body.indexOf("      db.update"), body.indexOf("    } else {"))
  for (const [file, text, code, fragment] of [
    [command, body.replace('"quantity"', '"missing"'), "TS2367", test.replace('"quantity"', '"missing"')],
    [command, body.replace("item.quantity", "item.memo"), "TS2339", "memo"],
    [command, body.replace(test, test.replace("===", "==")), "NUI1001", test.replace("===", "==")],
    [command, body.slice(0, body.indexOf(" else {")) + "\n  }\n})", "NUI1001", test],
    [command, body.replace(first, first + first), "NUI1001", first.trim()],
    [command, body.replace("    } else {", "      console.log(input)\n    } else {"),
      "NUI1001", "console.log(input)"],
    [command, body.replace("execute(input)", 'recovery: "receipt", execute(input)'), "NUI1001", '"receipt"'],
    [command, body.replace("item.quantity", "item.quantity + 1"), "NUI1001", "item.quantity + 1"],
    [command, body.replace("row.version === item.version", "row.itemId === item.itemId"),
      "NUI2001", "row.itemId === item.itemId"],
    [command, body.replace("=== item.version", "=== item.version && row.enabled === false"),
      "NUI2001", "row.enabled === false"],
    [request, contract.replace("Item.fields.memo", "Item.fields.memo.optional()"),
      "NUI2001", "memo: Item.fields.memo.optional()"],
    [request, contract.replace("Item.fields.memo", "Item.fields.itemName"), "NUI2001", "item.memo"],
    [request, contract.replace("memo: Item.fields.memo", "memo: Item.fields.memo, enabled: Item.fields.enabled"),
      "NUI2001", "enabled: Item.fields.enabled"],
  ]) {
    const original = readFileSync(file, "utf8")
    assert.notEqual(original, text)
    writeFileSync(file, text)
    const { diagnostics } = failure(project, "source")
    const error = diagnostics.find(d => d.code === code)
    assert.ok(error, JSON.stringify(diagnostics))
    const { file: source, start, end } = error.span
    assert.equal(readFileSync(resolve(project, source), "utf8").slice(start, end), fragment, error.message)
    writeFileSync(file, original)
  }
})

test("机器诊断明确区分工具故障、配置错误和多条源文件错误，按 UTF-16 定位并说明截断", t => {
  const copy = copyProject(t)
  const success = compile(copy, ["--diagnostics=json"])
  assert.equal(success.status, 0, success.stderr)
  assert.equal(success.stderr, "")
  assert.deepEqual(JSON.parse(success.stdout), plan(copy))
  const tool = failure(copy, "tool", { ...process.env, PATH: join(copy, "no-node") })
  assert.equal(tool.diagnostics[0].span, null)
  const config = failure(join(copy, "missing"), "configuration")
  assert.equal(config.diagnostics[0].span, null)

  const file = join(copy, "src/main.ts")
  const text = readFileSync(file, "utf8") + Array.from({ length: 34 }, (_, i) =>
    "\n/*🚩*/ const field" + i + ": number = 'text'").join("")
  writeFileSync(file, text)
  const report = failure(copy, "source")
  assert.equal(report.diagnostics.length, 32)
  assert.equal(report.truncated, true)
  assert.equal(report.omitted, 2)
  for (const [i, { code, span }] of report.diagnostics.entries()) {
    assert.equal(code, "TS2322")
    assert.equal(span.file, "src/main.ts")
    assert.equal(text.slice(span.start, span.end), "field" + i)
  }
})

test("编写时对内存草稿执行与正式编译一致的语义检查，修复后撤下诊断", async t => {
  const copy = copyProject(t)
  await using session = new Compiler({ tsconfig: join(sample, "tsconfig.json"), entry: "src/main.ts" })
  const file = "modules/inventory/api/web/item/update.ts"
  const original = readFileSync(join(sample, file), "utf8")
  const guard = "row.version === item.version"
  for (const [revision, replacement, code, fragment] of [
    ["capture", "row.version === row.version", "NUI1001", "row"],
    ["duplicate", "row.itemId === item.itemId", "NUI2001", "row.itemId === item.itemId"],
  ]) {
    const text = original.replace(guard, replacement)
    const { diagnostics } = await session.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1)
    const [error] = diagnostics
    assert.equal(error.code, code)
    assert.equal(error.span.file, file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment)
    writeFileSync(join(copy, file), text)
    const report = failure(copy, "source")
    assert.deepEqual(report.diagnostics, diagnostics)
    assert.equal(report.truncated, false)
    assert.equal(report.omitted, 0)
  }
  const repaired = await session.analyze({ revision: "repaired", edits: [{ file, text: original }] })
  assert.deepEqual(repaired.diagnostics, [])
})

function serviceProject(t) {
  const copy = copyProject(t, ["apps/services", "modules/reader"])
  symlinkSync(join(copy, "modules/reader"), join(copy, "node_modules/@sample/reader"), "junction")
  const project = join(copy, "apps/services")
  const caller = join(copy, "modules/reader/api/web/item/lookup.ts")
  const provider = join(copy, "modules/inventory/service/reads.ts")
  const fragment = span => readFileSync(resolve(project, span.file), "utf8").slice(span.start, span.end)
  return { copy, project, caller, provider, fragment }
}

test("沿数组回调、循环和跨包查询定位逐项读取，查询夹写仍优先", async t => {
  const { project, caller, provider, fragment } = serviceProject(t)
  const original = readFileSync(provider, "utf8")
  const root = readFileSync(caller, "utf8")
  const helper = "function byId(id: string) { return db.select(ItemLookupRow).from(Item).where(row => row.itemId === id).one() }"
  const withHelper = original.replace("/** @nowuiId", helper + "\n/** @nowuiId")
  await using session = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  assert.deepEqual((await session.analyze({ revision: "baseline" })).diagnostics, [])
  for (const [revision, statement, terminal] of [
    ["callback", "input.ids.map(byId)", "one"],
    ["loop", "for (const id of input.ids) byId(id)", "one"],
    ["service", "input.ids.map(id => lookupItems({ ids: [id] }))", "list"],
    ["write", "input.ids.map(byId)\n  db.update(Item, [])", "db.update"],
  ]) {
    const remote = revision === "service"
    const text = remote ? original : withHelper.replace("const list =", statement + "\n  const list =")
    const query = remote ? root.replace("return lookupItems", statement + "\n    return lookupItems") : root
    const { diagnostics } = await session.analyze({ revision, edits: [
      { file: "../../modules/inventory/service/reads.ts", text },
      { file: "../../modules/reader/api/web/item/lookup.ts", text: query },
    ] })
    writeFileSync(provider, text)
    writeFileSync(caller, query)
    const [error] = failure(project, "source").diagnostics
    assert.deepEqual(diagnostics, [error])
    assert.equal(fragment(error.span), terminal)
    if (revision === "write") assert.match(error.message, /间接使用/)
    else {
      assert.match(error.message, /N\+1/)
      const sites = error.related.map(site => fragment(site.span))
      assert.equal(sites[0], revision === "loop" ? statement : "input.ids.map")
      assert.ok(sites.includes("lookupItems"))
      if (!remote) assert.ok(sites.includes("byId"))
    }
  }
  writeFileSync(caller, root)
  for (const statement of [
    "input.ids.map(id => id)",
    "const local = { map(fn: typeof byId) { return fn } }; local.map(byId)",
    "input.ids.map(id => ({ one() { return id } }).one())",
  ]) {
    writeFileSync(provider, withHelper.replace("const list =", statement + "\n  const list ="))
    const [error] = failure(project, "source").diagnostics
    assert.equal(error.code, "NUI1001")
    assert.doesNotMatch(error.message, /N\+1/)
  }
})

test("跨包查询只交付根操作，转调保留真实的声明、参数来源和公开身份", t => {
  const { copy, project, caller, provider, fragment } = serviceProject(t)
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/services")))
  const queries = baseline.operations.filter(op => op.action.kind === "boundedQuery")
  assert.equal(queries.length, 1)
  const [operation] = queries
  const [call] = operation.serviceCalls
  assert.equal(operation.name, "itemWebLookup")
  assert.equal(operation.moduleId, baseline.assembly.groups[0].moduleId)
  assert.notEqual(call.moduleId, operation.moduleId)
  assert.ok(baseline.models.every(model => model.moduleId === call.moduleId))
  assert.equal(operation.action.bound.kind, "keySet")
  assert.equal(operation.action.bound.maxItems, 100)
  assert.equal(fragment(operation.action.bound.key.inputSpan), "input.ids")
  assert.equal(fragment(operation.execute), "list")

  const alias = readFileSync(caller, "utf8").replace("lookupItems }", "lookupItems as lookup }")
    .replace("lookupItems(input)", "lookup(input)")
  writeFileSync(caller, alias)
  const source = readFileSync(provider, "utf8")
  const nested = source.replace("  const list", [
    "  return readRows(input)",
    "}",
    "function readRows(keys: ItemLookupInput): ItemLookupResult {",
    "  const list",
  ].join("\n")).replace("input.ids", "keys.ids")
  writeFileSync(provider, nested)
  const forwarded = plan(project)
  const [first, second] = forwarded.operations.find(op => op.id === operation.id).serviceCalls
  assert.equal(first.serviceId, call.serviceId)
  assert.equal(second.serviceId, null)
  for (const [site, expected] of [
    [first, ["lookupItems", "lookup(input)", "input", "input"]],
    [second, ["readRows", "readRows(input)", "input", "keys"]],
  ]) {
    assert.deepEqual([site.declaration, site.call, site.argument, site.parameter].map(fragment), expected)
  }
  assert.deepEqual(changes(copy, baseline, forwarded), [])
  writeFileSync(provider, source.replace(call.serviceId, operation.id))
  const [duplicate] = failure(project, "source").diagnostics
  assert.match(duplicate.message, /已用于其他声明/)
  writeFileSync(provider, source)
  writeFileSync(caller, alias.replace("lookup(input)", "lookup({ ids: [] })"))
  const [rewritten] = failure(project, "source").diagnostics
  assert.equal(fragment(rewritten.span), "{ ids: [] }")
})

test("跨包查询经具名回调写入时定位实际 SDK 调用，并保留途经的函数", async t => {
  const { project, provider, fragment } = serviceProject(t)
  const source = readFileSync(provider, "utf8").replace("{ db,", "{ db as store,").replace("db.select", "store.select")
  const modified = source.replace("  const list", "  input.ids.forEach(touch)\n  const list") + [
    "function touch(itemId: string) {",
    "  store.update(Item, [{ itemId }])",
    "    .set(() => ({ quantity: 0 }))",
    "    .where((key, row) => row.itemId === key.itemId)",
    "    .execute()",
    "}",
  ].join("\n")
  await using session = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  const initial = await session.analyze({ revision: "base" })
  assert.deepEqual(initial.diagnostics, [])
  const file = initial.facts.declarations.find(d => d.name === "lookupItems").span.file
  await assert.rejects(session.analyze({ revision: "outside", edits: [{ file: "../../unknown.ts", text: "" }] }),
    /超出项目范围/)
  const draft = await session.analyze({ revision: "write", edits: [{ file, text: modified }] })
  const fixed = await session.analyze({ revision: "fixed", edits: [{ file, text: source }] })
  assert.deepEqual(fixed.diagnostics, [])
  writeFileSync(provider, modified)
  const [error] = failure(project, "source").diagnostics
  assert.equal(error.code, "NUI1001", error.message)
  assert.equal(fragment(error.span), "store.update")
  assert.deepEqual(error.related.map(site => fragment(site.span)), ["lookupItems", "touch"])
  assert.deepEqual(draft.diagnostics, [error])
})

test("同步服务拒绝间接借用入口专属投影和递归调用", t => {
  const { project, provider, fragment } = serviceProject(t)
  const source = readFileSync(provider, "utf8")
  const borrowed = source.slice(0, source.indexOf("class ItemLookupRow")) +
    'import { ItemWebReadRow as ItemLookupRow } from "../api/web/item/response/read.js"\n' +
    source.slice(source.indexOf("export class ItemLookupResult"))
  writeFileSync(provider, borrowed)
  const [contract] = failure(project, "source").diagnostics
  assert.match(contract.message, /入口专属/)
  assert.equal(fragment(contract.span), "ItemLookupRow")
  writeFileSync(provider, source.slice(0, source.indexOf("  const list")) + "  return lookupItems(input)\n}\n")
  const [loop] = failure(project, "source").diagnostics
  assert.match(loop.message, /递归/)
  assert.equal(fragment(loop.span), "lookupItems")
})

function candidate(t, plan, scope, rejection) {
  const directory = mkdtempSync(join(target, "candidate-"))
  t.after(() => rmSync(directory, { recursive: true }))
  const source = join(directory, "plan.json")
  const approved = join(directory, "scope.json")
  writeFileSync(source, JSON.stringify(plan))
  writeFileSync(approved, JSON.stringify(scope))
  const result = spawnSync(compiler, ["--diagnostics=json", "candidate", source, approved], {
    encoding: "utf8", timeout: 30_000,
  })
  if (rejection) {
    assert.equal(result.status, 2, result.stderr)
    assert.equal(result.stdout, "")
    const report = JSON.parse(result.stderr)
    assert.equal(report.kind, "configuration")
    assert.match(report.diagnostics[0].message, rejection)
    return
  }
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout)
  const bytes = JSON.stringify({ ...value, candidateId: "" })
  assert.equal(value.candidateId, createHash("sha256").update(bytes).digest("hex"))
  return value
}

const list = ["list.itemId", "list.name", "list.quantity", "list.version"]
const one = { operationId: "40eb8e1b-a7cb-46e9-9b43-f10c43d01aa2", input: ["itemId"],
  output: ["item.itemId", "item.name", "item.quantity", "item.version"] }
const keys = { operationId: "c2481b3b-533b-49e5-8898-113c770bc1c0", input: ["ids"], output: list }
const top = { operationId: "f01d9421-b804-40b6-9104-1f38c2a14f93", input: [], output: list }
const filtered = {
  operationId: "fb6b8d35-4e7a-4a36-afbb-a6800c494f56",
  input: ["pageIndex", "pageSize", "groupId", "enabled", "memo"], output: [...list, "total"],
}
const service = { operationId: "7fffbf0a-70f4-4a14-bc2c-80fc1e008f1a", input: ["ids"], output: list }
const itemChange = {
  operationId: "5e08e8ff-17fd-4cb1-a1aa-ea6147661c7d", kind: "command",
  input: ["items.itemId", "items.version", "items.quantity", "items.memo"], output: [],
}
const itemDelete = {
  operationId: "831288ac-c2f1-497b-9aa8-04c355282e5c", kind: "command",
  input: ["items.itemId", "items.version"], output: [],
}
const itemAdjust = {
  operationId: "ccb1a7eb-1b1d-4512-a1b7-90f196a4a5d3", kind: "command",
  input: ["source.sourceType"], output: [],
  branches: [
    { name: "quantity", input: ["source.items.itemId", "source.items.version", "source.items.quantity"] },
    { name: "memo", input: ["source.items.itemId", "source.items.version", "source.items.memo"] },
  ],
}
const decimalUpdate = {
  operationId: "a1f398cb-f679-4012-a6af-76bbdffd6371", kind: "command",
  input: ["items.sampleId", "items.version", "items.amount", "items.secondAmount", "items.currencyCode"],
  output: ["list.sampleId", "list.version"],
}

function approval(plan, operations) {
  return {
    providerApplicationId: plan.assembly.application.id,
    consumerProjectId: JSON.parse(readFileSync(join(sample, "package.json"))).nowui.id,
    target: "web", buildId: plan.buildId, operations,
  }
}

test("候选只交付本次批准的完整投影，隐藏字段来源和服务实现", t => {
  const reads = plan(join(sample, "apps/reads"))
  const scope = approval(reads, [one, keys, top])
  const all = candidate(t, reads, scope)
  assert.deepEqual(all, candidate(t, reads, { ...scope, operations: [top, keys, one] }))
  const [get, byIds, first] = all.operations
  assert.deepEqual(get.input, { kind: "uuid", name: "itemId" })
  assert.equal(get.output.kind, "nullableObject")
  assert.deepEqual(byIds.input, { kind: "uuidArray", name: "ids", minItems: 0, maxItems: 100 })
  assert.deepEqual(first.input, { kind: "none" })
  assert.equal(first.output.maxItems, 10)
  const fields = [
    { name: "itemId", kind: "uuid", nullable: false },
    { name: "name", kind: "text", nullable: false, maxLength: 80 },
    { name: "quantity", kind: "integer", nullable: false, min: 0 },
    { name: "version", kind: "version", nullable: false },
  ]
  for (const op of all.operations) assert.deepEqual(op.output.fields, fields)

  const subset = candidate(t, reads, approval(reads, [keys]))
  assert.deepEqual(subset.operations, [byIds])
  assert.notEqual(subset.candidateId, all.candidateId)
  const services = plan(join(sample, "apps/services"))
  const forwarded = candidate(t, services, approval(services, [service]))
  assert.deepEqual(forwarded.operations, [{ ...byIds, operationId: service.operationId, name: "itemWebLookup" }])
  for (const value of [subset, forwarded]) {
    assert.doesNotMatch(JSON.stringify(value), /itemWebGet|itemWebTop|itemName|lookupItems|modules\/|\.ts"|serviceId|moduleId|"model"/)
  }
})

test("候选拒绝错版本、未选操作、缺失或重复的批准路径及无独立恢复能力的命令", t => {
  const reads = plan(join(sample, "apps/reads"))
  const scope = approval(reads, [keys])
  for (const [changes, reason] of [
    [{ providerApplicationId: scope.consumerProjectId }, /应用/],
    [{ buildId: reads.revision }, /构建/],
    [{ target: "app" }, /目标/],
    [{ consumerProjectId: "" }, /消费工程/],
    [{ operations: [] }, /未提供/],
    [{ operations: [keys, keys] }, /重复/],
    [{ operations: [keys, service] }, /未选用/],
    [{ operations: [{ ...keys, input: [] }] }, /输入/],
    [{ operations: [{ ...keys, output: list.slice(1) }] }, /输出/],
    [{ operations: [{ ...keys, output: [...list, "list.name"] }] }, /重复/],
    [{ operations: [{ ...keys, output: [...list, "list.extra"] }] }, /未声明/],
  ]) candidate(t, reads, { ...scope, ...changes }, reason)
  candidate(t, { ...reads, maxRequestBytes: 1 }, scope, /buildId/)
  const writes = plan(join(sample, "apps/writes"))
  candidate(t, writes, approval(writes, [{ operationId: writes.operations[0].id, input: [], output: [] }]), /回执/)
  for (const source of [writes, plan(sample)]) {
    const op = source.operations.find(o => o.action.recovery === "receipt")
    candidate(t, source, approval(source, [{ ...itemChange, operationId: op.id }]), /回执/)
  }
})

function compareScopes(copy, before, after, scope, approved, rejection) {
  const args = ["diff"]
  for (const [name, contents] of Object.entries({ before, after, scope, approved })) {
    const path = join(copy, name + ".json")
    writeFileSync(path, JSON.stringify(contents))
    if (name === "scope") args.push("--scopes")
    args.push(path)
  }
  const result = spawnSync(compiler, args, { encoding: "utf8", timeout: 30_000 })
  if (rejection) {
    assert.equal(result.status, 2, result.stderr)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, rejection)
    return
  }
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test("交付差异区分公开类型、同形字段来源和批准范围，未交付的操作只影响构建版本", t => {
  const copy = copyProject(t, ["apps/reads"])
  const project = join(copy, "apps/reads")
  const before = plan(project)
  const scope = approval(before, [keys])
  const delivery = (after, approved = approval(after, [keys])) => compareScopes(copy, before, after, scope, approved)
  const impact = (approved, ...affectedOperationIds) => ({
    providerApplicationId: approved.providerApplicationId,
    consumerProjectId: approved.consumerProjectId,
    target: approved.target,
    affectedOperationIds,
  })
  const both = approval(before, [keys, top])
  const expanded = delivery(before, both)
  assert.equal(expanded.previousBuildId, expanded.buildId)
  assert.notEqual(expanded.previousCandidateId, expanded.candidateId)
  assert.deepEqual(expanded.changes.map(c => [c.id, c.aspect]), [[top.operationId, "presence"]])
  assert.deepEqual(expanded.previousScope, impact(scope))
  assert.deepEqual(expanded.scope, impact(both, top.operationId))
  const removed = compareScopes(copy, before, before, both, scope)
  assert.deepEqual(removed.previousScope, impact(both, top.operationId))
  assert.deepEqual(removed.scope, impact(scope))
  const otherConsumer = { ...scope, consumerProjectId: before.assembly.project.id }
  const moved = delivery(before, otherConsumer)
  assert.deepEqual(moved.changes.map(c => c.aspect), ["consumerProjectId"])
  assert.deepEqual(moved.previousScope, impact(scope, keys.operationId))
  assert.deepEqual(moved.scope, impact(otherConsumer, keys.operationId))

  const directory = join(copy, "modules/inventory")
  const first = join(directory, "api/web/item/top.ts")
  writeFileSync(first, readFileSync(first, "utf8").replace(".limit(10)", ".limit(9)"))
  const newBuild = plan(project)
  compareScopes(copy, before, newBuild, scope, scope, /构建版本/)
  const other = delivery(newBuild)
  assert.notEqual(other.previousBuildId, other.buildId)
  assert.deepEqual(other.changes, [])
  assert.deepEqual(other.previousScope, impact(scope))
  assert.deepEqual(other.scope, impact(scope))

  const model = join(directory, "model/item.ts")
  const source = readFileSync(model, "utf8")
  writeFileSync(model, source.replace("maxLength: 80", "maxLength: 40"))
  const narrowed = delivery(plan(project))
  assert.deepEqual(narrowed.changes.map(c => c.aspect), ["contract"])
  assert.equal(narrowed.changes[0].after.output.fields[1].maxLength, 40)
  assert.deepEqual(narrowed.previousScope, impact(scope, keys.operationId))
  assert.deepEqual(narrowed.scope, impact(scope, keys.operationId))
  writeFileSync(model, source.replace("7a90c4b7-f723-45c0-940c-f895a17741a2", "5e382c5c-95ac-442a-a14e-fe1df8ee21d8"))
  const replaced = delivery(plan(project))
  assert.deepEqual(replaced.changes.map(c => c.aspect), ["bound", "order", "output"])
  assert.deepEqual(replaced.previousScope, replaced.scope)
  assert.deepEqual(replaced.scope.affectedOperationIds, [keys.operationId])
  for (const change of replaced.changes) assert.deepEqual(change.operationIds, [keys.operationId])
})

test("离线命令候选区分空结果与按主键读回的列表，保留原项限制和提交未知", t => {
  function project(app, selection) {
    const source = plan(join(sample, "apps", app))
    const value = candidate(t, source, approval(source, [selection]))
    assert.equal(value.formatVersion, 1)
    assert.deepEqual(value.operations.map(op => op.operationId), [selection.operationId])
    assert.doesNotMatch(JSON.stringify(value), /serviceCalls|changeItems|fieldId|moduleId|\.ts"|\.js"|guard|readBack|grant/)
    const [op] = value.operations
    assert.equal(op.kind, "command")
    assert.equal(op.recovery, null)
    assert.deepEqual(op.errors, ["INVALID_INPUT", "LIMIT", "FORBIDDEN", "BUILD_MISMATCH", "DATABASE_UNVERIFIED",
      "OVERLOADED", "EXECUTION_FAILED", "CONFLICT", "COMMIT_UNKNOWN"])
    const { fields, ...batch } = op.input
    assert.deepEqual(batch, { kind: "batchUpdate", name: "items", minItems: 1, maxItems: 100 })
    return { fields, output: op.output }
  }
  const version = { name: "version", kind: "version", nullable: false }
  const change = project("services", itemChange)
  assert.deepEqual(change.fields, [
    { name: "itemId", kind: "uuid", nullable: false, optional: false },
    { ...version, optional: false },
    { name: "quantity", kind: "integer", nullable: false, min: 0, optional: true },
    { name: "memo", kind: "text", nullable: true, maxLength: 200, optional: true },
  ])
  assert.deepEqual(change.output, { kind: "void" })
  const update = project("decimals", decimalUpdate)
  const key = { name: "sampleId", kind: "uuid", nullable: false }
  const money = { kind: "decimal", nullable: false, precision: 18, scale: 2, currency: "currencyCode", optional: true }
  assert.deepEqual(update.fields, [
    { ...key, optional: false }, { ...version, optional: false },
    { name: "amount", ...money }, { name: "secondAmount", ...money },
    { name: "currencyCode", kind: "currency", nullable: false, optional: true },
  ])
  assert.deepEqual(update.output, { kind: "list", name: "list", maxItems: 100, fields: [key, version] })
})

test("删除只交付主键和旧版本，互斥更新按声明键逐支交付必填字段", t => {
  const source = plan(join(sample, "apps/writes"))
  const project = (...selections) => candidate(t, source, approval(source, selections))
  const value = project(itemDelete, itemAdjust)
  const [deletion, adjustment] = value.operations
  assert.deepEqual(value.operations.map(o => o.name), ["itemWebDelete", "itemWebAdjust"])
  assert.deepEqual(project(itemDelete).operations, [deletion])
  assert.deepEqual(project({ ...itemAdjust, branches: itemAdjust.branches.toReversed() }).operations, [adjustment])
  assert.doesNotMatch(JSON.stringify(value), /branchIndex|fieldId|moduleId|guard|inputSpan|groupWebCreate|\.ts"/)
  for (const op of value.operations) {
    assert.equal(op.kind, "command")
    assert.equal(op.recovery, null)
    assert.deepEqual(op.output, { kind: "void" })
    assert.deepEqual(op.errors, ["INVALID_INPUT", "LIMIT", "FORBIDDEN", "BUILD_MISMATCH", "DATABASE_UNVERIFIED",
      "OVERLOADED", "EXECUTION_FAILED", "CONFLICT", "COMMIT_UNKNOWN"])
  }
  const guards = [
    { name: "itemId", kind: "uuid", nullable: false, optional: false },
    { name: "version", kind: "version", nullable: false, optional: false },
  ]
  const batch = { name: "items", minItems: 1, maxItems: 100 }
  assert.deepEqual(deletion.input, { kind: "batchDelete", ...batch, fields: guards })
  const branch = field => ({
    name: field.name, input: { kind: "batchUpdate", ...batch, fields: [...guards, { ...field, optional: false }] },
  })
  assert.deepEqual(adjustment.input, {
    kind: "variantUpdate", name: "source", tag: "sourceType",
    branches: [
      branch({ name: "quantity", kind: "integer", nullable: false, min: 0 }),
      branch({ name: "memo", kind: "text", nullable: true, maxLength: 200 }),
    ],
  })
})

test("删除和互斥命令不能借用读取批准、路径并集或另一分支的批准", t => {
  const source = plan(join(sample, "apps/writes"))
  const [quantity, memo] = itemAdjust.branches
  for (const [selection, reason] of [
    [{ ...itemDelete, kind: undefined }, /显式指定/],
    [{ ...itemDelete, input: ["items.itemId"] }, /items.version/],
    [{ ...itemDelete, input: itemChange.input }, /未声明/],
    [{ ...itemDelete, branches: itemAdjust.branches }, /只有互斥/],
    [{ ...itemAdjust, output: ["items.version"] }, /只确认/],
    [{ ...itemAdjust, input: [...itemAdjust.input, ...quantity.input, "source.items.memo"] }, /判别字段/],
    [{ ...itemAdjust, branches: undefined }, /逐支批准/],
    [{ ...itemAdjust, branches: [quantity] }, /批准范围无效/],
    [{ ...itemAdjust, branches: [memo, memo] }, /缺少分支 quantity/],
    [{ ...itemAdjust, branches: [quantity, { ...memo, input: quantity.input }] }, /分支 memo .*source.items.memo/],
    [{ ...itemAdjust, branches: [{ ...quantity, input: [...quantity.input, "source.items.memo"] }, memo] }, /未声明/],
  ]) candidate(t, source, approval(source, [selection]), reason)
})

test("删除守卫与每支写入按永久身份比较，同形换源不改变公开值合同", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const baseline = plan(project)
  const select = plan => approval(plan, [itemDelete, itemAdjust])
  const delivery = next => compareScopes(copy, baseline, next, select(baseline), select(next)).changes
  const model = baseline.models.find(m => m.name === "Item")
  const id = name => model.fields.find(f => f.name === name).id
  const file = resolve(project, model.span.file)
  const source = readFileSync(file, "utf8")
  const replacementFieldId = "ab83b7cd-1a2b-4506-93e3-940bd9203cad"
  writeFileSync(file, source.replace(id("itemId"), replacementFieldId))
  const guards = delivery(plan(project))
  assert.deepEqual(guards.map(c => c.aspect).sort(), ["branches", "guard"])
  assert.equal(guards.find(c => c.id === itemDelete.operationId).after[0].fieldId, replacementFieldId)
  for (const branch of Object.values(guards.find(c => c.id === itemAdjust.operationId).after)) {
    assert.equal(branch.guard[0].fieldId, replacementFieldId)
  }
  writeFileSync(file, source.replace(id("memo"), replacementFieldId))
  const changed = delivery(plan(project))
  assert.deepEqual(changed.map(c => [c.id, c.aspect]), [[itemAdjust.operationId, "branches"]])
  const { before, after } = changed[0]
  assert.deepEqual(after.quantity, before.quantity)
  assert.equal(after.memo.write[0].fieldId, replacementFieldId)
  assert.equal(after.memo.inputConstraints["source.items.memo"].fieldId, replacementFieldId)
})

test("命令须明确获准，拒绝错误类型、冒用提供方、缺项和不完整的更新守卫", t => {
  const source = plan(join(sample, "apps/services"))
  for (const [selection, reason] of [
    [{ ...itemChange, kind: undefined }, /显式指定/],
    [{ ...itemChange, kind: { command: null } }, /批准范围无效/],
    [{ ...service, kind: "command" }, /命令批准/],
    [{ ...service, kind: "query" }, /批准范围无效/],
    [{ ...itemChange, input: itemChange.input.slice(1) }, /items\.itemId/],
    [{ ...itemChange, input: [...itemChange.input, "items.memo"] }, /重复/],
    [{ ...itemChange, output: ["list.itemId"] }, /只确认/],
  ]) candidate(t, source, approval(source, [selection]), reason)
  for (const [edit, reason] of [
    [(op, plan) => { plan.assembly.imports = [] }, /公开 API/],
    [(op, plan) => {
      plan.assembly.modules = plan.assembly.modules.filter(m => m.id !== op.serviceCalls[0].moduleId)
    }, /服务提供方模块/],
    [(op, plan) => {
      plan.assembly.imports.find(i => i.span.file === op.span.file).specifier = "./local.js"
    }, /直接导入/],
    [op => { delete op.serviceCalls }, /模型与实际提供方/],
    [op => { op.serviceCalls[0].moduleId = op.moduleId }, /直接导入/],
    [op => { op.action.version.field = "quantity" }, /主键和旧版本/],
    [op => { op.action.set[1].field = "quantity" }, /一一对应/],
    [op => { op.action.recovery = "receipt" }, /回执/],
  ]) {
    const changed = structuredClone(source)
    edit(changed.operations.find(o => o.id === itemChange.operationId), changed)
    changed.buildId = createHash("sha256").update(JSON.stringify({ ...changed, buildId: "" })).digest("hex")
    candidate(t, changed, approval(changed, [itemChange]), reason)
  }
  const update = plan(join(sample, "apps/decimals"))
  const partial = { ...decimalUpdate, output: ["list.sampleId"] }
  candidate(t, update, approval(update, [partial]), /list\.version/)
  const op = update.operations.find(o => o.id === decimalUpdate.operationId)
  op.action.result.orderBy.direction = "desc"
  update.buildId = createHash("sha256").update(JSON.stringify({ ...update, buildId: "" })).digest("hex")
  candidate(t, update, approval(update, [decimalUpdate]), /按主键升序/)
})

test("命令交付差异区分输入局部限制、主键守卫、写入来源与服务身份", t => {
  const { copy, project } = serviceProject(t)
  const baseline = plan(project)
  const scope = approval(baseline, [itemChange])
  const delivery = after => compareScopes(copy, baseline, after, scope, approval(after, [itemChange])).changes
  const serviceFile = join(copy, "modules/inventory/service/changes.ts")
  const original = readFileSync(serviceFile, "utf8")
  writeFileSync(serviceFile, original.replace("quantity.optional()", "quantity.with({ min: 3, max: 8 }).optional()")
    .replace("memo.optional()", "memo.with({ maxLength: 12, nullable: false }).optional()"))
  const limits = delivery(plan(project))
  assert.deepEqual(limits.map(c => c.aspect), ["contract", "inputConstraints"])
  assert.deepEqual(limits[0].after.input.fields.slice(2), [
    { name: "quantity", kind: "integer", nullable: false, optional: true, min: 3, max: 8 },
    { name: "memo", kind: "text", nullable: false, optional: true, maxLength: 12 },
  ])
  const serviceId = baseline.operations.find(o => o.id === itemChange.operationId).serviceCalls[0].serviceId
  writeFileSync(serviceFile, original.replace(serviceId, "50cf2841-0c3b-4a35-bc51-4dda63adf0d4"))
  assert.deepEqual(delivery(plan(project)).map(c => c.aspect), ["serviceCalls"])
  writeFileSync(serviceFile, original)
  const model = baseline.models.find(m => m.name === "Item")
  const file = resolve(project, model.span.file)
  const id = name => model.fields.find(f => f.name === name).id
  const source = readFileSync(file, "utf8")
  writeFileSync(file, source
    .replace(id("itemId"), "a4afded4-7117-4f1a-9522-e37537bb0a52")
    .replace(id("memo"), "53104f1a-1c66-4a40-84b6-e6e7ff30bac2"))
  const changed = delivery(plan(project))
  assert.deepEqual(changed.map(c => c.aspect), ["guard", "inputConstraints", "write"])
  assert.equal(changed[0].before[0].fieldId, id("itemId"))
  assert.equal(changed[2].before[1].fieldId, id("memo"))
})

test("更新输入保留四种日期时间的原类型，缺项与可空分别判断", t => {
  const { copy, project } = serviceProject(t)
  const file = join(copy, "modules/inventory/model/item.ts")
  const source = readFileSync(file, "utf8")
  for (const kind of ["dateOnly", "timeOnly", "localDateTime", "instant"]) {
    writeFileSync(file, source.replace("Field.text({ maxLength: 200, nullable: true, default: null })",
      `Field.${kind}({ nullable: true })`))
    const updated = plan(project)
    const [op] = candidate(t, updated, approval(updated, [itemChange])).operations
    assert.deepEqual(op.input.fields.at(-1), { name: "memo", kind, optional: true, nullable: true })
  }
})

test("金额命令的币种别名取自本行输入，换绑与读回键变化留在构建侧", t => {
  const copy = copyProject(t, ["apps/decimals"])
  const project = join(copy, "apps/decimals")
  const baseline = plan(project)
  const scope = approval(baseline, [decimalUpdate])
  const [model] = baseline.models
  const file = resolve(project, model.span.file)
  const source = readFileSync(file, "utf8")
  const id = name => model.fields.find(f => f.name === name).id
  const replacementFieldId = "4566cb78-a2ee-4386-84d6-ee6f848de106"
  const newUnit = "6639c5a1-9654-4a28-808a-97d7216069dd"
  writeFileSync(file, source.replace(id("sampleId"), replacementFieldId).replace(id("currencyCode"), newUnit))
  const revised = plan(project)
  const delta = compareScopes(copy, baseline, revised, scope, approval(revised, [decimalUpdate])).changes
  assert.deepEqual(delta.map(c => c.aspect), ["currencyChecks", "guard", "output", "write"])
  assert.deepEqual(delta[0].after, { [id("amount")]: newUnit, [id("secondAmount")]: newUnit })
  assert.deepEqual(delta[2].after.readBack, { input: "items.sampleId", fieldId: replacementFieldId })
  assert.equal(delta[2].after.order[0].source.fieldId, replacementFieldId)
  assert.equal(delta[2].after.projection[0].source.fieldId, replacementFieldId)
  writeFileSync(file, source)

  const root = join(copy, "modules/inventory/api/web/decimal-sample")
  const request = join(root, "request/update.ts")
  const update = join(root, "update.ts")
  const row = readFileSync(request, "utf8")
  const statement = readFileSync(update, "utf8")
  writeFileSync(request, row.replace("currencyCode:", "unit:"))
  writeFileSync(update, statement.replace("item.currencyCode", "item.unit"))
  const renamed = plan(project)
  const input = decimalUpdate.input.map(path => path === "items.currencyCode" ? "items.unit" : path)
  const [op] = candidate(t, renamed, approval(renamed, [{ ...decimalUpdate, input }])).operations
  assert.deepEqual(op.input.fields.filter(f => f.kind === "decimal").map(f => f.currency), ["unit", "unit"])
  assert.doesNotMatch(JSON.stringify(op), /currencyCode/)
  writeFileSync(request, row.replace(/^ +currencyCode: .*$/m, ""))
  writeFileSync(update, statement.replace(/^ +currencyCode: .*$/m, ""))
  const partial = plan(project)
  const amountOnly = { ...decimalUpdate, input: decimalUpdate.input.slice(0, -1) }
  candidate(t, partial, approval(partial, [amountOnly]), /items\.amount.*原币种/)
})

test("同步更新只经一个根命令执行，原批次、主键与版本都须来自同一行", t => {
  const { copy, project, fragment } = serviceProject(t)
  const baseline = plan(project)
  assert.deepEqual(baseline.operations.map(op => op.name), ["itemWebLookup", "itemWebChange"])
  const [lookup, change] = baseline.operations
  const [hop] = change.serviceCalls
  assert.equal(change.serviceCalls.length, 1)
  assert.equal(change.moduleId, lookup.moduleId)
  assert.equal(hop.moduleId, lookup.serviceCalls[0].moduleId)
  assert.equal(fragment(hop.call), "changeItems(input)")
  assert.equal(fragment(change.execute), "execute")
  const update = change.action
  assert.equal(update.kind, "command")
  assert.equal(update.recovery, null)
  assert.deepEqual([update.minItems, update.maxItems, fragment(update.span)], [1, 100, "input.items"])
  assert.deepEqual(update.set.map(item => [item.field, fragment(item.inputSpan)]),
    [["quantity", "item.quantity"], ["memo", "item.memo"]])
  assert.deepEqual([update.key, update.version].map(g => fragment(g.span)),
    ["row.itemId === item.itemId", "row.version === item.version"])
  candidate(t, baseline, approval(baseline, [service, {
    operationId: change.id, input: ["items.itemId", "items.version", "items.quantity", "items.memo"], output: [],
  }]), /显式指定/)

  const caller = join(copy, "modules/reader/api/web/item/change.ts")
  const provider = join(copy, "modules/inventory/service/changes.ts")
  for (const [path, from, to, code, marked] of [
    [caller, "changeItems(input)", "changeItems({ items: [] })", "NUI1001", "{ items: [] }"],
    [caller, "changeItems(input)", "changeItems(input)\n    changeItems(input)", "NUI1001", "changeItems(input)"],
    [caller, "execute(input)", 'recovery: "receipt", execute(input)', "NUI1001", '"receipt"'],
    [provider, "row.version === item.version", "row.version === row.version", "NUI1001", "row"],
    [provider, "row.version === item.version", "row.itemId === item.itemId", "NUI2001", "row.itemId === item.itemId"],
    [provider, "=== item.version", "=== item.version && row.enabled === true", "NUI2001", "row.enabled === true"],
    [provider, "minItems: 1", "minItems: 0", "NUI2001", "items: Field.array(ItemChangeRow, { minItems: 0 })"],
  ]) {
    const original = readFileSync(path, "utf8")
    writeFileSync(path, original.replace(from, to))
    const [error] = failure(project, "source").diagnostics
    assert.equal(error.code, code, error.message)
    assert.equal(resolve(project, error.span.file), path)
    assert.equal(fragment(error.span), marked)
    writeFileSync(path, original)
  }
  const query = join(copy, "modules/reader/api/web/item/lookup.ts")
  writeFileSync(query, 'import { changeItems } from "@sample/inventory/service/changes"\n' +
    readFileSync(query, "utf8").replace("return lookupItems(input)", "changeItems({ items: [] })\n    return lookupItems(input)"))
  const [effect] = failure(project, "source").diagnostics
  assert.equal(resolve(project, effect.span.file), provider)
  assert.equal(fragment(effect.span), "db.update")
  assert.equal(fragment(effect.related[0].span), "changeItems")
})

test("普通更新与回执声明分开比较，计划缺失恢复字段时不推定为普通命令", t => {
  const copy = copyProject(t)
  const before = plan(copy)
  const update = join(copy, "modules/inventory/api/web/item/update.ts")
  writeFileSync(update, readFileSync(update, "utf8").replace('  recovery: "receipt",\n', ""))
  const after = plan(copy)
  const delta = changes(copy, before, after)
  assert.deepEqual(delta.map(change => [change.aspect, change.before, change.after]), [["recovery", "receipt", null]])
  const { id, action } = after.operations.find(op => op.action.kind === "command")
  const selection = {
    operationId: id, kind: "command", output: [],
    input: [action.key, action.version, ...action.set].map(field => `${action.items}.${field.input}`),
  }
  compareScopes(copy, after, before, approval(after, [selection]), approval(before, [selection]), /回执/)
  delete action.recovery
  after.buildId = createHash("sha256").update(JSON.stringify({ ...after, buildId: "" })).digest("hex")
  const result = diff(copy, before, after)
  assert.equal(result.status, 2)
  assert.match(result.stderr, /missing field .*recovery/)
})

function lockedDelete(t, extra = []) {
  const copy = copyProject(t, extra)
  cpSync(join(sample, "apps/links/src/main.ts"), join(copy, "src/main.ts"))
  const file = "modules/inventory/api/web/group-link/delete.ts"
  const path = join(copy, file)
  writeFileSync(join(copy, "modules/inventory/links.ts"), `import { api } from "@nowui/api"
import { removeLinks } from "./api/web/group-link/delete.js"
export const inventoryLinks = api.operations([removeLinks])`)
  const definition = join(copy, "modules/inventory/locks.ts")
  writeFileSync(definition, `import { lock } from "@nowui/api"
import { Group } from "./model/group.js"
/** @nowuiId 3c788c27-09e3-4201-86fd-78ba456c5dae */
export const groupLock = lock({ groupId: Group.fields.groupId })`)
  const source = `import { api, db, Field, Request } from "@nowui/api"
import { GroupLink } from "../../../model/group-link.js"
import { groupLock as guard } from "../../../locks.js"
class Row extends Request({
  linkId: GroupLink.fields.linkId, version: GroupLink.fields.version,
  sourceId: GroupLink.fields.sourceId
}) {}
class Batch extends Request({ items: Field.array(Row, { minItems: 1 }) }) {}
/** @nowuiId 08f4f090-a69e-4ed3-8d0a-abe7deaa36ec */
export const removeLinks = api.command({
  request: Batch,
  locks: { groups: input => guard.exclusive(input.items.map(item => ({ groupId: item.sourceId }))) },
  execute(input, locked) {
    db.delete(GroupLink, input.items)
      .where((item, row) => row.linkId === item.linkId && row.version === item.version).execute()
  }
})`
  writeFileSync(path, source)
  return { copy, file, path, source, baseline: plan(copy) }
}

function collectionProject(t) {
  const { copy, baseline: prior } = lockedDelete(t)
  const file = "modules/inventory/api/web/group-link/snapshot.ts"
  const path = join(copy, file)
  const source = `import { api, db, Field, Request, Response } from "@nowui/api"
import { Group } from "../../../model/group.js"
import { GroupLink } from "../../../model/group-link.js"

class ScopeInput extends Request({ groupId: Group.fields.groupId }) {}
class Scope extends Response({
  groupId: Group.fields.groupId,
  collectionVersion: Field.collectionVersion(GroupLink.fields.sourceId)
}) {}
class Member extends Response({ targetId: GroupLink.fields.targetId }) {}
class Result extends Response({
  scope: Field.object(Scope),
  items: Field.array(Member, { maxItems: 100 })
}) {}

/** @nowuiId 2251d031-3dde-4c71-8373-7feabd382a26 */
export const readGroupLinks = api.query({
  request: ScopeInput,
  response: Result,
  errors: ["SCOPE_NOT_FOUND"],
  execute(input) {
    const scope = db.select(Scope).from(Group)
      .where(group => group.groupId === input.groupId)
      .one()
    if (scope === null) return api.fail("SCOPE_NOT_FOUND")
    const items = db.select(Member).from(GroupLink)
      .where(link => link.sourceId === input.groupId)
      .orderBy(link => link.targetId, "asc")
      .list()
    return { scope, items }
  }
})`
  const entry = join(copy, "modules/inventory/links.ts")
  writeFileSync(entry, 'import { readGroupLinks } from "./api/web/group-link/snapshot.js"\n' +
    readFileSync(entry, "utf8").replace("[removeLinks]", "[removeLinks, readGroupLinks]"))
  writeFileSync(path, source)
  const baseline = plan(copy)
  return { copy, prior, source, path, file, baseline, entry }
}

test("整组读取按父键和范围外键核集合版本，成员唯一排序不允许截断", async t => {
  const { copy, prior, source, path, file, baseline } = collectionProject(t)
  const [remove, { id, action: q, execute }] = baseline.operations
  assert.deepEqual(remove, prior.operations[0])
  assert.deepEqual(baseline.models, prior.models)
  assert.equal(q.kind, "collectionQuery")
  assert.deepEqual(q.parent.sourceSpan, q.filter.sourceSpan)
  const fragment = s => readFileSync(resolve(copy, s.file), "utf8").slice(s.start, s.end)
  assert.deepEqual([q.parent.span, q.one, q.version.span, q.filter.span, q.member.span,
    q.orderBy.field.span, execute, q.groupSpan].map(fragment), [
    "group.groupId === input.groupId", "one", "collectionVersion: Field.collectionVersion(GroupLink.fields.sourceId)",
    "link.sourceId === input.groupId", "targetId: GroupLink.fields.targetId", "link.targetId", "list",
    "[fields.sourceId, fields.targetId]",
  ])
  const scope = approval(baseline, [{ operationId: id, input: ["groupId"],
    output: ["scope.groupId", "scope.collectionVersion", "items.targetId"] }])
  candidate(t, baseline, scope, /整组读取/)
  compareScopes(copy, baseline, baseline, scope, scope, /整组读取/)
  const memberLine = "class Member extends Response({ targetId: GroupLink.fields.targetId }) {}"
  writeFileSync(path, source.replace(memberLine, "").replace("class Scope extends", memberLine + "\nclass Scope extends"))
  assert.deepEqual(changes(copy, baseline, plan(copy)), [])
  writeFileSync(path, source.replace("maxItems: 100", "maxItems: 99"))
  assert.deepEqual(changes(copy, baseline, plan(copy)).map(c => [c.id, c.aspect]), [[id, "resultMaxItems"]])
  writeFileSync(path, source.replace("collectionVersion:", "revision:"))
  const [alias] = changes(copy, baseline, plan(copy))
  assert.deepEqual([alias.id, alias.aspect, alias.after.version], [id, "output", "revision"])

  for (const [edit, reason] of [
    [({ member, version }) => {
      const original = structuredClone(member)
      member.span = version.span
      member.field.span = version.field.span
      version.span = original.span
      version.field.span = original.field.span
    }, /原列位置/],
    [a => { a.filter.sourceSpan = a.key.field.span }, /同一必填输入/],
    [a => { a.orderBy.field.field = "sourceId" }, /成员列升序/],
  ]) {
    const next = structuredClone(baseline)
    edit(next.operations[1].action)
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    const rejected = diff(copy, baseline, next)
    assert.equal(rejected.status, 2)
    assert.match(rejected.stderr, reason)
  }
  await using editor = new Compiler({ tsconfig: join(copy, "tsconfig.json"), entry: "src/main.ts" })
  for (const [revision, text, expected] of [
    ["role", source.replace("fields.sourceId", "fields.targetId"), "targetId"],
    ["version", source.replace("Field.collectionVersion(GroupLink.fields.sourceId)", "Group.fields.version"),
      "collectionVersion: Group.fields.version"],
    ["limit", source.replace(".list()", ".limit(100).list()"), "limit"],
    ["order", source.replace('"asc"', '"desc"'), "link.targetId"],
  ]) {
    const { diagnostics } = await editor.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1, revision)
    const [{ span, message }] = diagnostics
    assert.equal(span.file, file)
    assert.equal(text.slice(span.start, span.end), expected, message)
    writeFileSync(path, text)
    assert.deepEqual(failure(copy, "source").diagnostics, diagnostics)
  }
})

function saveProject(t) {
  const project = collectionProject(t)
  const { copy, entry } = project
  writeFileSync(project.path, project.source.replace("class Scope extends", "export class Scope extends"))
  const file = "modules/inventory/api/web/group-link/save.ts"
  const path = join(copy, file)
  const source = `import { api, db, Field, Request, Response } from "@nowui/api"
import { groupLock } from "../../../locks.js"
import { Group } from "../../../model/group.js"
import { GroupLink } from "../../../model/group-link.js"
import { Scope } from "./snapshot.js"

class Target extends Request({ targetId: GroupLink.fields.targetId }) {}

class Save extends Request({
  groupId: Group.fields.groupId,
  collectionVersion: Field.int64(),
  items: Field.array(Target, { maxItems: 100 }),
  clear: Field.boolean()
}) {}

class Current extends Response({
  linkId: GroupLink.fields.linkId,
  version: GroupLink.fields.version,
  targetId: GroupLink.fields.targetId
}) {}

/** @nowuiId 9f87a4ba-8f88-4fb9-842e-e19e8bceb45a */
export const saveGroupLinks = api.command({
  request: Save,
  errors: ["INVALID_SELECTION", "STALE_COLLECTION", "UNCHANGED_COLLECTION"],
  locks: { groups: input => groupLock.exclusive([{ groupId: input.groupId }]) },
  execute(input, locked) {
    const wanted = new Set(input.items.map(item => item.targetId))
    if (input.collectionVersion < 1n || input.clear !== (input.items.length === 0) ||
        wanted.size !== input.items.length) return api.fail("INVALID_SELECTION")

    const scope = db.select(Scope).from(Group).where(row => row.groupId === input.groupId).one()
    if (scope === null || scope.collectionVersion !== input.collectionVersion) {
      return api.fail("STALE_COLLECTION")
    }
    const current = db.select(Current).from(GroupLink)
      .where(row => row.sourceId === input.groupId)
      .orderBy(row => row.targetId, "asc").list()
    const existing = new Set(current.map(row => row.targetId))
    const remove = current.filter(row => !wanted.has(row.targetId))
    const add = input.items.filter(item => !existing.has(item.targetId))
    if (remove.length === 0 && add.length === 0) return api.fail("UNCHANGED_COLLECTION")
    if (remove.length > 0) {
      db.delete(GroupLink, remove)
        .where((item, row) => row.linkId === item.linkId && row.version === item.version)
        .execute()
    }
    if (add.length > 0) {
      db.insert(GroupLink, add)
        .values(item => ({ sourceId: input.groupId, targetId: item.targetId }))
        .execute()
    }
  }
})`
  const roots = 'import { saveGroupLinks } from "./api/web/group-link/save.js"\n' +
    readFileSync(entry, "utf8").replace("readGroupLinks])", "readGroupLinks, saveGroupLinks])")
  writeFileSync(entry, roots)
  writeFileSync(path, source)
  const baseline = plan(copy)
  return { project, copy, entry, file, path, source, roots, baseline }
}

test("整组保存核对原组版本、双向差集、删除守卫和新增来源，两处写入使用同一把锁", async t => {
  const { project, copy, entry, file, path, source, roots, baseline } = saveProject(t)
  const [deletion, read, save] = baseline.operations
  const s = save.action
  assert.equal(s.kind, "collectionSave")
  assert.equal(s.lock.id, deletion.action.lock.id)
  assert.deepEqual(s.version, read.action.version)
  assert.deepEqual(s.parent.sourceSpan, s.filter.sourceSpan)
  assert.equal(s.maxItems, 100)
  assert.deepEqual([s.lock.inputSpan, s.delete.span, s.delete.key.inputSpan, s.delete.version.inputSpan,
    s.insert.span, s.insert.source.inputSpan, s.insert.target.inputSpan, save.execute].map(span =>
    source.slice(span.start, span.end)), ["input.groupId", "remove", "item.linkId", "item.version",
    "add", "input.groupId", "item.targetId", "execute"])
  const approved = approval(baseline, [{ operationId: save.id, kind: "command",
    input: ["groupId", "collectionVersion", "items.targetId", "clear"], output: [] }])
  candidate(t, baseline, approved, /整组保存/)
  compareScopes(copy, baseline, baseline, approved, approved, /整组保存/)
  writeFileSync(path, source.replaceAll("wanted", "requested"))
  assert.deepEqual(changes(copy, baseline, plan(copy)), [])
  writeFileSync(path, source.replaceAll("STALE_COLLECTION", "STALE_INPUT"))
  assert.deepEqual(changes(copy, baseline, plan(copy)).map(c => [c.id, c.aspect]), [[save.id, "error"]])
  for (const edit of [
    a => { a.lock.id = save.id },
    a => { a.lock.id = "9718f24e-0969-412f-b7b9-d1e111fe530b" },
    a => { a.delete.version.input = a.currentKey.name },
    a => { a.insert.source.field = a.member.field.field },
    a => { a.target.field.field = a.version.field.field },
    a => { a.add = a.remove },
    a => { a.stale.code = a.invalid.code },
    a => { a.maxItems = 99 },
    a => { a.lock.declarationSpan.start++ },
    a => { a.maxItems = 101 },
  ]) {
    const next = structuredClone(baseline)
    edit(next.operations[2].action)
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    const result = diff(copy, baseline, next)
    assert.equal(result.status, 2)
    assert.doesNotMatch(result.stderr, /buildId/)
  }
  await using editor = new Compiler({ tsconfig: join(copy, "tsconfig.json"), entry: "src/main.ts" })
  for (const [revision, before, after] of [
    ["empty", "input.clear !==", "input.clear ==="],
    ["version", "scope.collectionVersion !==", "scope.collectionVersion ==="],
    ["duplicate", "wanted.size !==", "wanted.size ==="],
    ["difference", "!existing.has", "!wanted.has"],
    ["missing", "scope === null ||", "scope !== null ||"],
    ["unchanged", "0 && add.length", "0 || add.length"],
    ["mapping", "sourceId: input.groupId", "sourceId: item.targetId"],
    ["truncated", ".list()", ".limit(100).list()"],
  ]) {
    const text = source.replace(before, after)
    const { diagnostics } = await editor.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1, revision)
    assert.equal(diagnostics[0].span.file, file)
    writeFileSync(path, text)
    assert.deepEqual(failure(copy, "source").diagnostics, diagnostics)
  }
  const snapshot = readFileSync(project.path, "utf8")
  for (const [readMax, saveMax] of [[100, 99], [99, 100], [99, 99]]) {
    writeFileSync(path, source.replace("maxItems: 100", "maxItems: " + saveMax))
    writeFileSync(project.path, snapshot.replace("maxItems: 100", "maxItems: " + readMax))
    if (readMax === saveMax) {
      assert.equal(plan(copy).operations[2].action.maxItems, 99)
    } else {
      const [capacity] = failure(copy, "source").diagnostics
      assert.match(capacity.message, /容量/)
      assert.equal(capacity.span.file, file)
      assert.equal(capacity.related[0].span.file, project.file)
    }
  }
  writeFileSync(project.path, snapshot)
  writeFileSync(path, source)
  writeFileSync(entry, roots.replace("[removeLinks, readGroupLinks, saveGroupLinks]", "[saveGroupLinks]") +
    "\nexport const other = api.operations([removeLinks, readGroupLinks])")
  const only = plan(copy)
  assert.deepEqual(only.operations, [save])
  assert.deepEqual(changes(copy, only, only), [])
  writeFileSync(entry, roots)
  const deletionPath = resolve(copy, deletion.span.file)
  writeFileSync(deletionPath, withoutDeleteLock(readFileSync(deletionPath, "utf8")))
  const [conflict] = failure(copy, "source").diagnostics
  assert.equal(conflict.span.file, deletion.span.file)
  assert.equal(readFileSync(deletionPath, "utf8").slice(conflict.span.start, conflict.span.end), deletion.name)
  assert.deepEqual(conflict.related[0].span, save.span)
})

// 仅模拟核验报告的字段，不作为真实部署证据或迁移账本。
function collectionEvidence(copy, baseline) {
  const { verification, targetDigest } = testEvidence(copy, baseline)
  const child = baseline.models.find(m => m.name === "GroupLink")
  const parent = baseline.models.find(m => m.name === "Group")
  const fields = name => child.fields.find(f => f.name === name).id
  const role = { modelId: child.id, foreignKeyId: fields("sourceId"), parentModelId: parent.id,
    parentKeyId: parent.fields.find(f => f.kind === "primaryKey").id }
  const report = verification.models.find(m => m.modelId === child.id)
  report.unique = [[fields("sourceId"), fields("targetId")]]
  report.indexes = [[fields("targetId")]]
  const roots = baseline.operations.filter(op => op.action.kind === "delete")
  verification.deleteLocks = roots.map(op => {
    const call = op.serviceCalls?.[0]
    return { ...role, operationId: op.id, mode: "exclusive", lockId: op.action.lock.id,
      ...(call && { serviceId: call.serviceId, providerModuleId: call.moduleId }) }
  })
  const save = baseline.operations.find(op => op.action.kind === "collectionSave")
  if (save) verification.collectionVersion = {
    ...role, moduleId: child.moduleId, operationIds: [save.id, ...roots.map(op => op.id)],
    save: { operationId: save.id, lockId: save.action.lock.id, memberFieldId: fields("targetId") },
    newWritesProtected: true, existingScopesValidated: true, differences: [],
  }
  return { dataState: "present", targetDigest, verification }
}

test("迁移核对按上一版写入口检查锁和集合版本，存量、新写和账本分别阻断", t => {
  const { copy, baseline, project } = saveProject(t)
  const evidence = collectionEvidence(copy, baseline)
  const blockers = e => compare(copy, baseline, project.baseline, e).migration.blockers
  assert.deepEqual(blockers(evidence), ["existingDataWithoutLedger"])
  for (const [edit, reason] of [
    [v => { delete v.deleteLocks }, "deleteLockCoverageUnknown"],
    [v => { delete v.collectionVersion }, "collectionVersionCoverageUnknown"],
    [v => { v.collectionVersion.foreignKeyId = v.collectionVersion.save.memberFieldId }, "collectionVersionMismatch"],
    [v => { v.collectionVersion.operationIds.pop() }, "collectionVersionMismatch"],
    [v => { v.collectionVersion.operationIds.push(v.collectionVersion.save.operationId) }, "collectionVersionMismatch"],
    [v => { delete v.collectionVersion.save }, "collectionVersionMismatch"],
    [v => { v.collectionVersion.save.memberFieldId = v.collectionVersion.foreignKeyId }, "collectionVersionMismatch"],
    [v => { v.collectionVersion.newWritesProtected = false }, "collectionWritesUnconfirmed"],
    [v => { delete v.collectionVersion.existingScopesValidated }, "existingScopesUnconfirmed"],
    [v => { v.collectionVersion.differences.push("unexpected trigger") }, "collectionVersionDifferences"],
    [v => { delete v.collectionVersion.differences }, "collectionVersionDifferencesUnknown"],
    [v => { delete v.collectionVersion.save.lockId }, "collectionVersionMismatch"],
  ]) {
    const next = structuredClone(evidence)
    edit(next.verification)
    assert.deepEqual(blockers(next), ["existingDataWithoutLedger", reason])
  }
})

test("删除锁报告逐个核对直接根和服务根，未声明整组用途不要求版本报告", t => {
  const { copy, baseline } = lockedService(t)
  const evidence = collectionEvidence(copy, baseline)
  const blockers = e => compare(copy, baseline, baseline, e).migration.blockers
  assert.deepEqual(blockers(evidence), ["existingDataWithoutLedger"])
  for (const edit of [
    locks => locks.pop(),
    locks => locks.push(locks[0]),
    locks => { locks[1].serviceId = locks[0].operationId },
    locks => { delete locks[1].providerModuleId },
    locks => { delete locks[0].mode },
    locks => { locks[0].foreignKeyId = locks[0].parentKeyId },
  ]) {
    const next = structuredClone(evidence)
    edit(next.verification.deleteLocks)
    assert.deepEqual(blockers(next), ["existingDataWithoutLedger", "deleteLockMismatch"])
  }
})

function withoutDeleteLock(source) {
  return source.replace(/^import .*locks\.js"\n|^  sourceId: .*\n|^  locks: .*\n/gm, "").replace(", locked", "")
}

function lockedService(t) {
  const direct = lockedDelete(t, ["modules/reader"])
  const { copy } = direct
  symlinkSync(join(copy, "modules/reader"), join(copy, "node_modules/@sample/reader"), "junction")
  const manifest = join(copy, "modules/inventory/package.json")
  const inventory = JSON.parse(readFileSync(manifest))
  inventory.exports["./locks"] = "./locks.ts"
  inventory.exports["./service/links"] = "./service/links.ts"
  writeFileSync(manifest, JSON.stringify(inventory))
  const app = JSON.parse(readFileSync(join(copy, "package.json")))
  app.dependencies["@sample/reader"] = "workspace:0.0.1"
  writeFileSync(join(copy, "package.json"), JSON.stringify(app))
  const main = join(copy, "src/main.ts")
  writeFileSync(main, 'import { readerLinks } from "@sample/reader/api"\n' +
    readFileSync(main, "utf8").replace("[inventoryLinks]", "[inventoryLinks, readerLinks]"))
  const provider = "modules/inventory/service/links.ts"
  const caller = "modules/reader/api/web/remove.ts"
  writeFileSync(join(copy, provider), `import { db, Field, type Locked, Request } from "@nowui/api"
import { groupLock } from "../locks.js"
import { GroupLink } from "../model/group-link.js"
class LinkRow extends Request({
  linkId: GroupLink.fields.linkId, version: GroupLink.fields.version, sourceId: GroupLink.fields.sourceId
}) {}
export class LinkInput extends Request({ items: Field.array(LinkRow, { minItems: 1 }) }) {}
/** @nowuiId 7b423db3-741c-468f-87d8-8112d5e92ded */
export function erase(input: LinkInput, held: Locked<typeof groupLock>): void {
  db.delete(GroupLink, input.items)
    .where((item, row) => row.linkId === item.linkId && row.version === item.version).execute()
}`)
  writeFileSync(join(copy, caller), `import { api } from "@nowui/api"
import { groupLock as resource } from "@sample/inventory/locks"
import { erase as remove, LinkInput } from "@sample/inventory/service/links"
/** @nowuiId 214037b3-d3e6-4805-8bf3-452a328d4e7f */
export const removeByService = api.command({
  request: LinkInput,
  locks: { groups: input => resource.exclusive(input.items.map(item => ({ groupId: item.sourceId }))) },
  execute(input, locked) { remove(input, locked.groups) }
})`)
  writeFileSync(join(copy, "modules/reader/api.ts"), `import { api } from "@nowui/api"
import { removeByService } from "./api/web/remove.js"
export const readerLinks = api.operations([removeByService])`)
  return { copy, direct, caller, provider, baseline: plan(copy) }
}

test("跨包带锁删除保留两个根与同一提供方，普通删除不能绕过服务要求的保护", t => {
  const { copy, direct, provider, caller, baseline } = lockedService(t)
  const [local, remote] = baseline.operations
  const [hop] = remote.serviceCalls
  const fragment = s => readFileSync(resolve(copy, s.file), "utf8").slice(s.start, s.end)
  assert.equal(remote.serviceCalls.length, 1)
  assert.notEqual(remote.moduleId, local.moduleId)
  assert.equal(hop.moduleId, local.moduleId)
  assert.equal(hop.lock.lockId, local.action.lock.id)
  assert.equal(hop.lock.slot, remote.action.lock.slot)
  assert.deepEqual([hop.call, hop.argument, hop.lock.argument, hop.declaration, hop.parameter,
    hop.lock.parameter, hop.lock.typeSpan, remote.action.lock.foreignKey.span, remote.execute].map(fragment),
    ["remove(input, locked.groups)", "input", "locked.groups", "erase", "input", "held", "groupLock", "sourceId", "execute"])
  const selection = { operationId: remote.id, kind: "command", input: ["items.linkId", "items.version", "items.sourceId"], output: [] }
  candidate(t, baseline, approval(baseline, [selection]), /参数锁/)
  const file = join(copy, provider)
  const original = readFileSync(file, "utf8")
  writeFileSync(file, original.replace("held:", "protectedGroups:"))
  assert.deepEqual(changes(copy, baseline, plan(copy)), [])
  writeFileSync(file, original.replace(hop.serviceId, "663b235e-dc2d-4a94-94f2-9d063c45230b"))
  const delta = changes(copy, baseline, plan(copy)).filter(c => c.id === remote.id)
  assert.deepEqual(delta.map(c => c.aspect), ["serviceCalls"])
  writeFileSync(direct.path, withoutDeleteLock(direct.source))
  const [conflict] = failure(copy, "source").diagnostics
  assert.equal(conflict.span.file, direct.file)
  assert.deepEqual(conflict.related[0].span, remote.span)

  // 两个独立入口可以引用同一真实服务声明。
  writeFileSync(direct.path, direct.source)
  writeFileSync(file, original)
  const root = readFileSync(join(copy, caller), "utf8")
  const second = root.slice(root.indexOf("/** @nowuiId"))
    .replace(remote.id, "8de6cf7c-1aca-494b-89e8-33ec0197170b").replace("removeByService", "removeAgain")
  writeFileSync(join(copy, caller), root + "\n" + second)
  const entry = join(copy, "modules/reader/api.ts")
  writeFileSync(entry, readFileSync(entry, "utf8").replaceAll("removeByService", "removeByService, removeAgain"))
  const repeated = plan(copy)
  assert.deepEqual(repeated.operations.slice(1).map(op => op.serviceCalls[0].serviceId), [hop.serviceId, hop.serviceId])
  assert.deepEqual(changes(copy, repeated, repeated), [])
})

test("删除服务只接受原输入和根操作已锁槽位，重读核对两处来源和身份", async t => {
  const { copy, caller, provider, baseline } = lockedService(t)
  const root = readFileSync(join(copy, caller), "utf8")
  const service = readFileSync(join(copy, provider), "utf8")
  const locks = "modules/inventory/locks.ts"
  const declaration = readFileSync(join(copy, locks), "utf8")
  const sameShape = declaration + '\n/** @nowuiId fe8d0663-e9f6-44be-a85b-f335a16a365b */\nexport const other = lock({ groupId: Group.fields.groupId })'
  const nested = service.replace("  db.delete", `  forward(input, held)
}
function forward(input: LinkInput, held: Locked<typeof groupLock>): void {
  db.delete`)
  await using editor = new Compiler({ tsconfig: join(copy, "tsconfig.json"), entry: "src/main.ts" })
  for (const [revision, input, body, expected] of [
    ["copy", root.replace("remove(input,", "remove({ ...input },"), service, "{ ...input }"],
    ["fake", root.replace("locked.groups", "locked.groups as never"), service, "locked.groups as never"],
    ["typed", root, service.replace("{ groupLock }", "{ other }").replace("typeof groupLock", "typeof other"), "other"],
    ["nested", root, nested, "forward(input, held)"],
    ["role", root.replaceAll("sourceId", "targetId"), service.replaceAll("sourceId", "targetId"), "removeByService"],
  ]) {
    const edits = [{ file: caller, text: input }, { file: provider, text: body }, { file: locks, text: sameShape }]
    const { diagnostics } = await editor.analyze({ revision, edits })
    for (const edit of edits) writeFileSync(join(copy, edit.file), edit.text)
    assert.deepEqual(failure(copy, "source").diagnostics, diagnostics)
    const [{ span, message }] = diagnostics
    const actual = readFileSync(resolve(copy, span.file), "utf8").slice(span.start, span.end)
    assert.equal(actual, expected, message)
  }
  for (const [edit, reason] of [
    [hop => { hop.lock.argument = hop.argument }, /源码位置/],
    [hop => { hop.lock.parameter = hop.parameter }, /源码位置/],
    [hop => { hop.lock.slot = "other" }, /绑定/],
    [hop => { hop.serviceId = baseline.operations[0].id }, /身份/],
    [hop => { delete hop.lock }, /绑定/],
    [(_hop, assembly) => { assembly.imports.find(s => s.specifier.endsWith("/locks")).specifier = "@sample/inventory/../locks" }, /子路径/],
    [(_hop, assembly) => { assembly.imports = assembly.imports.filter(s => !s.specifier.endsWith("/locks")) }, /直接公开导入/],
  ]) {
    const next = structuredClone(baseline)
    edit(next.operations[1].serviceCalls[0], next.assembly)
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    const rejected = diff(copy, baseline, next)
    assert.equal(rejected.status, 2)
    assert.match(rejected.stderr, reason)
  }
  // 同时移动根操作和两处导入，文件仍须属于调用方。
  const wrongRoot = JSON.parse(JSON.stringify(baseline).replaceAll(caller, caller.replace("/reader/", "/inventory/")))
  wrongRoot.buildId = createHash("sha256").update(JSON.stringify({ ...wrongRoot, buildId: "" })).digest("hex")
  const moved = diff(copy, baseline, wrongRoot)
  assert.equal(moved.status, 2)
  assert.match(moved.stderr, /源码位置不属于声明的模块/)
})

test("参数锁保留声明和原项，区分同一目标的两种外键角色，不交付删除候选", t => {
  const { copy, path, source, baseline } = lockedDelete(t)
  const [{ id, action }] = baseline.operations
  const { lock } = action
  assert.deepEqual([lock.name, lock.slot, lock.keyName, lock.mode, lock.input],
    ["groupLock", "groups", "groupId", "exclusive", "sourceId"])
  const fragment = s => readFileSync(resolve(copy, s.file), "utf8").slice(s.start, s.end)
  assert.deepEqual([lock.declarationSpan, lock.key.span, lock.foreignKey.span, lock.callSpan,
    lock.itemsSpan, lock.inputSpan, lock.lockedSpan, action.span].map(fragment), [
    "groupLock", "groupId", "sourceId", "guard.exclusive(input.items.map(item => ({ groupId: item.sourceId })))",
    "input.items", "item.sourceId", "locked", "input.items",
  ])
  const compileSource = text => {
    writeFileSync(path, text)
    return plan(copy)
  }
  assert.deepEqual(changes(copy, baseline, compileSource(source.replaceAll("guard", "beforeDelete"))), [])
  const other = compileSource(source.replaceAll("sourceId", "targetId"))
  const delta = changes(copy, baseline, other)
  const link = baseline.models.find(m => m.name === action.model)
  const parent = baseline.models.find(m => m.name === lock.key.model)
  const role = delta.find(c => c.id === id && c.aspect === "lock")
  assert.deepEqual([role.before.foreignKey.fieldId, role.after.foreignKey.fieldId],
    ["sourceId", "targetId"].map(name => link.fields.find(f => f.name === name).id))
  assert.equal(role.after.key.fieldId, parent.fields.find(f => f.name === "groupId").id)
  const plain = compileSource(withoutDeleteLock(source))
  assert.equal(plain.assembly.sdkAbi, baseline.assembly.sdkAbi)
  assert.ok(!("lock" in plain.operations[0].action))
  assert.deepEqual(changes(copy, plain, baseline).map(c => [c.id, c.aspect]), [[id, "input"], [id, "lock"]])
  const selection = { operationId: id, kind: "command", input: ["items.linkId", "items.version"], output: [] }
  const approved = approval(baseline, [{ ...selection, input: [...selection.input, "items.sourceId"] }])
  candidate(t, baseline, approved, /参数锁/)
  compareScopes(copy, plain, baseline, approval(plain, [selection]), approved, /参数锁/)
  const definition = resolve(copy, lock.declarationSpan.file)
  const replacement = "83e3982c-3e97-478d-b715-842123823236"
  writeFileSync(definition, readFileSync(definition, "utf8").replace(lock.id, replacement))
  const rebound = changes(copy, baseline, compileSource(source))
  assert.deepEqual(rebound.map(c => [c.aspect, c.before.id, c.after.id]), [["lock", lock.id, replacement]])
})

test("同表读取不占写锁，选用无锁删除时定位冲突入口和原锁声明", async t => {
  const { copy, source, baseline } = lockedDelete(t)
  const [owner] = baseline.operations
  const alternate = withoutDeleteLock(source).replace(owner.id, "79d33440-63a6-4799-8207-d9df74ae4ae3")
    .replace("removeLinks", "removeOther").replaceAll("Row", "OtherRow").replaceAll("Batch", "OtherBatch")
  writeFileSync(join(copy, "modules/inventory/api/web/group-link/remove.ts"), alternate)
  writeFileSync(join(copy, "modules/inventory/links.ts"), `import { api } from "@nowui/api"
import { removeLinks } from "./api/web/group-link/delete.js"
import { removeOther } from "./api/web/group-link/remove.js"
import { groupLinkWebList } from "./api/web/group-link/list.js"
export const inventoryLinks = api.operations([removeLinks, groupLinkWebList])
export const other = api.operations([removeOther])`)
  const selected = plan(copy)
  assert.deepEqual(selected.operations.map(op => op.name), ["removeLinks", "groupLinkWebList"])
  const file = "src/main.ts"
  const path = join(copy, file)
  const main = readFileSync(path, "utf8")
  const text = main.replaceAll("inventoryLinks", "other, inventoryLinks")
  await using editor = new Compiler({ tsconfig: join(copy, "tsconfig.json"), entry: file })
  const { diagnostics } = await editor.analyze({ revision: "both", edits: [{ file, text }] })
  writeFileSync(path, text)
  assert.deepEqual(failure(copy, "source").diagnostics, diagnostics)
  const [{ span, related }] = diagnostics
  assert.equal(alternate.slice(span.start, span.end), "removeOther")
  assert.deepEqual(related.map(d => d.span), [owner.span, owner.action.lock.declarationSpan])

  // 合并两次独立选用的操作，模拟旧编译器曾允许保存的冲突计划。
  writeFileSync(path, main.replaceAll("inventoryLinks", "other"))
  const other = plan(copy)
  const combined = structuredClone(selected)
  const otherGroup = other.assembly.groups.find(g => g.name === "other")
  combined.assembly.groups.find(g => g.name === "other").selectedAt = otherGroup.selectedAt
  combined.operations.unshift(...other.operations)
  combined.buildId = createHash("sha256").update(JSON.stringify({ ...combined, buildId: "" })).digest("hex")
  const rejected = diff(copy, selected, combined)
  assert.equal(rejected.status, 2)
  assert.ok(rejected.stderr.includes(span.file))
  assert.ok(rejected.stderr.includes(owner.action.lock.declarationSpan.file))
})

test("带锁删除拒绝错源、借用其他原项和重读时的声明或位置冒用", async t => {
  const { copy, file, path, source, baseline } = lockedDelete(t)
  await using editor = new Compiler({ tsconfig: join(copy, "tsconfig.json"), entry: "src/main.ts" })
  for (const [revision, text, fragment] of [
    ["role", source.replace("fields.sourceId", "fields.targetId"), "targetId"],
    ["capture", source.replace("item.sourceId", "input.items[0]!.sourceId"), "input.items[0]!"],
    ["primary", source.replace("item.sourceId", "item.linkId"), "item.linkId"],
  ]) {
    const { diagnostics } = await editor.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1, revision)
    const [{ span, message }] = diagnostics
    assert.equal(span.file, file)
    assert.equal(text.slice(span.start, span.end), fragment, message)
    writeFileSync(path, text)
    assert.deepEqual(failure(copy, "source").diagnostics, diagnostics)
  }
  for (const [edit, reason] of [
    [(lock, op) => { lock.id = op.id }, /已用于其他声明/],
    [lock => { lock.key.field = "groupName" }, /非空主键/],
    [lock => { lock.key.model = "GroupLink"; lock.key.field = "linkId" }, /指向锁声明主键/],
    [lock => { lock.foreignKey.field = "targetId" }, /外键同名/],
    [lock => { lock.foreignKey.via = "sourceId" }, /直接字段/],
    [(lock, op) => { lock.itemsSpan = op.action.span }, /源码位置/],
    [lock => { lock.lockedSpan = lock.inputSpan }, /源码位置/],
    [lock => { lock.declarationSpan.file = lock.key.span.file = "../locks.ts" }, /本模块/],
  ]) {
    const next = structuredClone(baseline)
    const [op] = next.operations
    edit(op.action.lock, op)
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    const rejected = diff(copy, baseline, next)
    assert.equal(rejected.status, 2)
    assert.match(rejected.stderr, reason)
  }
})

function guardedUpdate(t) {
  const copy = copyProject(t)
  const file = "modules/inventory/api/web/item/update.ts"
  const path = join(copy, file)
  const normal = readFileSync(path, "utf8").replace('  recovery: "receipt",\n', "")
  const guards = "row.itemId === item.itemId && row.version === item.version"
  const state = "row.enabled === false"
  const source = normal.replace(guards, guards + " && " + state)
  writeFileSync(path, source)
  return { copy, file, path, normal, guards, state, source }
}

test("原行布尔状态独立于赋值和输入，比较值和来源变化须复核，条件换序不变", t => {
  const { copy, path, normal, guards, state, source } = guardedUpdate(t)
  const baseline = plan(copy)
  const { id, action } = baseline.operations.find(op => op.action.kind === "command")
  const condition = action.precondition
  assert.deepEqual([condition.field.model, condition.field.field, condition.comparison, condition.value],
    ["Item", "enabled", "equal", false])
  assert.deepEqual([condition.field.span, condition.span].map(s => source.slice(s.start, s.end)), ["row.enabled", state])
  const compileSource = text => {
    writeFileSync(path, text)
    return plan(copy)
  }
  const plain = compileSource(normal)
  const added = changes(copy, plain, baseline)
  assert.deepEqual(added.map(c => [c.id, c.aspect]), [[id, "precondition"]])
  const [addition] = added
  assert.equal(addition.after.value, false)
  const model = baseline.models.find(m => m.name === action.model)
  const enabled = model.fields.find(f => f.name === "enabled")
  assert.equal(addition.after.source.fieldId, enabled.id)
  const selection = {
    operationId: id, kind: "command", output: [],
    input: ["items.itemId", "items.version", "items.quantity", "items.memo", "items.adjustment", "items.reviewed"],
  }
  const scope = approval(baseline, [selection])
  candidate(t, baseline, scope, /前置状态/)
  compareScopes(copy, plain, baseline, approval(plain, [selection]), scope, /前置状态/)
  const reversed = guards.split(" && ").reverse().join(" && ")
  assert.deepEqual(changes(copy, plain, compileSource(normal.replace(guards, reversed))), [])
  const reordered = compileSource(source.replace(guards + " && " + state, state + " && " + reversed))
  assert.deepEqual(changes(copy, baseline, reordered), [])
  const active = compileSource(source.replace(state, "row.enabled === true"))
  const delta = changes(copy, baseline, active)
  assert.deepEqual(delta.map(c => [c.id, c.aspect, c.before.value, c.after.value]), [[id, "precondition", false, true]])
  const modelFile = resolve(copy, model.span.file)
  const replacementFieldId = "5ef211ef-cdbe-4533-b54d-c18db1d0e969"
  writeFileSync(modelFile, readFileSync(modelFile, "utf8").replace(enabled.id, replacementFieldId))
  const replaced = changes(copy, active, plan(copy)).filter(c => c.id === id)
  assert.deepEqual(replaced.map(c => [c.aspect, c.after.source.fieldId]), [["precondition", replacementFieldId]])
})

test("前置状态不能替代旧版本、借用输入或放宽为可空比较，重读也核对条件来源", async t => {
  const { copy, file, path, guards, state, source } = guardedUpdate(t)
  const baseline = plan(copy)
  await using editor = new Compiler({ tsconfig: join(copy, "tsconfig.json"), entry: "src/main.ts" })
  for (const [revision, text, fragment] of [
    ["missing", source.replace(guards, "row.itemId === item.itemId"), "row.itemId === item.itemId && " + state],
    ["nullable", source.replace("row.enabled", "row.reviewed"), "row.reviewed"],
    ["binding", source.replace("row.enabled", "item.reviewed"), "item"],
    ["loose", source.replace(state, "row.enabled == false"), "row.enabled == false"],
    ["literal", source.replace(state, "row.enabled === !true"), "row.enabled === !true"],
    ["duplicate", source.replace(state, state + " && row.enabled === true"), "row.enabled === true"],
    ["receipt", source.replace("execute(input)", 'recovery: "receipt", execute(input)'), state],
  ]) {
    const { diagnostics } = await editor.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1, revision)
    const [{ span, message }] = diagnostics
    assert.equal(span.file, file)
    assert.equal(text.slice(span.start, span.end), fragment, message)
    writeFileSync(path, text)
    assert.deepEqual(failure(copy, "source").diagnostics, diagnostics)
  }
  for (const [edit, reason] of [
    [c => { c.precondition.field.model = "Group" }, /当前模型/],
    [c => { c.precondition.field.field = "reviewed" }, /非空布尔/],
    [c => { c.precondition.value = 0 }, /严格相等/],
    [c => { c.precondition.comparison = "greaterThan" }, /严格相等/],
    [c => { c.version.field = c.key.field }, /主键和旧版本/],
    [c => { c.precondition.span = c.version.span }, /分别定位/],
    [c => { c.precondition.field.span = c.set[0].inputSpan }, /分别定位/],
    [c => { c.recovery = "receipt" }, /无回执/],
  ]) {
    const next = structuredClone(baseline)
    edit(next.operations.find(op => op.action.kind === "command").action)
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    const rejected = diff(copy, baseline, next)
    assert.equal(rejected.status, 2)
    assert.match(rejected.stderr, reason)
  }
})

const page = {
  operationId: "5a4ad79f-40a8-48f1-aaac-c04481beb2d2",
  input: ["pageIndex", "pageSize", "enabled", "groupName"],
  output: ["list.itemId", "list.name", "list.groupName", "list.quantity", "list.memo", "list.version", "total"],
}

test("请求的局部约束保留原字段、约束对象和实际用途三处来源", () => {
  const main = plan(sample)
  const project = join(sample, "apps/writes")
  const writes = plan(project)
  const filters = main.operations.find(o => o.id === page.operationId).action.filters
  const update = main.operations.find(o => o.name === "itemWebUpdate").action
  const child = writes.operations.find(o => o.name === "groupWebCreate").action.child
  const fragment = (root, span) => readFileSync(resolve(root, span.file), "utf8").slice(span.start, span.end)
  function check(root, usage, model, name, argument, options) {
    const field = main.models.find(m => m.name === model).fields.find(f => f.name === name)
    const { sourceSpan, span, fieldId, ...limits } = usage.inputConstraint
    assert.equal(fieldId, field.id)
    assert.equal(fragment(root, sourceSpan), name)
    assert.equal(fragment(root, span), argument)
    assert.equal(sourceSpan.file, span.file)
    assert.notEqual(usage.inputSpan.file, span.file)
    assert.ok(fragment(root, usage.inputSpan).endsWith(usage.input))
    assert.deepEqual(limits, options)
    return field
  }
  const length = { maxLength: 40 }
  const group = check(sample, filters.find(f => f.input === "groupName"), "Group", "groupName", "{ maxLength: 40 }", length)
  assert.equal(group.maxLength, 80)
  const name = child.values.find(v => v.input === "name")
  assert.equal(name.optional, false)
  assert.equal(check(project, name, "Item", "itemName", "{ maxLength: 40 }", length).maxLength, 80)
  const adjustment = check(sample, update.set.find(v => v.input === "adjustment"), "Item", "adjustment",
    "{ min: -4, max: 8, nullable: false }", { min: -4, max: 8, nullable: false })
  assert.deepEqual([adjustment.min, adjustment.max, adjustment.nullable, adjustment.default], [-8, 12, true, { integer: 0 }])
  assert.equal(child.values.find(v => v.input === "adjustment").inputConstraint, undefined)
  assert.equal(update.version.inputConstraint, undefined)
})

test("局部约束差异只比较有效输入，不改变模型、输出或其他操作", t => {
  const copy = copyProject(t, ["apps/writes"])
  const directory = join(copy, "modules/inventory/api/web")
  const writes = join(copy, "apps/writes")
  for (const [project, file, path, settings, inherited] of [
    [copy, "item/request/list.ts", "groupName", "{ maxLength: 40 }", "{ maxLength: 80 }"],
    [writes, "group/request/create.ts", "groups.items.name", "{ maxLength: 40 }", "{ maxLength: 80 }"],
    [copy, "item/request/update.ts", "items.adjustment", "{ min: -4, max: 8, nullable: false }", "{ min: -8, max: 12 }"],
  ]) {
    const target = join(directory, file)
    const source = readFileSync(target, "utf8")
    const current = plan(project)
    writeFileSync(target, source.replace(".with(" + settings + ")", ""))
    const original = plan(project)
    writeFileSync(target, "\n" + source.replace(settings, inherited))
    assert.deepEqual(changes(copy, original, plan(project)), [])
    writeFileSync(target, source)
    const report = compare(copy, original, current)
    assert.equal(report.migration.structureChanged, false)
    assert.deepEqual(report.migration.proposals, [])
    assert.deepEqual(report.changes.map(c => c.aspect), ["inputConstraints"])
    const [{ before, after, id, operationIds }] = report.changes
    assert.deepEqual(operationIds, [id])
    assert.equal(before[path].fieldId, after[path].fieldId)
    assert.equal(after[path].optional, project !== writes)
    if (path === "items.adjustment") {
      const limits = field => [field.min, field.max, field.nullable]
      assert.deepEqual(limits(before[path]), [-8, 12, true])
      assert.deepEqual(limits(after[path]), [-4, 8, false])
    } else {
      assert.deepEqual([before[path].maxLength, after[path].maxLength], [80, 40])
    }
    if (id === page.operationId) {
      const delivery = compareScopes(copy, original, current, approval(original, [page]), approval(current, [page]))
      assert.deepEqual(delivery.changes.map(c => c.aspect), ["contract"])
      const [change] = delivery.changes
      assert.deepEqual(change.before.output, change.after.output)
      assert.equal(change.after.input.fields[1].maxLength, 40)
    }
  }
})

test("编写时和正式编译都拒绝放宽、错源、错误顺序和不能证明的响应收紧", async t => {
  const copy = copyProject(t)
  const directory = "modules/inventory/api/web/item/"
  const file = directory + "request/update.ts"
  const original = readFileSync(join(copy, file), "utf8")
  const settings = "{ min: -4, max: 8, nullable: false }"
  await using session = new Compiler({ tsconfig: join(copy, "tsconfig.json"), entry: "src/main.ts" })
  for (const [from, to, marked, reason] of [
    [settings, "{ min: -9 }", "{ min: -9 }", /上下限/],
    [settings, "{ max: 13 }", "{ max: 13 }", /上下限/],
    [settings, "{ min: 5, max: 4 }", "{ min: 5, max: 4 }", /上下限/],
    [settings, "{ nullable: false, maxLength: 4 }", "{ nullable: false, maxLength: 4 }", /maxLength/],
    [settings, "{ min: 1.0000000000000001 }", "1.0000000000000001", /十进制整数/],
    [settings, "{}", "{}", /至少一项/],
    ["fields.adjustment", "fields.quantity", "quantity", /必须来自/],
    [".with(" + settings + ").optional()", ".optional().with(" + settings + ")", "Item.fields.adjustment.optional()", /末尾/],
    [settings + ").optional()", settings + ")", "adjustment: Item.fields.adjustment.with(" + settings + ")", /须可选/],
  ]) {
    const text = original.replace(from, to)
    const { diagnostics } = await session.analyze({ revision: to, edits: [{ file, text }] })
    const [error] = diagnostics
    assert.equal(error.span.file, file)
    assert.equal(text.slice(error.span.start, error.span.end), marked)
    assert.match(error.message, reason)
    if (to === "{ max: 13 }") {
      writeFileSync(join(copy, file), text)
      const [actual] = failure(copy, "source").diagnostics
      assert.deepEqual([actual.code, actual.span, actual.message], [error.code, error.span, error.message])
      writeFileSync(join(copy, file), original)
    }
  }
  const list = join(copy, directory, "request/list.ts")
  const source = readFileSync(list, "utf8")
  writeFileSync(list, source.replace("maxLength: 40", "nullable: true"))
  const [widened] = failure(copy, "source").diagnostics
  assert.equal(resolve(copy, widened.span.file), list)
  assert.match(readFileSync(list, "utf8").slice(widened.span.start, widened.span.end), /nullable|true/)
  writeFileSync(list, source.replace("maxLength: 40", "maxLength: 81"))
  assert.match(failure(copy, "source").diagnostics[0].message, /原文本上限/)
  writeFileSync(list, source)
  const row = join(copy, directory, "response/list-row.ts")
  writeFileSync(row, readFileSync(row, "utf8").replace("Item.fields.itemName", "Item.fields.itemName.with({ maxLength: 40 })"))
  assert.match(failure(copy, "source").diagnostics[0].message, /响应必须直接投影/)
})

const groups = {
  operationId: "b80dc843-59db-40b1-b014-f06ae8c4f14e",
  input: ["cursor", "pageSize"],
  output: ["list.groupId", "list.name", "list.itemCount", "list.totalQuantity",
    "list.items.itemId", "list.items.name", "list.items.quantity", "list.hasMore", "next"],
}

test("游标候选分别批准父页和组内预览，只交付当前查询声明的额外错误", t => {
  const source = plan(sample)
  const value = candidate(t, source, approval(source, [groups]))
  const [query] = value.operations
  assert.deepEqual(query.input, { kind: "cursorPage", minPageSize: 1, defaultPageSize: 20, maxPageSize: 100 })
  const name = { name: "name", kind: "text", nullable: false, maxLength: 80 }
  assert.deepEqual(query.output, {
    kind: "cursorPage", name: "list", maxItems: 100,
    fields: [{ name: "groupId", kind: "uuid", nullable: false }, name],
    count: { name: "itemCount", kind: "int64", nullable: false, min: "1" },
    sum: { name: "totalQuantity", kind: "int64", nullable: false, min: "-9223372036854775808" },
    preview: { name: "items", maxItems: 2, fields: [
      { name: "itemId", kind: "uuid", nullable: false }, name,
      { name: "quantity", kind: "integer", nullable: false, min: 0 },
    ] },
    hasMore: { name: "hasMore", kind: "boolean", nullable: false },
    next: { name: "next", kind: "text", nullable: true, maxLength: 4096 },
  })
  assert.doesNotMatch(JSON.stringify(value), /enabled|groupName|itemName|fieldId|foreignKey|orderBy|conditions|span/)
  const [ordinary, grouped] = candidate(t, source, approval(source, [groups, page])).operations
  assert.equal(ordinary.errors.length, 7)
  assert.deepEqual(grouped.errors, [...ordinary.errors, "INCOMPLETE_GROUP"])
  assert.deepEqual(grouped, query)
  const reversed = { ...groups, input: groups.input.toReversed(), output: groups.output.toReversed() }
  assert.deepEqual(candidate(t, source, approval(source, [reversed])), value)
  for (const [change, reason] of [
    [{ input: ["pageIndex", "pageSize"] }, /cursor/],
    [{ input: ["cursor", "cursor"] }, /pageSize/],
    [{ output: groups.output.slice(0, -1) }, /next/],
    [{ output: groups.output.filter(path => path !== "list.items.name") }, /list\.items\.name/],
    [{ output: groups.output.filter(path => path !== "list.itemCount") }, /list\.itemCount/],
    [{ output: [...groups.output, "total"] }, /未声明/],
  ]) candidate(t, source, approval(source, [{ ...groups, ...change }]), reason)
})

test("重读游标计划时核对同一外键、合计、稳定排序和预览数组名称", t => {
  const source = plan(sample)
  for (const [edit, reason] of [
    [q => { q.preview.key.field = "itemId" }, /同一外键/],
    [q => { q.aggregate.sum.field = "adjustment" }, /非空普通整数/],
    [q => { q.preview.orderBy.pop() }, /主键/],
    [q => { q.preview.itemsName = q.aggregate.sumName }, /公开名称冲突/],
    [q => { q.page.defaultPageSize = 101 }, /页长/],
  ]) {
    const changed = structuredClone(source)
    edit(changed.operations.find(o => o.id === groups.operationId).action)
    changed.buildId = createHash("sha256").update(JSON.stringify({ ...changed, buildId: "" })).digest("hex")
    candidate(t, changed, approval(changed, [groups]), reason)
  }
})

test("游标交付差异追溯主外键和合计来源，预览改名、限量和声明错误单独核准", t => {
  const copy = copyProject(t)
  const before = plan(copy)
  const scope = approval(before, [groups])
  const delivery = (after, selection = groups) =>
    compareScopes(copy, before, after, scope, approval(after, [selection])).changes
  const inventory = join(copy, "modules/inventory")
  const groupFile = join(inventory, "api/web/group/list.ts")
  const group = readFileSync(groupFile, "utf8")
  writeFileSync(groupFile, "\n" + group)
  assert.deepEqual(delivery(plan(copy)), [])
  writeFileSync(groupFile, group.replace("item.quantity > 0", "item.quantity > 7")
    .replace('item.quantity, "asc"', 'item.quantity, "desc"'))
  const conditions = delivery(plan(copy))
  assert.deepEqual(conditions.map(c => c.aspect), ["filter", "previewOrder"])
  assert.equal(conditions[0].after[1].value, 7)
  assert.equal(conditions[1].after[0].direction, "desc")

  const row = join(inventory, "api/web/group/response/list-row.ts")
  const response = readFileSync(row, "utf8")
  writeFileSync(row, response.replace("previewSize = 2", "previewSize = 3").replace("items:", "recent:"))
  writeFileSync(groupFile, group.replaceAll("INCOMPLETE_GROUP", "MISSING_PARTS").replace("items:", "recent:"))
  const changed = plan(copy)
  candidate(t, changed, approval(changed, [groups]), /list\.recent/)
  const renamed = { ...groups, output: groups.output.map(p => p.replace(".items.", ".recent.")) }
  const delta = delivery(changed, renamed)
  assert.deepEqual(delta.map(c => c.aspect), ["contract", "error", "itemsName", "previewLimit"])
  assert.equal(delta[0].after.output.preview.maxItems, 3)
  assert.equal(delta[0].after.errors.at(-1), "MISSING_PARTS")

  writeFileSync(row, response)
  writeFileSync(groupFile, group)
  const parent = join(inventory, "model/group.ts")
  const child = join(inventory, "model/item.ts")
  const parentFieldId = "794b8233-04bc-4cee-9bc2-65d6a5ad0089"
  const foreignFieldId = "f87fdb7a-f15e-4098-b007-dcf3b95f6a4e"
  const sumFieldId = "846ea858-17fc-420e-958a-cca9bc65fa22"
  const id = (model, field) => before.models.find(m => m.name === model).fields.find(f => f.name === field).id
  writeFileSync(parent, readFileSync(parent, "utf8").replace(id("Group", "groupId"), parentFieldId))
  writeFileSync(child, readFileSync(child, "utf8").replace(id("Item", "groupId"), foreignFieldId)
    .replace(id("Item", "quantity"), sumFieldId))
  const sources = delivery(plan(copy))
  assert.deepEqual(sources.map(c => c.aspect), [
    "aggregate", "filter", "join", "order", "output", "previewKey", "previewOrder", "previewOutput",
  ])
  assert.equal(sources[0].after.sum.fieldId, sumFieldId)
  assert.equal(sources[2].after.key.fieldId, parentFieldId)
  assert.equal(sources[2].after.foreignKey.fieldId, foreignFieldId)
})

function filteredPage(t) {
  const copy = copyProject(t, ["apps/reads"])
  const project = join(copy, "apps/reads")
  const baseline = plan(project)
  const op = baseline.operations.find(o => o.name === "itemWebFilteredPage")
  const file = resolve(project, op.span.file)
  const request = join(copy, "modules/inventory/api/web/item/request/filtered-page.ts")
  return { copy, project, baseline, op, file, request }
}

test("分页逐项保留筛选位置，独立批准后分别交付必填性和可空性", t => {
  const { project, baseline, op } = filteredPage(t)
  const text = span => readFileSync(resolve(project, span.file), "utf8").slice(span.start, span.end)
  const fields = op.action.filters
  assert.deepEqual(fields.map(f => [f.input, f.required, text(f.span), text(f.inputSpan), text(f.field.span)]), [
    ["groupId", true, "where", "input.groupId", "row.groupId"],
    ["enabled", true, "where", "input.enabled", "row.enabled"],
    ["memo", undefined, "wherePresent", "input.memo", "row.memo"],
  ])
  assert.ok(fields.every(f => f.operator === "equal" && f.field.model === "Item" && f.field.via === null))
  assert.deepEqual(candidate(t, baseline, approval(baseline, [one, keys, top])).operations.map(o => o.operationId),
    [one, keys, top].map(o => o.operationId))
  const result = candidate(t, baseline, approval(baseline, [filtered]))
  assert.deepEqual(result.operations.map(o => o.operationId), [op.id])
  const [{ input, output }] = result.operations
  assert.deepEqual(input.fields, [
    { name: "groupId", kind: "uuid", nullable: false, optional: false },
    { name: "enabled", kind: "boolean", nullable: false, optional: false },
    { name: "memo", kind: "text", nullable: true, maxLength: 200, optional: true },
  ])
  assert.deepEqual(output.fields.map(f => "list." + f.name), list)
  assert.deepEqual(output.total, { name: "total", kind: "int64", nullable: false, min: "0" })
  assert.doesNotMatch(JSON.stringify(result), /"Group"|"reference"|"modelId"|"fieldId"|"join"/)
  const incomplete = { ...filtered, input: filtered.input.slice(0, -1) }
  candidate(t, baseline, approval(baseline, [incomplete]), /筛选输入未获准/)
})

test("分页差异区分可省略和可空，排除 null 不改变模型与读回", t => {
  const { copy, project, baseline, op, file, request } = filteredPage(t)
  const source = readFileSync(file, "utf8")
  const contract = readFileSync(request, "utf8")
  const scope = approval(baseline, [filtered])
  const delivery = next => compareScopes(copy, baseline, next, scope, approval(next, [filtered])).changes
  writeFileSync(request, contract.replace("memo.optional()", "memo.with({ nullable: false }).optional()"))
  const narrower = plan(project)
  const report = compare(copy, baseline, narrower)
  assert.equal(report.migration.structureChanged, false)
  assert.deepEqual(report.changes.map(c => [c.id, c.aspect]), [[op.id, "inputConstraints"]])
  const [{ before, after }] = report.changes
  assert.deepEqual([before.memo.optional, before.memo.nullable, after.memo.optional, after.memo.nullable],
    [true, true, true, false])
  compareScopes(copy, baseline, narrower, scope, scope, /构建版本/)
  const narrowed = delivery(narrower)
  assert.deepEqual(narrowed.map(c => c.aspect), ["contract"])
  assert.deepEqual(narrowed[0].after.input.fields[2],
    { name: "memo", kind: "text", nullable: false, maxLength: 200, optional: true })
  assert.deepEqual(narrowed[0].after.output, narrowed[0].before.output)

  writeFileSync(request, contract.replace("fields.enabled,", "fields.enabled.optional(),"))
  writeFileSync(file, source.replace("where(row => row.enabled === input.enabled)",
    "wherePresent(input.enabled, (row, enabled) => row.enabled === enabled)"))
  const optional = plan(project)
  const delta = changes(copy, baseline, optional)
  assert.deepEqual(delta.map(c => c.aspect), ["filter", "inputConstraints"])
  assert.deepEqual([delta[0].before[1].required, delta[0].after[1].required], [true, false])
  assert.deepEqual([delta[1].before.enabled.optional, delta[1].after.enabled.optional], [false, true])
  const target = baseline.models.find(m => m.name === "Group")
  assert.deepEqual(delta[0].before[0].source.reference,
    { modelId: target.id, fieldId: target.fields.find(f => f.kind === "primaryKey").id })
  const changed = delivery(optional)
  assert.deepEqual(changed.map(c => c.aspect), ["contract", "filter"])
  assert.deepEqual(changed[0].after.input.fields[1],
    { name: "enabled", kind: "boolean", nullable: false, optional: true })

  writeFileSync(request, contract.replace("memo.optional()", "memo"))
  writeFileSync(file, source.replace("wherePresent(input.memo, (row, memo) => row.memo === memo)",
    "where(row => row.memo === input.memo)"))
  const requiredMemo = plan(project)
  const required = changes(copy, baseline, requiredMemo).find(c => c.aspect === "inputConstraints")
  assert.deepEqual([required.after.memo.optional, required.after.memo.nullable], [false, true])
  assert.deepEqual(delivery(requiredMemo)[0].after.input.fields[2],
    { name: "memo", kind: "text", nullable: true, maxLength: 200, optional: false })
})

test("分页编写时和正式编译都拒绝跳过必填项、捕获及错源", async t => {
  const { project, op, file } = filteredPage(t)
  const original = readFileSync(file, "utf8")
  const enabled = "where(row => row.enabled === input.enabled)"
  await using compiler = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  assert.deepEqual((await compiler.analyze({ revision: "base" })).diagnostics, [])
  for (const [from, to, fragment] of [
    [enabled, "wherePresent(input.enabled, (row, enabled) => row.enabled === enabled)", "wherePresent"],
    ["wherePresent(input.memo, (row, memo) => row.memo === memo)", "where(row => row.memo === input.memo)", "where"],
    ["row.memo === memo", "row.memo === input.memo", "input.memo"],
    ["row.groupId", "row.itemId", "input.groupId"],
    [enabled, enabled + "." + enabled, "input.enabled"],
    ["row.enabled === input.enabled", "row.enabled === true", "true"],
  ]) {
    const text = original.replace(from, to)
    const { diagnostics } = await compiler.analyze({ revision: to, edits: [{ file: op.span.file, text }] })
    const [error] = diagnostics
    assert.equal(error.span.file, op.span.file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, error.message)
    if (fragment === "wherePresent") {
      writeFileSync(file, text)
      const [formal] = failure(project, "source").diagnostics
      assert.deepEqual([formal.code, formal.span, formal.message], [error.code, error.span, error.message])
      writeFileSync(file, original)
    }
  }
})

test("可选筛选按原请求字段取值，别名声明顺序和同名回调参数不改变合同", t => {
  const { copy, project, op, file, request } = filteredPage(t)
  writeFileSync(request, readFileSync(request, "utf8").replace("fields.enabled,", "fields.enabled.optional(),"))
  const direct = readFileSync(file, "utf8").replace("where(row => row.enabled === input.enabled)",
    "wherePresent(input.enabled, (row, enabled) => row.enabled === enabled)")
  writeFileSync(file, direct)
  const before = plan(project)
  const alias = direct.replace("    return db.select",
    "    const memo = input.memo\n    const active = input.enabled\n    return db.select")
    .replace("wherePresent(input.enabled,", "wherePresent(active,").replace("wherePresent(input.memo,", "wherePresent(memo,")
  writeFileSync(file, alias)
  const after = plan(project)
  const filters = plan => plan.operations.find(o => o.id === op.id).action.filters
  const text = span => alias.slice(span.start, span.end)
  assert.ok(filters(before).every(f => !("inputAlias" in f)))
  assert.deepEqual(filters(after).slice(1).map(f =>
    [f.input, text(f.inputAlias.span), text(f.inputAlias.sourceSpan), text(f.inputSpan), text(f.field.span)]), [
    ["enabled", "active", "input.enabled", "active", "row.enabled"],
    ["memo", "memo", "input.memo", "memo", "row.memo"],
  ])
  assert.notEqual(before.buildId, after.buildId)
  assert.deepEqual(changes(copy, before, after), [])
  const scope = approval(before, [filtered])
  const next = approval(after, [filtered])
  candidate(t, after, scope, /构建版本/)
  assert.deepEqual(candidate(t, before, scope).operations, candidate(t, after, next).operations)
  assert.deepEqual(compareScopes(copy, before, after, scope, next).changes, [])

  for (const edit of [
    fields => {
      const { input, inputSpan, ...condition } = fields[0]
      fields[0] = { input, inputSpan, inputAlias: fields[1].inputAlias, ...condition }
    },
    ([, enabled, memo]) => { memo.inputAlias.sourceSpan.end = enabled.inputAlias.span.start + 1 },
    ([key, enabled]) => { enabled.inputAlias.sourceSpan.end = key.span.end },
    ([, enabled]) => { enabled.inputAlias.sourceSpan.file = "other.ts" },
    ([, enabled]) => { enabled.inputAlias.span = op.span },
  ]) {
    const changed = structuredClone(after)
    edit(filters(changed))
    changed.buildId = createHash("sha256").update(JSON.stringify({ ...changed, buildId: "" })).digest("hex")
    candidate(t, changed, approval(changed, [filtered]), /别名须在筛选之前/)
  }
  const lossy = alias.replace("wherePresent(active,", "wherePresent(active || undefined,")
  writeFileSync(file, lossy)
  const [error] = failure(project, "source").diagnostics
  assert.equal(lossy.slice(error.span.start, error.span.end), "active || undefined")
  assert.match(error.suggestion, /直接传入 input\.enabled/)
})

test("可选筛选诊断指向改值、错源或捕获的原处，编写时与正式编译一致", async t => {
  const { project, op, file } = filteredPage(t)
  const source = readFileSync(file, "utf8")
  const alias = source.replace("    return db.select", "    const memo = input.memo\n    return db.select")
    .replace("wherePresent(input.memo,", "wherePresent(memo,")
  await using compiler = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  assert.deepEqual((await compiler.analyze({ revision: "direct" })).diagnostics, [])
  const analyze = (revision, text) => compiler.analyze({ revision, edits: [{ file: op.span.file, text }] })
  assert.deepEqual((await analyze("alias", alias)).diagnostics, [])
  for (const [name, text, fragment, reason] of [
    ["null", alias.replace("input.memo", "input.memo ?? undefined"), "input.memo ?? undefined", /缺项/],
    ["empty", source.replace("input.memo,", "input.memo || undefined,"), "input.memo || undefined", /缺项/],
    ["wrong", alias.replace("input.memo", "input.groupId"), "input.groupId", /可选请求字段/],
    ["mutable", alias.replace("const memo", "let memo"), "let memo = input.memo", /const/],
    ["unused", alias.replace("wherePresent(memo,", "wherePresent(input.memo,"), "memo", /没有用于/],
    ["capture", alias.replace("(row, memo)", "(row, value)"), "memo", /捕获/],
    ["undefined", source.replace("input.memo,", "undefined,"), "undefined", /声明/],
  ]) {
    const { diagnostics } = await analyze(name, text)
    const [error] = diagnostics
    assert.equal(error.span.file, op.span.file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment)
    assert.match(error.message, reason)
    if (name === "wrong") {
      const [use] = error.related
      assert.equal(use.span.start, text.indexOf("wherePresent(memo,") + "wherePresent(".length)
    }
    if (name === "empty" || name === "null") assert.match(error.suggestion, /直接传入 input\.memo/)
    writeFileSync(file, text)
    assert.deepEqual(failure(project, "source").diagnostics, diagnostics)
    writeFileSync(file, source)
  }
})

test("丢弃查询条件时标记实际调用，普通同名方法不能冒充 SDK", t => {
  const { project, file } = filteredPage(t)
  const source = readFileSync(file, "utf8").replace("api, db,", "api, db as store,").replace("db.select", "store.select")
  const query = "const query = store.select(ItemWebReadRow).from(Item)"
  const where = "query.where(row => row.enabled === input.enabled)"
  const present = "query.wherePresent(input.memo, (row, memo) => row.memo === memo)"
  for (const [statement, call] of [[where, where], [present, present], ["const unused = " + where, where]]) {
    const text = source.replace("return store.select", query + "\n    " + statement + "\n    return store.select")
    writeFileSync(file, text)
    const [error] = failure(project, "source").diagnostics
    assert.equal(text.slice(error.span.start, error.span.end), call)
    assert.match(error.suggestion, /从 db.select 连续写到查询终点/)
  }
  writeFileSync(file, source.replace("return store.select",
    "const query = { where() { return 1 } }\n    query.where()\n    return store.select"))
  const [ordinary] = failure(project, "source").diagnostics
  assert.doesNotMatch(ordinary.message, /丢弃/)
})

test("重读分页计划不接受删改必填性、重复输入、可空包含或超限", t => {
  const { copy, baseline, op } = filteredPage(t)
  for (const [edit, reason] of [
    [filters => { delete filters[1].required }, /wherePresent/],
    [filters => { [filters[0], filters[1]] = [filters[1], filters[0]] }, /位置/],
    [filters => { filters[2].operator = "includes" }, /严格等值/],
    [filters => { filters[2].input = "enabled" }, /重复/],
    [filters => { filters[0].input = "pageIndex" }, /公共分页字段/],
    [filters => { filters[1].inputSpan = filters[0].inputSpan }, /位置/],
    [filters => { filters.push(...Array(60).fill(filters[0])) }, /64 个字段/],
    [filters => { filters[0].field.via = "groupId" }, /关联键/],
  ]) {
    const revised = structuredClone(baseline)
    edit(revised.operations.find(o => o.id === op.id).action.filters)
    revised.buildId = createHash("sha256").update(JSON.stringify({ ...revised, buildId: "" })).digest("hex")
    const result = diff(copy, baseline, revised)
    assert.equal(result.status, 2, result.stderr)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, reason)
  }
})

test("重读时排序不能冒用声明、筛选、其他排序字段或限量位置", t => {
  const { copy, baseline } = filteredPage(t)
  for (const [selection, edit, reason] of [
    [filtered, q => { q.orderBy[0].span = q.filters.at(-1).span }, /筛选须在排序之前/],
    [filtered, (q, op) => { q.orderBy[0].span = op.span }, /排序调用与字段位置/],
    [filtered, q => { q.orderBy[0].field.model = "Group" }, /跨模型/],
    [filtered, q => { q.orderBy[0].field.field = "enabled" }, /布尔/],
    [keys, q => { q.orderBy[0].span = q.bound.key.span }, /匹配条件之后/],
    [top, q => { q.orderBy[1].field.span = q.orderBy[0].field.span }, /排序调用与字段位置/],
    [top, q => { q.bound.span = q.orderBy.at(-1).field.span }, /排序调用与字段位置/],
    [top, (q, op) => { q.bound.span = op.execute }, /limit 参数位置/],
    [top, q => { q.orderBy[0].field.field = "missing" }, /没有字段/],
    [top, q => { q.orderBy.pop() }, /主键/],
  ]) {
    const next = structuredClone(baseline)
    const op = next.operations.find(o => o.id === selection.operationId)
    edit(op.action, op)
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    const result = diff(copy, baseline, next)
    assert.equal(result.status, 2, result.stderr)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, reason)
  }
})

test("分页候选只交付完整公开路径、可空性、总数精度和实际页长限制", t => {
  const copy = copyProject(t)
  const before = plan(copy)
  assert.ok(!("exists" in before.operations.find(op => op.id === page.operationId).action))
  const scope = approval(before, [page])
  const value = candidate(t, before, scope)
  assert.doesNotMatch(JSON.stringify(value), /groupId|itemName|itemWebUpdate|groupWebList|"filter"|"orderBy"|"via"/)
  const [{ input, output }] = value.operations
  assert.deepEqual(input, {
    kind: "page", minPageIndex: 1, defaultPageIndex: 1, maxPageIndex: Number.MAX_SAFE_INTEGER,
    minPageSize: 1, defaultPageSize: 20, maxPageSize: 100, maxOffset: 100000,
    fields: [
      { name: "enabled", kind: "boolean", nullable: false, optional: true },
      { name: "groupName", kind: "text", nullable: false, maxLength: 40, optional: true },
    ],
  })
  assert.deepEqual(output.total, { name: "total", kind: "int64", nullable: false, min: "0" })
  assert.deepEqual(output.fields.map(f => f.name), ["itemId", "name", "groupName", "quantity", "memo", "version"])
  assert.deepEqual(output.fields[2], { name: "groupName", kind: "text", nullable: false, maxLength: 80 })
  assert.deepEqual(output.fields[4], { name: "memo", kind: "text", nullable: true, maxLength: 200 })
  for (const changed of [
    { input: page.input.slice(1) }, { input: page.input.slice(0, 3) },
    { output: page.output.slice(0, -1) }, { output: [...page.output, "list.groupId"] },
  ]) candidate(t, before, approval(before, [{ ...page, ...changed }]), /分页|批准/)

  const file = join(copy, "modules/inventory/api/web/item/request/list.ts")
  const source = readFileSync(file, "utf8")
  const setOptions = options => writeFileSync(file, source.replace("}) {}", "}, " + options + ") {}"))
  setOptions("{ maxPageSize: 10, defaultPageSize: 5 }")
  const after = plan(copy)
  const approved = approval(after, [page])
  const [updated] = candidate(t, after, approved).operations
  assert.deepEqual([updated.input.defaultPageSize, updated.input.maxPageSize, updated.output.maxItems], [5, 10, 10])
  assert.deepEqual(compareScopes(copy, before, after, scope, approved).changes.map(c => c.aspect),
    ["contract", "defaultPageSize", "maxPageSize"])
  setOptions("{ maxPageSize: 10 }")
  const [invalid] = failure(copy, "source").diagnostics
  assert.equal(invalid.code, "NUI2001")
  assert.equal(resolve(copy, invalid.span.file), file)
  assert.match(invalid.message, /默认值/)
})

test("分页公开形状未变时，关联两端换身份或筛选条件变化仍需复核", t => {
  const copy = copyProject(t)
  const before = plan(copy)
  const scope = approval(before, [page])
  const changes = () => {
    const after = plan(copy)
    const report = compareScopes(copy, before, after, scope, approval(after, [page]))
    for (const change of report.changes) assert.deepEqual(change.operationIds, [page.operationId])
    return report.changes
  }
  const directory = join(copy, "modules/inventory")
  for (const [model, id, end] of [
    ["item", "50575f87-8175-4e56-b56f-340125b753de", 0],
    ["group", "9f47d38a-4e00-48e7-9929-eff06dd38027", 1],
  ]) {
    const file = join(directory, "model", model + ".ts")
    const original = readFileSync(file, "utf8")
    writeFileSync(file, original.replace(id, "5d28de10-3bd7-41d7-a7a8-89e81bd6d0ae"))
    const delta = changes()
    assert.deepEqual(delta.map(change => change.aspect), ["filter", "order", "output"])
    assert.equal(delta[0].before[1].source.join[end], id)
    writeFileSync(file, original)
  }
  const file = join(directory, "api/web/item/list.ts")
  writeFileSync(file, readFileSync(file, "utf8").replace(".includes(name)", " === name"))
  assert.deepEqual(changes().map(change => change.aspect), ["filter"])
})

// 两个角色引用同一列，原有筛选和排序仍沿非空外键。
function pageWithBackup(t) {
  const copy = copyProject(t)
  const dir = join(copy, "modules/inventory")
  const item = join(dir, "model/item.ts")
  const group = join(dir, "model/group.ts")
  const row = join(dir, "api/web/item/response/list-row.ts")
  const backupId = "ab3ac8ca-e72a-41e8-8292-81e731be2c66"
  const key = "backupId: Field.reference(() => Group)"
  const model = readFileSync(item, "utf8").replace("Model({", `Model({
  /** @nowuiId ${backupId} */
  ${key},`)
  const response = readFileSync(row, "utf8").replace("export class", `
export const backupName = Field.via(Item.fields.backupId, Group.fields.groupName)
const backupPath = Field.via(Item.fields.backupId, Group.fields.treePath)
export class`).replace("  groupName,", "  groupName, backupName, backupPath,")
  writeFileSync(group, readFileSync(group, "utf8").replace("maxLength: 512", "maxLength: 512, nullable: true"))
  writeFileSync(row, response)
  writeFileSync(item, model.replace(key, "backupId: Field.reference(() => Group, { nullable: true })"))
  return { copy, dir, item, model, backupId }
}

test("分页按各自外键角色推导可空性，目标可空时仍能识别外键读取要求", t => {
  const { copy, item, model, backupId } = pageWithBackup(t)
  const optional = plan(copy)
  const output = [...page.output, "list.backupName", "list.backupPath"]
  candidate(t, optional, approval(optional, [{ ...page, output }]), /非空外键/)
  const group = optional.models.find(m => m.name === "Group")
  const target = group.fields.find(f => f.name === "groupName")
  assert.equal(target.nullable, false)
  writeFileSync(item, model)
  const delta = changes(copy, plan(copy), optional)
  assert.deepEqual(delta.map(c => c.aspect), ["nullable", "output"])
  const [field, result] = delta
  assert.equal(field.id, backupId)
  assert.deepEqual(field.operationIds, [page.operationId])
  const source = (fields, name) => fields.find(p => p.name === name).source
  const original = source(result.after, "groupName")
  assert.equal(original.nullable, false)
  assert.notEqual(original.join[0], backupId)
  assert.equal(source(result.after, "backupName").fieldId, target.id)
  for (const [name, nullable] of [["backupName", false], ["backupPath", true]]) {
    const prior = source(result.before, name)
    const backup = source(result.after, name)
    assert.equal(prior.nullable, nullable)
    assert.deepEqual(backup, { ...prior, nullable: true, requiredReadKeyId: backupId })
    assert.deepEqual(backup.join, [backupId, group.fields.find(f => f.kind === "primaryKey").id])
  }
})

test("可空关联只作展示，重读计划拒绝错角色、错目标和丢失的关联", async t => {
  const { copy } = pageWithBackup(t)
  const baseline = plan(copy)
  for (const [patch, reason] of [
    [{ via: "itemId" }, /关联键/],
    [{ via: null }, /跨模型/],
    [{ model: "Item", field: "itemName" }, /关联键/],
  ]) {
    const next = structuredClone(baseline)
    const op = next.operations.find(o => o.id === page.operationId)
    Object.assign(op.action.projection.find(p => p.name === "backupName").field, patch)
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    const result = diff(copy, baseline, next)
    assert.equal(result.status, 2)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, reason)
  }
  const file = baseline.operations.find(o => o.id === page.operationId).span.file
  const path = resolve(copy, file)
  const source = readFileSync(path, "utf8").replace("groupName, ItemWebListRow", "groupName, backupName, ItemWebListRow")
  await using editor = new Compiler({ tsconfig: join(copy, "tsconfig.json"), entry: "src/main.ts" })
  assert.deepEqual((await editor.analyze({ revision: "display" })).diagnostics, [])
  for (const [old, replacement, reason] of [
    ["groupName).includes(name)", "backupName) === name", /可空外键筛选/],
    ['groupName), "asc"', 'backupName), "asc"', /关联排序/],
  ]) {
    const text = source.replace(old, replacement)
    const { diagnostics } = await editor.analyze({ revision: replacement, edits: [{ file, text }] })
    writeFileSync(path, text)
    const [error] = failure(copy, "source").diagnostics
    assert.deepEqual(error.span, diagnostics[0].span)
    assert.match(error.message, reason)
    assert.equal(text.slice(error.span.start, error.span.end), "backupName")
  }
})

test("父子创建与集合更新不能借用可空展示外键", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const before = plan(project)
  const file = join(copy, "modules/inventory/model/item.ts")
  const source = readFileSync(file, "utf8")
  writeFileSync(file, source.replace("Field.reference(() => Group)", "Field.reference(() => Group, { nullable: false })"))
  assert.match(failure(project, "source").diagnostics[0].message, /非空外键请省略/)
  writeFileSync(file, source.replace("Field.reference(() => Group)", "Field.reference(() => Group, { nullable: true })"))
  const [error] = failure(project, "source").diagnostics
  assert.match(error.message, /非空外键/)
  assert.deepEqual(error.span, before.operations[0].action.foreignKey.span)

  const { dir, copy: update } = pageWithBackup(t)
  for (const file of ["update.ts", "request/update.ts"]) {
    const path = join(dir, "api/web/item", file)
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("memo", "backupId"))
  }
  assert.match(failure(update, "source").diagnostics[0].message, /禁止写入.*外键/)
})

function existsProject(t) {
  const copy = copyProject(t, ["apps/exists"])
  const project = join(copy, "apps/exists")
  const file = join(copy, "modules/inventory/api/web/group/same-item.ts")
  return { copy, project, file, source: readFileSync(file, "utf8") }
}

const existsQueries = [
  "e779a076-c786-43c8-8562-b61a6e552eae", "fba990ab-ae7e-456a-9431-f83512439cdb",
].map(operationId => ({
  operationId, input: ["pageIndex", "pageSize"], output: ["list.groupId", "list.name", "total"],
}))

test("关联存在条件只保留在计划中，两个查询分别批准同形的公开分页字段", t => {
  const { project } = existsProject(t)
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/exists")))
  const [same, separate] = baseline.operations
  const enabled = ["enabled", "equal", true]
  const quantity = ["quantity", "greaterThan", 0]
  const fragment = span => readFileSync(resolve(project, span.file), "utf8").slice(span.start, span.end)
  for (const [op, groups] of [[same, [[enabled, quantity]]], [separate, [[enabled], [quantity]]]]) {
    const query = op.action
    assert.equal(query.model, "Group")
    assert.deepEqual(query.projection.map(p => [p.name, p.field.field]), [["groupId", "groupId"], ["name", "groupName"]])
    assert.deepEqual(query.orderBy.map(o => [o.field.field, o.direction]), [["groupId", "asc"]])
    assert.deepEqual([query.page.defaultPageSize, query.page.maxPageSize], [20, 100])
    assert.deepEqual(query.filters, [])
    assert.deepEqual(query.exists.map(g => g.conditions.map(c => [c.field.field, c.comparison, c.value])), groups)
    for (const group of query.exists) {
      assert.equal(fragment(group.span), "whereExists")
      assert.deepEqual([group.foreignKey.model, fragment(group.foreignKey.span)], ["Item", "groupId"])
      for (const term of group.conditions) assert.equal(fragment(term.field.span), "item." + term.field.field)
    }
  }

  const delivered = candidate(t, baseline, approval(baseline, existsQueries))
  assert.deepEqual(delivered.operations.map(op => op.operationId), [same.id, separate.id])
  assert.doesNotMatch(JSON.stringify(delivered), /exists|conditions|enabled|quantity|foreignKey|groupName|fieldId|modelId/)
  for (const op of delivered.operations) {
    assert.equal(op.input.kind, "page")
    assert.deepEqual(op.input.fields, [])
    assert.deepEqual(op.output, {
      kind: "page", name: "list", maxItems: 100,
      fields: [
        { name: "groupId", kind: "uuid", nullable: false },
        { name: "name", kind: "text", nullable: false, maxLength: 80 },
      ],
      total: { name: "total", kind: "int64", nullable: false, min: "0" },
    })
    assert.equal(op.errors.length, 7)
  }
  const [first] = existsQueries
  const subset = candidate(t, baseline, approval(baseline, [first]))
  assert.deepEqual(subset.operations, [delivered.operations[0]])
  candidate(t, baseline, approval(baseline, [{ ...first, input: [...first.input, "enabled"] }]), /未声明的输入/)
})

test("关联存在的差异按主外键、比较值和同项分组核对，忽略位置变化", t => {
  const { copy, project, file, source } = existsProject(t)
  const baseline = plan(project)
  const [same] = baseline.operations
  const field = (model, name) => baseline.models.find(m => m.name === model).fields.find(f => f.name === name).id
  function delta(text) {
    writeFileSync(file, text)
    const next = plan(project)
    const result = compare(copy, baseline, next)
    assert.equal(result.migration.structureChanged, false)
    const scoped = compareScopes(copy, baseline, next, approval(baseline, existsQueries), approval(next, existsQueries))
    assert.deepEqual(scoped.changes, result.changes)
    return result.changes
  }

  assert.deepEqual(delta("\n" + source), [])
  const [changed] = delta(source.replace("quantity > 0", "quantity === 7"))
  assert.deepEqual([changed.id, changed.aspect, changed.operationIds], [same.id, "exists", [same.id]])
  const [group] = changed.after
  assert.equal(group.parentModelId, baseline.models.find(m => m.name === "Group").id)
  assert.equal(group.parentKey, field("Group", "groupId"))
  assert.equal(group.foreignKey.modelId, baseline.models.find(m => m.name === "Item").id)
  assert.equal(group.foreignKey.fieldId, field("Item", "groupId"))
  const term = group.conditions[1]
  assert.deepEqual([term.source.fieldId, term.comparison, term.value], [field("Item", "quantity"), "equal", 7])

  const split = source.replace("item.enabled && ", "")
    .replace("function qualifies", "function active(row: Item) { return row.enabled }\nfunction qualifies")
    .replace(".whereExists(", ".whereExists(Item.fields.groupId, active)\n      .whereExists(")
  const [regrouped] = delta(split)
  assert.equal(regrouped.aspect, "exists")
  assert.deepEqual(regrouped.before.map(g => g.conditions.length), [2])
  assert.deepEqual(regrouped.after.map(g => g.conditions.length), [1, 1])
  assert.deepEqual(regrouped.after.flatMap(g => g.conditions), regrouped.before[0].conditions)
})

test("关联存在的计划重读拒绝空条件组、跨模型和超限，交付比较按实际使用的外键身份核对", t => {
  const { copy, project } = existsProject(t)
  const baseline = plan(project)
  const scope = approval(baseline, existsQueries)
  for (const [edit, reason] of [
    [g => { g.conditions = [] }, /1 至 64/],
    [g => { g.foreignKey.field = "itemId" }, /指向父模型/],
    [g => { g.span = baseline.operations[1].action.orderBy[0].span }, /whereExists/],
    [g => { g.conditions[0].field.model = "Group" }, /当前模型/],
    [g => { g.conditions = Array(64).fill(g.conditions[0]) }, /合计最多支持 64/],
  ]) {
    const next = structuredClone(baseline)
    edit(next.operations[1].action.exists[0])
    next.buildId = createHash("sha256").update(JSON.stringify({ ...next, buildId: "" })).digest("hex")
    candidate(t, next, approval(next, existsQueries), reason)
  }
  const child = baseline.models.find(m => m.name === "Item")
  const file = resolve(project, child.span.file)
  const foreign = child.fields.find(f => f.name === "groupId")
  const replacementFieldId = "4fbace7e-dd22-41a7-9db4-6d5271f135d6"
  writeFileSync(file, readFileSync(file, "utf8").replace(foreign.id, replacementFieldId))
  const updated = plan(project)
  const delivery = compareScopes(copy, baseline, updated, scope, approval(updated, existsQueries))
  assert.deepEqual(delivery.changes.map(c => c.id), existsQueries.map(op => op.operationId))
  for (const change of delivery.changes) {
    assert.equal(change.aspect, "exists")
    for (const group of change.after) assert.equal(group.foreignKey.fieldId, replacementFieldId)
  }
})

test("无筛选分页拒绝空请求类，关联谓词必须可判定，必需和可选条件共用上限", t => {
  const { project, file, source } = existsProject(t)
  function reject(text, fragment, reason) {
    writeFileSync(file, text)
    const [error] = failure(project, "source").diagnostics
    assert.match(error.message, reason)
    assert.equal(resolve(project, error.span.file), file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment)
    return error
  }
  const named = source.replace("request: Request.page({})", "request: Filter")
    .replace("function qualifies", "class Filter extends Request.page({}) {}\nfunction qualifies")
  const empty = reject(named, "Request.page({})", /空分页请求类/)
  assert.match(empty.suggestion, /request: Request\.page\(\{\}\)/)
  reject(source.replace(" && ", " || "), "||", /逻辑与/)
  reject(source.replace("quantity > 0", "quantity > 1e-400"), "1e-400", /十进制整数/)
  reject(source.replace("item.enabled", "item.reviewed === true"), "item.reviewed === true", /非空布尔/)
  reject(source.replace("return item.enabled", "db.update\n  return item.enabled"), "db.update", /间接使用/)
  writeFileSync(file, source.replace("Request.page({})", "Request.page({}, { defaultPageSize: 5, maxPageSize: 8 })"))
  const { page } = plan(project).operations[0].action
  assert.deepEqual([page.defaultPageSize, page.maxPageSize], [5, 8])

  const mixed = named.replace("Request.page({})", "Request.page({ name: Group.fields.groupName.optional() })")
    .replace(".orderBy(", ".wherePresent(input.name, (row, name) => row.groupName === name)\n      .orderBy(")
  const terms = count => mixed.replace("item.enabled && item.quantity > 0",
    Array.from({ length: count }, (_, i) => "item.quantity > " + i).join(" && "))
  writeFileSync(file, terms(63))
  const { filters, exists } = plan(project).operations[0].action
  assert.deepEqual(filters.map(filter => filter.input), ["name"])
  assert.equal(exists[0].conditions.length, 63)
  reject(terms(64), "whereExists", /合计最多支持 64 项/)
})

const totalsScope = {
  operationId: "0e04ef9b-82bd-4d58-985a-58b3302779d7", input: [],
  output: ["list.groupId", "list.itemCount", "list.totalQuantity"],
}

test("取全局前几组保留实际合计、排序与条件来源，版本差异区分合计别名和上限", t => {
  const copy = copyProject(t, ["apps/totals"])
  const project = join(copy, "apps/totals")
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/totals")))
  const [op] = baseline.operations
  const query = op.action
  const file = resolve(project, op.span.file)
  const source = readFileSync(file, "utf8")
  const fragment = span => source.slice(span.start, span.end)
  assert.equal(query.kind, "aggregateQuery")
  assert.deepEqual([query.model, query.result, query.limit, query.resultMaxItems], ["Item", "list", 10, 100])
  assert.deepEqual(query.conditions.map(c => [c.field.field, c.comparison, c.value]),
    [["enabled", "equal", true], ["quantity", "greaterThan", 0]])
  const { aggregate } = query
  assert.deepEqual([query.keyName, aggregate.key.field, aggregate.countName, aggregate.sumName, aggregate.sum.field],
    ["groupId", "groupId", "itemCount", "totalQuantity", "quantity"])
  assert.deepEqual([query.whereSpan, aggregate.span, query.limitSpan, op.execute].map(fragment),
    ["where", "groupBy", "10", "list"])
  assert.deepEqual(query.orderBy.map(term => [term.kind, term.direction, fragment(term.span)]), [
    ["sum", "desc", "db.value(item, ItemTotals.fields.totalQuantity)"],
    ["key", "asc", "item.groupId"],
  ])
  const approved = approval(baseline, [totalsScope])
  const value = candidate(t, baseline, approved)
  const [delivered] = value.operations
  assert.deepEqual(delivered.input, { kind: "none" })
  assert.deepEqual(delivered.output, {
    kind: "list", name: "list", maxItems: 10,
    fields: [
      { name: "groupId", kind: "uuid", nullable: false },
      { name: "itemCount", kind: "int64", nullable: false, min: "1" },
      { name: "totalQuantity", kind: "int64", nullable: false, min: "-9223372036854775808" },
    ],
  })
  assert.deepEqual(delivered.errors, ["INVALID_INPUT", "LIMIT", "FORBIDDEN", "BUILD_MISMATCH",
    "DATABASE_UNVERIFIED", "OVERLOADED", "EXECUTION_FAILED"])
  assert.doesNotMatch(JSON.stringify(value), /aggregate|conditions|orderBy|enabled|fieldId|reference|modelId|span/)
  const delivery = (next, selection = totalsScope) =>
    compareScopes(copy, baseline, next, approved, approval(next, [selection])).changes

  writeFileSync(file, source.replaceAll("totalQuantity", "totalUnits").replace("limit(10)", "limit(4)")
    .replace("quantity > 0", "quantity > 7"))
  const renamed = plan(project)
  const report = compare(copy, baseline, renamed)
  assert.equal(report.migration.structureChanged, false)
  assert.deepEqual(report.changes.map(change => change.aspect), ["aggregate", "filter", "limit"])
  const [output, filter, limit] = report.changes
  assert.equal(output.after.sumName, "totalUnits")
  const quantity = baseline.models.find(m => m.name === "Item").fields.find(f => f.name === "quantity")
  assert.equal(output.after.sum.fieldId, quantity.id)
  assert.equal(filter.after[1].value, 7)
  assert.equal(limit.after, 4)
  candidate(t, renamed, approval(renamed, [totalsScope]), /list\.totalUnits/)
  const updated = delivery(renamed, { ...totalsScope, output: ["list.groupId", "list.itemCount", "list.totalUnits"] })
  assert.deepEqual(updated.map(c => c.aspect), ["aggregate", "contract", "filter", "limit"])
  assert.equal(updated[1].after.output.maxItems, 4)
  assert.equal(updated[1].after.output.fields[2].name, "totalUnits")

  writeFileSync(file, source)
  const model = resolve(project, quantity.span.file)
  const originalModel = readFileSync(model, "utf8")
  const replacement = "237c6efb-025a-4a7e-9d33-6ceb43977664"
  writeFileSync(model, originalModel.replace(quantity.id, replacement))
  const redirected = plan(project)
  const affected = changes(copy, baseline, redirected).filter(c => c.id === op.id)
  assert.deepEqual(delivery(redirected), affected)
  assert.deepEqual(affected.map(c => c.aspect), ["aggregate", "filter", "order"])
  assert.equal(affected[0].after.sum.fieldId, replacement)
  assert.equal(affected[2].after[0].source.fieldId, replacement)

  writeFileSync(model, originalModel)
  const targetModel = baseline.models.find(m => m.name === "Group")
  const targetFile = resolve(project, targetModel.span.file)
  const primary = targetModel.fields.find(f => f.kind === "primaryKey")
  writeFileSync(targetFile, readFileSync(targetFile, "utf8").replace(primary.id, replacement))
  const retargeted = delivery(plan(project))
  assert.deepEqual(retargeted.map(c => c.aspect), ["aggregate", "order"])
  const groupSource = retargeted[0].after.key
  assert.equal(groupSource.fieldId, baseline.models.find(m => m.name === "Item").fields.find(f => f.name === "groupId").id)
  assert.deepEqual(groupSource.reference, { modelId: targetModel.id, fieldId: replacement })
  assert.equal(groupSource.join, null)
  assert.deepEqual(retargeted[1].after[1].source, groupSource)
})

test("分组限量的合计和排序共用原列的可空性，计数与筛选不变", t => {
  const copy = copyProject(t, ["apps/totals"])
  const project = join(copy, "apps/totals")
  const before = plan(project)
  const [op] = before.operations
  const file = resolve(project, op.span.file)
  const source = readFileSync(file, "utf8").replaceAll("totalQuantity", "totalAdjustment")
    .replace("Field.sum(Item.fields.quantity)", "Field.sum(Item.fields.adjustment)")
  writeFileSync(file, source)
  const nullable = plan(project)
  const query = nullable.operations[0].action
  assert.ok(!("extrema" in query))
  assert.equal(query.aggregate.countName, op.action.aggregate.countName)
  assert.equal(query.aggregate.sumName, "totalAdjustment")
  const field = nullable.models.find(m => m.name === query.model).fields.find(f => f.name === "adjustment")
  assert.equal(field.nullable, true)
  const delta = compare(copy, before, nullable)
  assert.equal(delta.migration.structureChanged, false)
  assert.deepEqual(delta.changes.map(c => c.aspect), ["aggregate", "order"])
  const [aggregate, order] = delta.changes
  assert.equal(aggregate.after.sum.fieldId, field.id)
  assert.deepEqual(order.after[0], { kind: "sum", direction: "desc", source: aggregate.after.sum })
  assert.deepEqual(order.after[1], order.before[1])
  const selection = { ...totalsScope, output: ["list.groupId", "list.itemCount", "list.totalAdjustment"] }
  const scope = approval(nullable, [selection])
  candidate(t, nullable, scope, /可空合计/)
  compareScopes(copy, before, nullable, approval(before, [totalsScope]), scope, /可空合计/)

  const model = resolve(project, field.span.file)
  writeFileSync(model, readFileSync(model, "utf8").replace("nullable: true, default: 0", "default: 0"))
  const required = plan(project)
  const affected = changes(copy, required, nullable).filter(c => c.id === op.id)
  assert.deepEqual(affected.map(c => c.aspect), ["aggregate", "order"])
  const [sumChange, orderChange] = affected
  assert.deepEqual(sumChange.before.sum, { ...aggregate.after.sum, nullable: false })
  assert.deepEqual(sumChange.after.sum, { ...sumChange.before.sum, nullable: true })
  assert.deepEqual(orderChange.before[0].source, sumChange.before.sum)
  assert.deepEqual(orderChange.after[0].source, sumChange.after.sum)
})

function totalProject(t) {
  const copy = copyProject(t, ["apps/totals"])
  const project = join(copy, "apps/totals")
  const grouped = plan(project)
  const file = resolve(project, grouped.operations[0].span.file)
  const original = readFileSync(file, "utf8")
  const source = (original.slice(0, original.indexOf(".groupBy(")) + original.slice(original.indexOf(".list()")))
    .replace("groupId: Item.fields.groupId,", "")
    .replace("Field.sum(Item.fields.quantity)", "Field.sum(Item.fields.quantity, { nullable: true })")
    .replace("Field.array(ItemTotals)", "Field.array(ItemTotals, { minItems: 1, maxItems: 1 })")
  writeFileSync(file, source)
  return { copy, project, file, source, grouped }
}

test("无分组总计只交付一行，按真实筛选和合计原列比较，不能借用分组候选", t => {
  const { copy, project, file, source, grouped } = totalProject(t)
  const baseline = plan(project)
  const [op] = baseline.operations
  const q = op.action
  assert.equal(q.kind, "totalQuery")
  assert.deepEqual([q.result, q.resultMinItems, q.resultMaxItems], ["list", 1, 1])
  assert.deepEqual(q.conditions.map(c => [c.field.field, c.value]), [["enabled", true], ["quantity", 0]])
  assert.deepEqual([q.whereSpan, op.execute, q.resultSpan, q.countSpan, q.sumSpan, q.sum.span]
    .map(span => source.slice(span.start, span.end)), [
    "where", "list", "top", "itemCount: Field.count()",
    "totalQuantity: Field.sum(Item.fields.quantity, { nullable: true })", "quantity",
  ])
  const scope = approval(baseline, [{ operationId: op.id, input: [], output: ["list.itemCount", "list.totalQuantity"] }])
  candidate(t, baseline, scope, /无分组总计/)
  compareScopes(copy, grouped, baseline, approval(grouped, [totalsScope]), scope, /无分组总计/)

  writeFileSync(file, "\n" + source)
  assert.deepEqual(changes(copy, baseline, plan(project)), [])
  const quantity = baseline.models.find(m => m.name === q.model).fields.find(f => f.name === q.sum.field)
  const model = resolve(project, quantity.span.file)
  const replacementFieldId = "f0542245-331a-4e44-b862-b0a1345d1a91"
  writeFileSync(model, readFileSync(model, "utf8").replace(quantity.id, replacementFieldId))
  writeFileSync(file, source.replace("quantity > 0", "quantity > 7").replace("itemCount:", "count:")
    .replace("totalQuantity:", "sum:").replace("list: Field.array", "rows: Field.array").replace("{ list: top }", "{ rows: top }"))
  const delta = changes(copy, baseline, plan(project)).filter(c => c.id === op.id)
  assert.deepEqual(delta.map(c => c.aspect), ["aggregate", "filter", "result"])
  const [aggregate, filter, result] = delta
  assert.deepEqual([aggregate.after.countName, aggregate.after.sumName, result.after], ["count", "sum", "rows"])
  assert.equal(aggregate.before.sum.nullable, true)
  assert.equal(aggregate.before.sum.fieldId, quantity.id)
  assert.equal(aggregate.after.sum.fieldId, replacementFieldId)
  assert.equal(filter.after[1].source.fieldId, replacementFieldId)
  assert.equal(filter.after[1].value, 7)
})

test("无分组总计拒绝不确定的可空性、额外投影、错误容量和错位来源", async t => {
  const { copy, project, file, source } = totalProject(t)
  const baseline = plan(project)
  await using editor = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  const initial = await editor.analyze({ revision: "initial" })
  assert.deepEqual(initial.diagnostics, [])
  for (const [revision, text, fragment] of [
    ["required", source.replace(", { nullable: true }", ""), "Field.sum(Item.fields.quantity)"],
    ["nullable", source.replace("Item.fields.quantity", "Item.fields.adjustment"), "adjustment"],
    ["extra", source.replace("itemCount:", "other: Field.count(), itemCount:"), "itemCount: Field.count()"],
    ["array", source.replace("minItems: 1", "minItems: 0"), "list: Field.array(ItemTotals, { minItems: 0, maxItems: 1 })"],
  ]) {
    const edits = [{ file: baseline.operations[0].span.file, text }]
    const { diagnostics } = await editor.analyze({ revision, edits })
    assert.equal(diagnostics.length, 1, revision)
    const [{ span, message }] = diagnostics
    assert.equal(text.slice(span.start, span.end), fragment, message)
    writeFileSync(file, text)
    assert.deepEqual(failure(project, "source").diagnostics, diagnostics)
  }
  for (const [edit, reason] of [
    [q => { q.resultMaxItems = 2 }, /恰有一项/],
    [q => { q.sum.field = "adjustment" }, /非空普通整数/],
    [q => { q.sum.model = "Group" }, /当前模型/],
    [q => { q.sumName = q.countName }, /不同的有效字段名/],
    [q => { q.sum.span = q.countSpan }, /位置不一致/],
    [q => { q.conditions.reverse() }, /位置不一致/],
    [q => { q.whereSpan = q.resultSpan }, /位置不一致/],
  ]) {
    const changed = structuredClone(baseline)
    edit(changed.operations[0].action)
    changed.buildId = createHash("sha256").update(JSON.stringify({ ...changed, buildId: "" })).digest("hex")
    const rejected = diff(copy, baseline, changed)
    assert.equal(rejected.status, 2)
    assert.match(rejected.stderr, reason)
  }
})

function extremaProject(t) {
  const copy = copyProject(t, ["apps/totals"])
  const project = join(copy, "apps/totals")
  const before = plan(project)
  const file = resolve(project, before.operations[0].span.file)
  const sum = "totalQuantity: Field.sum(Item.fields.quantity)"
  const source = readFileSync(file, "utf8").replace(sum, [sum,
    "minAdjustment: Field.min(Item.fields.adjustment)",
    "maxAdjustment: Field.max(Item.fields.adjustment)",
  ].join(",\n  "))
  writeFileSync(file, source)
  return { copy, project, file, source, before, after: plan(project) }
}

test("分组极值按声明保留两次聚合，交换运算或替换原列身份均可追溯", t => {
  const { copy, project, file, source, before, after } = extremaProject(t)
  const [op] = after.operations
  const { extrema } = op.action
  assert.ok(!("extrema" in before.operations[0].action))
  const model = after.models.find(m => m.name === op.action.model)
  const field = model.fields.find(f => f.name === "adjustment")
  assert.deepEqual([field.nullable, field.min, field.max], [true, -8, 12])
  const fragment = span => source.slice(span.start, span.end)
  assert.deepEqual(extrema.map(e => [e.kind, e.name, fragment(e.span), fragment(e.field.span)]), [
    ["min", "minAdjustment", "minAdjustment: Field.min(Item.fields.adjustment)", "adjustment"],
    ["max", "maxAdjustment", "maxAdjustment: Field.max(Item.fields.adjustment)", "adjustment"],
  ])
  const report = compare(copy, before, after)
  assert.equal(report.migration.structureChanged, false)
  assert.deepEqual(report.changes.map(c => [c.id, c.aspect]), [[op.id, "aggregate"]])
  assert.deepEqual(report.changes[0].after.extrema.map(e => e.source.fieldId), [field.id, field.id])
  const complete = { ...totalsScope, output: [...totalsScope.output, "list.minAdjustment", "list.maxAdjustment"] }
  candidate(t, after, approval(after, [complete]), /分组极值/)
  compareScopes(copy, before, after, approval(before, [totalsScope]), approval(after, [totalsScope]), /分组极值/)

  writeFileSync(file, source.replace(/Field\.(min|max)\(/g, (_, kind) => kind === "min" ? "Field.max(" : "Field.min("))
  const swapped = changes(copy, after, plan(project))
  assert.deepEqual(swapped.map(c => c.aspect), ["aggregate"])
  assert.deepEqual(swapped[0].after.extrema.map(e => [e.name, e.kind]), [["minAdjustment", "max"], ["maxAdjustment", "min"]])
  writeFileSync(file, "\n" + source)
  assert.deepEqual(changes(copy, after, plan(project)), [])
  const replacementFieldId = "237c6efb-025a-4a7e-9d33-6ceb43977664"
  const path = resolve(project, field.span.file)
  writeFileSync(path, readFileSync(path, "utf8").replace(field.id, replacementFieldId))
  const affected = changes(copy, after, plan(project)).filter(c => c.id === op.id)
  assert.deepEqual(affected.map(c => c.aspect), ["aggregate"])
  assert.deepEqual(affected[0].after.extrema.map(e => e.source.fieldId), [replacementFieldId, replacementFieldId])
})

test("分组极值继承原列的有效整数范围，列的上下限不约束多行合计", t => {
  const { copy, project, file, source, after } = extremaProject(t)
  const [op] = after.operations
  const model = after.models.find(m => m.name === op.action.model)
  const path = resolve(project, model.span.file)
  const original = readFileSync(path, "utf8")
  function withBounds(settings) {
    writeFileSync(path, original.replace("min: -8, max: 12, nullable: true", settings))
    return plan(project)
  }
  function aggregateChange(before, next) {
    const affected = changes(copy, before, next).filter(c => c.id === op.id)
    assert.deepEqual(affected.map(c => c.aspect), ["aggregate"])
    return affected[0]
  }
  const required = withBounds("min: -8, max: 12")
  const nullability = aggregateChange(required, after)
  for (const { source } of nullability.before.extrema) assert.equal(source.nullable, false)
  for (const { source } of nullability.after.extrema) assert.equal(source.nullable, true)

  writeFileSync(file, source.replace("Field.sum(Item.fields.quantity)", "Field.sum(Item.fields.adjustment)"))
  const bounded = withBounds("min: -8, max: 12, nullable: true")
  const unbounded = withBounds("nullable: true")
  const range = aggregateChange(bounded, unbounded)
  assert.deepEqual(range.before.sum, range.after.sum)
  assert.ok(!("min" in range.after.sum) && !("max" in range.after.sum))
  for (const { source } of range.before.extrema) assert.deepEqual([source.min, source.max], [-8, 12])
  for (const { source } of range.after.extrema) {
    assert.equal(source.fieldId, range.after.sum.fieldId)
    assert.deepEqual([source.min, source.max], [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER])
  }
  const explicit = withBounds(`min: ${Number.MIN_SAFE_INTEGER}, max: ${Number.MAX_SAFE_INTEGER}, nullable: true`)
  assert.deepEqual(changes(copy, unbounded, explicit), [])
})

test("分组极值拒绝越界、错列、投影位置重叠和另行排序", t => {
  const { project, file, source, after } = extremaProject(t)
  for (const [edit, reason] of [
    [q => { q.extrema[0].name = q.aggregate.countName }, /重复/],
    [q => { q.extrema[1].field.via = "groupId" }, /直接字段/],
    [q => { q.extrema[0].field.field = "memo" }, /普通整数/],
    [q => { q.extrema[1].field.span = q.extrema[0].field.span }, /响应属性/],
    [q => { q.extrema.reverse() }, /声明顺序/],
    [q => { q.extrema = Array(30).fill(q.extrema[0]) }, /32 项/],
  ]) {
    const changed = structuredClone(after)
    edit(changed.operations[0].action)
    changed.buildId = createHash("sha256").update(JSON.stringify({ ...changed, buildId: "" })).digest("hex")
    candidate(t, changed, approval(changed, [totalsScope]), reason)
  }
  for (const [from, to, fragment] of [
    ["fields.adjustment", "fields.memo", "memo"],
    ["fields.totalQuantity", "fields.minAdjustment", "db.value(item, ItemTotals.fields.minAdjustment)"],
  ]) {
    const text = source.replace(from, to)
    writeFileSync(file, text)
    const [error] = failure(project, "source").diagnostics
    assert.equal(text.slice(error.span.start, error.span.end), fragment, error.message)
  }
})

test("分组限量候选只交付完整的获准投影，重读时拒绝错误键、合计、排序和容量", t => {
  const source = plan(join(sample, "apps/totals"))
  for (const [change, reason] of [
    [{ input: ["quantity"] }, /没有公开输入/],
    [{ output: totalsScope.output.slice(1) }, /list\.groupId/],
    [{ output: [...totalsScope.output, "list.enabled"] }, /未声明/],
  ]) candidate(t, source, approval(source, [{ ...totalsScope, ...change }]), reason)
  for (const [edit, reason] of [
    [q => { q.aggregate.key.field = "itemId" }, /非空外键/],
    [q => { q.aggregate.sum.field = "adjustment" }, /可空合计/],
    [q => { q.aggregate.sum.field = "memo" }, /普通整数/],
    [q => { q.conditions[0].field.model = "Group" }, /当前模型/],
    [q => { q.orderBy[0].kind = "key" }, /合计降序/],
    [q => { q.orderBy[1].direction = "desc" }, /分组键升序/],
    [q => { q.resultMaxItems = 9 }, /容量/],
    [q => { q.aggregate.sumName = q.keyName }, /重复/],
  ]) {
    const changed = structuredClone(source)
    edit(changed.operations[0].action)
    changed.buildId = createHash("sha256").update(JSON.stringify({ ...changed, buildId: "" })).digest("hex")
    candidate(t, changed, approval(changed, [totalsScope]), reason)
  }
})

test("分组限量在编辑时拒绝同形的其他投影、不稳定排序和无法证明的合计", async () => {
  const project = join(sample, "apps/totals")
  await using session = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  const base = await session.analyze({ revision: "base" })
  assert.deepEqual(base.diagnostics, [])
  const file = base.facts.declarations.find(d => d.name === "itemWebTopGroups").span.file
  const source = readFileSync(resolve(project, file), "utf8")
  const other = "class Other extends Response({ totalQuantity: Field.sum(Item.fields.quantity) }) {}\n"
  for (const [revision, text, fragment] of [
    ["other", source.replace("class ItemTotals", other + "class ItemTotals")
      .replace("ItemTotals.fields", "Other.fields"), "db.value(item, Other.fields.totalQuantity)"],
    ["count", source.replace("fields.totalQuantity", "fields.itemCount"), "db.value(item, ItemTotals.fields.itemCount)"],
    ["tie", source.replace('item.groupId, "asc"', 'item.itemId, "asc"'), "item.itemId"],
    ["key", source.replace("groupId: Item.fields.groupId", "groupId: Item.fields.itemId"), "itemId"],
    ["extra", source.replace("itemCount:", "name: Item.fields.itemName, itemCount:"), "name: Item.fields.itemName"],
    ["version", source.replace("Item.fields.quantity", "Item.fields.version"), "Item.fields.version"],
    ["second-sum", source.replace("itemCount:", "other: Field.sum(Item.fields.adjustment), itemCount:"),
      "totalQuantity: Field.sum(Item.fields.quantity)"],
    ["nullable", source.replace("quantity)", "quantity, { nullable: true })"),
      "Field.sum(Item.fields.quantity, { nullable: true })"],
    ["limit", source.replace("limit(10)", "limit(101)"), "101"],
    ["capacity", source.replace("Field.array(ItemTotals)", "Field.array(ItemTotals, { maxItems: 9 })"),
      "list: Field.array(ItemTotals, { maxItems: 9 })"],
  ]) {
    const { diagnostics } = await session.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1, revision)
    const [error] = diagnostics
    assert.equal(error.span.file, file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, error.message)
  }
  const fixed = await session.analyze({ revision: "fixed", edits: [{ file, text: source }] })
  assert.deepEqual(fixed.diagnostics, [])
})

function linksProject(t) {
  const copy = copyProject(t, ["apps/links"])
  const project = join(copy, "apps/links")
  const file = join(copy, "modules/inventory/model/group-link.ts")
  const source = readFileSync(file, "utf8")
  const baseline = plan(project)
  const links = baseline.models.find(m => m.name === "GroupLink")
  const sourceId = links.fields.find(f => f.name === "sourceId").id
  const targetId = links.fields.find(f => f.name === "targetId").id
  return { copy, project, file, source, baseline, links, sourceId, targetId }
}

// 隔离依赖原唯一组的操作，让结构变更和其它读取分别接受检查。
function removeOperation(copy, file, operation) {
  const path = join(copy, "modules/inventory", file)
  const source = readFileSync(path, "utf8")
  const lines = source.split("\n").filter(line => !line.startsWith(`import { ${operation} }`))
  writeFileSync(path, lines.join("\n").replace(`, ${operation}`, ""))
}

test("唯一组单行读取按声明键序关联请求与原字段，交换条件顺序不改变语义，也不产生候选", t => {
  const copy = copyProject(t, ["apps/links", "apps/runs"])
  for (const [app, names, predicate] of [
    ["links", ["sourceId", "targetId"], undefined],
    ["runs", ["groupId"], "endedAt"],
  ]) {
    const project = join(copy, "apps", app)
    const baseline = plan(project)
    const { id, action, execute } = baseline.operations[1]
    const { bound } = action
    const model = baseline.models.find(m => m.name === action.model)
    const [group] = model.unique
    const text = span => readFileSync(resolve(project, span.file), "utf8").slice(span.start, span.end)
    assert.deepEqual([bound.kind, action.orderBy, action.result, action.resultMaxItems, text(execute)],
      ["uniqueOne", [], "item", null, "one"])
    assert.deepEqual(bound.groupSpan, group.span)
    assert.deepEqual(bound.keys.map(k => k.fieldId), group.fields.map(f => f.fieldId))
    assert.deepEqual(bound.keys.map(k => k.input), names)
    for (const key of bound.keys) {
      const name = key.input
      assert.deepEqual([text(key.span), text(key.fieldSpan), text(key.inputSpan), text(key.sourceSpan)],
        [`row.${name} === input.${name}`, "row." + name, "input." + name, name])
      assert.equal(key.fieldId, model.fields.find(f => f.name === name).id)
    }
    if (predicate) {
      assert.equal(bound.predicate.kind, "isNull")
      assert.equal(bound.predicate.fieldId, group.predicate.fieldId)
      assert.equal(text(bound.predicate.span), "row.endedAt === null")
      assert.equal(text(bound.predicate.fieldSpan), "row.endedAt")
      assert.notDeepEqual(bound.predicate.span, group.predicate.span)
    } else {
      assert.ok(!("predicate" in bound))
    }
    const output = action.projection.map(p => "item." + p.name)
    candidate(t, baseline, approval(baseline, [{ operationId: id, input: names, output }]), /唯一组合读取/)
    const path = resolve(project, bound.whereSpan.file)
    const condition = text(bound.whereSpan)
    const reverse = condition.split(" && ").reverse().join(" && ")
    writeFileSync(path, readFileSync(path, "utf8").replace(condition, reverse))
    const changed = plan(project)
    assert.equal(text(changed.operations[1].action.bound.whereSpan), reverse)
    assert.notEqual(changed.buildId, baseline.buildId)
    assert.deepEqual(changes(copy, baseline, changed), [])
  }
})

test("完整唯一组与条件唯一组可要求命中，未命中错误只属于本次单行查询", t => {
  const copy = copyProject(t, ["apps/links", "apps/runs"])
  for (const [app, code] of [["links", "LINK_NOT_FOUND"], ["runs", "ACTIVE_RUN_NOT_FOUND"]]) {
    const project = join(copy, "apps", app)
    const before = plan(project)
    const op = before.operations.find(o => o.action.bound?.kind === "uniqueOne")
    const path = resolve(project, op.span.file)
    const original = readFileSync(path, "utf8")
    const where = op.action.bound.whereSpan
    const condition = original.slice(where.start, where.end)
    const source = original.replace(", { nullable: true }", "")
      .replace("  execute(input)", `  errors: ["${code}"],\n  execute(input)`)
      .replace("    return { item }", `    if (item === null) return api.fail("${code}")\n    return { item }`)
    writeFileSync(path, source)
    const required = plan(project)
    const query = required.operations.find(o => o.id === op.id).action
    assert.equal(query.onMissing.code, code)
    assert.equal(query.resultMaxItems, null)
    const delta = compare(copy, before, required)
    assert.equal(delta.migration.structureChanged, false)
    assert.deepEqual(delta.changes.map(c => [c.id, c.aspect, c.before, c.after]), [
      [op.id, "error", null, code], [op.id, "resultNullable", true, false],
    ])
    const input = query.bound.keys.map(k => k.input)
    const output = query.projection.map(p => query.result + "." + p.name)
    candidate(t, required, approval(required, [{ operationId: op.id, input, output }]), /唯一组合读取/)

    const terms = condition.split(" && ")
    const incomplete = source.replace(condition, terms[0])
    writeFileSync(path, incomplete)
    const [error] = failure(project, "source").diagnostics
    assert.match(error.message, /唯一组/)
    assert.equal(incomplete.slice(error.span.start, error.span.end), terms[0])
    writeFileSync(path, source.replace(condition, terms.toReversed().join(" && ")))
    assert.deepEqual(changes(copy, required, plan(project)), [])

    rejectUniqueEdit(copy, required, bound => { bound.whereSpan.start-- }, /唯一键条件/)
    rejectUniqueEdit(copy, required, (bound, model, action) => {
      bound.keys[0].sourceSpan = action.onMissing.responseSpan
    }, /唯一组.*声明位置/)
    rejectUniqueEdit(copy, required, (bound, model, action) => {
      action.onMissing.responseSpan = bound.groupSpan
    }, /唯一组.*声明位置/)
  }
})

test("唯一组读取拒绝不完整、同形错源、重复、歧义和额外条件，诊断指回原行", t => {
  const { project, file, source, baseline } = linksProject(t)
  const path = resolve(project, baseline.operations[1].span.file)
  const original = readFileSync(path, "utf8")
  const left = "row.sourceId === input.sourceId"
  const right = "row.targetId === input.targetId"
  const longName = "x".repeat(64)
  for (const [from, to, fragment] of [
    [/\bitem\b/g, longName, longName + ": Field.object(GroupLinkWebReadRow, { nullable: true })"],
    [" && " + right, "", left],
    ["GroupLink.fields.sourceId", "GroupLink.fields.targetId", "targetId"],
    ["input.sourceId", "input.targetId", "input.targetId"],
    ["GroupLink.fields.sourceId", "GroupLink.fields.sourceId.optional()", "sourceId: GroupLink.fields.sourceId.optional()"],
    [right, left, left],
    [right, right + " && row.linkId === null", "row.linkId"],
    [" && ", " || ", left + " || " + right],
    [".one()", '.orderBy(row => row.linkId, "asc").one()', "one"],
  ]) {
    const text = original.replace(from, to)
    writeFileSync(path, text)
    const [error] = failure(project, "source").diagnostics
    assert.equal(resolve(project, error.span.file), path)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, error.message)
    if (to === left) assert.equal(error.span.start, text.lastIndexOf(left))
  }
  writeFileSync(path, original)
  writeFileSync(file, source.replace("[[fields.sourceId, fields.targetId]]",
    "[[fields.sourceId, fields.targetId], [fields.targetId, fields.sourceId]]"))
  assert.match(failure(project, "source").diagnostics[0].message, /多个唯一组/)
})

function rejectUniqueEdit(copy, baseline, edit, reason, kind = "uniqueOne") {
  const changed = structuredClone(baseline)
  const { action } = changed.operations.find(op => op.action.bound.kind === kind)
  const model = changed.models.find(m => m.name === action.model)
  edit(action.bound, model, action)
  changed.buildId = createHash("sha256").update(JSON.stringify({ ...changed, buildId: "" })).digest("hex")
  const result = diff(copy, baseline, changed)
  assert.equal(result.status, 2, result.stderr)
  assert.equal(result.stdout, "")
  assert.match(result.stderr, reason)
}

test("复合键集合按同一请求项匹配，交换比较顺序不改变绑定，项数限制进入差异", t => {
  const { copy, project, baseline, links, sourceId, targetId } = linksProject(t)
  const { action, id } = baseline.operations[2]
  const { bound } = action
  const path = span => resolve(project, span.file)
  const text = span => readFileSync(path(span), "utf8").slice(span.start, span.end)
  assert.equal(bound.kind, "uniqueSet")
  assert.deepEqual([bound.items, bound.minItems, bound.maxItems, action.resultMaxItems], ["items", 0, 100, 100])
  assert.deepEqual(bound.groupSpan, links.unique[0].span)
  assert.deepEqual(bound.keys.map(k => k.fieldId), [sourceId, targetId])
  assert.equal(text(bound.itemsSpan), "input.items")
  const comparisons = bound.keys.map(k => text(k.span))
  assert.equal(text(bound.whereSpan), "input.items.some(item => " + comparisons.join(" && ") + ")")
  for (const key of bound.keys) {
    const name = key.input
    assert.deepEqual([text(key.fieldSpan), text(key.inputSpan), text(key.sourceSpan)],
      ["row." + name, "item." + name, name])
  }
  assert.deepEqual(action.orderBy.map(o => [o.field.field, o.direction]), [["linkId", "asc"]])
  candidate(t, baseline, approval(baseline, [{
    operationId: id, input: ["items.sourceId", "items.targetId"], output: action.projection.map(p => "list." + p.name),
  }]), /唯一组合读取/)
  const query = path(bound.whereSpan)
  const source = readFileSync(query, "utf8")
  writeFileSync(query, source.replace(comparisons.join(" && "), comparisons.toReversed().join(" && ")))
  const reversed = plan(project)
  assert.deepEqual(changes(copy, baseline, reversed), [])
  assert.deepEqual(reversed.operations[2].action.bound.keys.map(k => text(k.span)), comparisons)
  const request = path(bound.keys[0].sourceSpan)
  writeFileSync(request, readFileSync(request, "utf8").replace("maxItems: 100", "minItems: 1, maxItems: 7"))
  const delta = changes(copy, baseline, plan(project))
  assert.deepEqual(delta.map(c => [c.id, c.aspect, c.after.minItems, c.after.maxItems]), [[id, "bound", 1, 7]])
  assert.deepEqual(delta[0].after.keys.map(k => k.fieldId), [sourceId, targetId])
})

test("复合键集合拒绝拆列、错项、缺键、错源及不受支持的排序", t => {
  const { project, baseline } = linksProject(t)
  const { bound } = baseline.operations[2].action
  const path = resolve(project, bound.whereSpan.file)
  const source = readFileSync(path, "utf8")
  const some = source.slice(bound.whereSpan.start, bound.whereSpan.end)
  const split = "input.items.map(i => i.sourceId).includes(row.sourceId) && input.items.map(i => i.targetId).includes(row.targetId)"
  const partial = "input.items.some(item => row.sourceId === item.sourceId)"
  for (const [from, to, fragment] of [
    [some, split, split],
    [some, partial, partial],
    ["item.targetId", "item.sourceId", "item.sourceId"],
    ["item.targetId", "row.targetId", "row"],
    ["item.targetId", "item.targetId && row.linkId === null", "row.linkId === null"],
    ['"asc"', '"desc"', "orderBy"],
  ]) {
    const text = source.replace(from, to)
    writeFileSync(path, text)
    const [error] = failure(project, "source").diagnostics
    assert.equal(resolve(project, error.span.file), path)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, error.message)
  }
  writeFileSync(path, source)
  const request = resolve(project, bound.keys[0].sourceSpan.file)
  const original = readFileSync(request, "utf8")
  writeFileSync(request, original.replace("GroupLink.fields.sourceId", "GroupLink.fields.targetId"))
  assert.deepEqual(failure(project, "source").diagnostics[0].span, bound.keys[0].sourceSpan)
  writeFileSync(request, original.replace("maxItems: 100", "maxItems: 101"))
  assert.match(failure(project, "source").diagnostics[0].message, /100/)
  writeFileSync(request, original.replace("targetId: GroupLink.fields.targetId", "targetId: GroupLink.fields.targetId.optional()"))
  assert.match(failure(project, "source").diagnostics[0].message, /必填/)
})

test("重读复合键集合须重新核对同项来源、唯一组、结果容量和主键顺序", t => {
  const { copy, baseline } = linksProject(t)
  for (const [edit, reason] of [
    [bound => { bound.keys.pop() }, /2 至 32/],
    [bound => { bound.keys.reverse() }, /成员顺序/],
    [bound => { bound.itemsSpan.start++ }, /同一次 some/],
    [bound => { bound.keys[1].input = "sourceId" }, /同名/],
    [bound => { bound.maxItems = 101 }, /100/],
    [(bound, model, action) => { action.resultMaxItems = 99 }, /结果容量/],
    [(bound, model, action) => { action.orderBy[0].direction = "desc" }, /主键升序/],
    [(bound, model, action) => { action.orderBy[0].field.field = "sourceId" }, /主键升序/],
  ]) rejectUniqueEdit(copy, baseline, edit, reason, "uniqueSet")
})

test("唯一键各项的比较和请求声明不能重叠，判空也不能借用等值位置", t => {
  const copy = copyProject(t, ["apps/links", "apps/runs"])
  const links = plan(join(copy, "apps/links"))
  for (const kind of ["uniqueOne", "uniqueSet"]) {
    rejectUniqueEdit(copy, links, ({ keys: [first, second] }) => {
      const { span, fieldSpan, inputSpan } = first
      Object.assign(second, { span, fieldSpan, inputSpan })
    }, /等值的源码范围不能重叠/, kind)
    rejectUniqueEdit(copy, links, ({ keys: [first, second] }) => {
      second.sourceSpan.start = first.sourceSpan.end - 1
    }, /声明来源不能重叠/, kind)
  }
  const runs = plan(join(copy, "apps/runs"))
  rejectUniqueEdit(copy, runs, ({ predicate, keys: [key] }) => {
    predicate.span.start = predicate.fieldSpan.start = key.span.end - 1
  }, /空值比较.*重叠/)
})

test("单字段唯一组按实际外键判定，普通索引、错源和可空列不能代替", t => {
  const { copy, project, file, source, sourceId } = linksProject(t)
  removeOperation(copy, "links.ts", "groupLinkWebByKeys")
  const baseline = plan(project)
  const model = source.replace("[[fields.sourceId, fields.targetId]]", "[[fields.sourceId]]")
  const path = resolve(project, baseline.operations[1].span.file)
  const get = readFileSync(path, "utf8").replace(",\n  targetId: GroupLink.fields.targetId", "")
    .replace(" && row.targetId === input.targetId", "")
  writeFileSync(file, model)
  writeFileSync(path, get)
  const single = plan(project)
  const { id, action } = single.operations[1]
  const { bound } = action
  assert.equal(bound.kind, "uniqueOne")
  assert.ok(!("predicate" in bound))
  assert.equal(model.slice(bound.groupSpan.start, bound.groupSpan.end), "[fields.sourceId]")
  const [key] = bound.keys
  const text = span => get.slice(span.start, span.end)
  assert.deepEqual(key.span, bound.whereSpan)
  assert.deepEqual([key.fieldId, key.input, text(key.sourceSpan), text(key.fieldSpan), text(key.inputSpan), text(key.span)],
    [sourceId, "sourceId", "sourceId", "row.sourceId", "input.sourceId", "row.sourceId === input.sourceId"])
  const delta = changes(copy, baseline, single)
  assert.deepEqual(delta.map(c => c.aspect).sort(), ["bound", "unique"])
  const change = delta.find(c => c.id === id)
  assert.deepEqual(change.after.keys, change.before.keys.slice(0, 1))
  const output = action.projection.map(p => "item." + p.name)
  candidate(t, single, approval(single, [{ operationId: id, input: ["sourceId"], output }]), /唯一组合读取/)
  rejectUniqueEdit(copy, single, (bound, model) => {
    model.indexes.push(...model.unique)
    delete model.unique
  }, /唯一组/)
  rejectUniqueEdit(copy, single, bound => { bound.whereSpan.start-- }, /唯一键条件/)
  rejectUniqueEdit(copy, single, (bound, model) => {
    model.fields.find(f => f.id === sourceId).nullable = true
  }, /可空字段/)
  rejectUniqueEdit(copy, single, (bound, model, action) => {
    const { input, inputSpan, span } = bound.keys[0]
    action.bound = { kind: "one", key: { field: input, input, inputSpan, span } }
  }, /完整主键/)
  writeFileSync(path, get.replace("GroupLink.fields.sourceId", "GroupLink.fields.targetId"))
  const [wrong] = failure(project, "source").diagnostics
  assert.deepEqual(wrong.span, key.sourceSpan)
  writeFileSync(path, get)
  writeFileSync(file, model.replace("unique: [[fields.sourceId]],\n  indexes: [[fields.targetId]]",
    "indexes: [[fields.sourceId], [fields.targetId]]"))
  const [index] = failure(project, "source").diagnostics
  assert.deepEqual(index.span, bound.whereSpan)
  assert.match(index.message, /唯一组/)
  const optional = model.replace("Field.reference(() => Group)", "Field.reference(() => Group, { nullable: true })")
  writeFileSync(file, optional)
  const [nullable] = failure(project, "source").diagnostics
  assert.match(nullable.message, /组合不支持可空字段/)
  assert.equal(optional.slice(nullable.span.start, nullable.span.end), "fields.sourceId")
})

test("重读唯一组计划时重新核对外键目标、键序、适用条件和直接投影", t => {
  const copy = copyProject(t, ["apps/links", "apps/runs"])
  const pair = plan(join(copy, "apps/links"))
  for (const [edit, reason] of [
    [(bound, model) => { model.fields.find(f => f.name === "sourceId").references = null }, /同一模块内的实际模型主键/],
    [bound => { bound.keys.reverse() }, /成员顺序/],
    [bound => { bound.keys[0].fieldId = bound.keys[1].fieldId }, /同名的非空直接外键/],
    [bound => { bound.groupSpan.start++ }, /声明位置/],
    [(bound, model, action) => { action.result = "x".repeat(64) }, /结果字段名/],
    [(bound, model, action) => { action.projection[0].field.via = "sourceId" }, /直接投影/],
  ]) rejectUniqueEdit(copy, pair, edit, reason)
  const partial = plan(join(copy, "apps/runs"))
  rejectUniqueEdit(copy, partial, bound => { delete bound.predicate }, /适用条件/)
  rejectUniqueEdit(copy, partial, bound => { bound.predicate.fieldId = bound.keys[0].fieldId }, /可空字段/)
})

test("条件唯一读取拒绝漏判和小数判空，可空小数仍可直接投影", t => {
  const copy = copyProject(t, ["apps/runs"])
  // 本例把时间改成可空小数，只核对判空和投影，不让新增的时间排序引用它。
  removeOperation(copy, "runs.ts", "groupRunWebPage")
  removeOperation(copy, "runs.ts", "groupRunWebFirst")
  const project = join(copy, "apps/runs")
  const baseline = plan(project)
  const { bound } = baseline.operations[1].action
  const path = resolve(project, bound.whereSpan.file)
  const text = readFileSync(path, "utf8")
  writeFileSync(path, text.replace(" && row.endedAt === null", ""))
  const [missing] = failure(project, "source").diagnostics
  assert.equal(text.slice(missing.span.start, missing.span.end), "row.groupId === input.groupId")
  writeFileSync(path, text)
  const file = resolve(project, bound.groupSpan.file)
  const source = readFileSync(file, "utf8")
  const decimal = source.replace("Field.instant({", "Field.decimal({ precision: 18, scale: 2,")
  writeFileSync(file, decimal)
  const [unsupported] = failure(project, "source").diagnostics
  assert.deepEqual(unsupported.span, bound.predicate.span)
  assert.match(unsupported.message, /小数或币种/)
  const other = "  /** @nowuiId b17cd9f3-3e11-4b98-8cfe-55b9dc87c10d */\n  closedAt: Field.instant({ nullable: true }),\n"
  writeFileSync(file, decimal.replace("Model({\n", "Model({\n" + other).replace("row.endedAt", "row.closedAt"))
  writeFileSync(path, text.replace("row.endedAt", "row.closedAt"))
  const valid = plan(project)
  assert.equal(valid.operations[1].action.projection.at(-1).field.field, "endedAt")
  assert.deepEqual(changes(copy, valid, valid), [])
  rejectUniqueEdit(copy, valid, (bound, model) => {
    const decimalId = model.fields.find(f => f.name === "endedAt").id
    bound.predicate.fieldId = decimalId
    model.unique[0].predicate.fieldId = decimalId
  }, /小数或币种/)
})

test("同一目标的两个外键按本模型字段身份和声明键序区分，外层组合换序无结构差异", t => {
  const { copy, project, file, source, baseline, links, sourceId, targetId } = linksProject(t)
  assert.deepEqual(baseline, plan(join(sample, "apps/links")))
  assert.deepEqual(baseline.models.map(m => m.name).sort(), ["Group", "GroupLink"])
  const group = baseline.models.find(m => m.name === "Group")
  assert.ok(!("unique" in group) && !("indexes" in group))
  const [pair] = links.unique
  assert.deepEqual(pair.fields.map(f => f.fieldId), [sourceId, targetId])
  assert.deepEqual(links.indexes.map(g => g.fields.map(f => f.fieldId)), [[targetId]])
  const fragment = span => source.slice(span.start, span.end)
  assert.equal(fragment(pair.span), "[fields.sourceId, fields.targetId]")
  assert.deepEqual(pair.fields.map(f => fragment(f.span)), ["fields.sourceId", "fields.targetId"])
  function compileChange(text) {
    writeFileSync(file, text)
    return plan(project)
  }

  const reverse = source.replace("fields.sourceId, fields.targetId", "fields.targetId, fields.sourceId")
  const reversed = compare(copy, baseline, compileChange(reverse))
  assert.equal(reversed.migration.structureChanged, true)
  assert.deepEqual(reversed.changes.map(c => c.aspect).sort(), ["bound", "bound", "unique"])
  const structure = reversed.changes.find(c => c.aspect === "unique")
  assert.deepEqual(structure.after, [[targetId, sourceId]])
  assert.deepEqual(structure.operationIds, baseline.operations.map(op => op.id).sort())
  for (const operation of baseline.operations.slice(1)) {
    const binding = reversed.changes.find(c => c.id === operation.id)
    assert.deepEqual(binding.after.keys.map(k => k.fieldId), [targetId, sourceId])
  }
  assert.deepEqual(reversed.migration.proposals.map(p => [p.kind, p.requiresRule]), [["uniqueChanged", true]])

  const first = compileChange(source.replace("[[fields.targetId]]", "[[fields.sourceId], [fields.targetId]]"))
  const second = compileChange(source.replace("[[fields.targetId]]", "[[fields.targetId], [fields.sourceId]]"))
  const reordered = compare(copy, first, second)
  assert.deepEqual(reordered.changes, [])
  assert.equal(reordered.migration.structureChanged, false)
  const indexChange = compare(copy, baseline, first)
  assert.deepEqual(indexChange.migration.proposals.map(p => [p.kind, p.requiresRule]), [["indexesChanged", false]])

  const replacement = "9cf360ff-4d2b-4cb6-8e41-81466bc3a1fe"
  const recreated = compileChange(source.replace(targetId, replacement))
  const related = changes(copy, baseline, recreated).filter(change => change.id === links.id)
  assert.deepEqual(related.map(c => [c.aspect, c.after]), [["indexes", [[replacement]]], ["unique", [[sourceId, replacement]]]])
  const swap = source.replace(/unique:|indexes:/g, label => label === "unique:" ? "indexes:" : "unique:")
  writeFileSync(file, swap)
  assert.match(failure(project, "source").diagnostics[0].message, /唯一组/)
  removeOperation(copy, "links.ts", "groupLinkWebGet")
  removeOperation(copy, "links.ts", "groupLinkWebByKeys")
  const listOnly = compileChange(source)
  assert.deepEqual(changes(copy, listOnly, compileChange(swap)).map(c => c.aspect), ["indexes", "unique"])

  const query = resolve(project, listOnly.operations[0].action.projection.at(-1).field.span.file)
  writeFileSync(query, readFileSync(query, "utf8").replace("fields.targetId", "fields.destinationId"))
  const renamed = compileChange(source.replaceAll("targetId", "destinationId"))
  assert.deepEqual(changes(copy, listOnly, renamed).map(c => [c.id, c.aspect]), [[targetId, "column"], [targetId, "name"]])
})

test("唯一保护、普通索引覆盖和访问成本分别核对，缺项不能当作已查明为空", t => {
  const { copy, baseline, links, sourceId, targetId } = linksProject(t)
  const evidence = testEvidence(copy, baseline)
  const report = evidence.verification.models.find(m => m.modelId === links.id)
  const migration = () => compare(copy, baseline, baseline, evidence).migration
  assert.deepEqual(migration().blockers, ["protectionUnconfirmed", "indexCoverageUnknown"])
  report.indexes = [[targetId]]
  const groupId = baseline.models.find(m => m.name === "Group").fields.find(f => f.name === "groupId").id
  for (const unique of [[], [[targetId]], [[targetId, sourceId]], [[sourceId, groupId]],
    [[sourceId, targetId], [sourceId, targetId]]]) {
    report.unique = unique
    assert.deepEqual(migration().blockers, ["protectionUnconfirmed"])
  }
  report.unique = [[sourceId, targetId]]
  assert.equal(migration().status, "reviewRequired")
  report.indexDifferences = ["普通索引定义改变"]
  const cost = migration()
  assert.deepEqual(cost.blockers, ["indexCostReviewRequired"])
  assert.deepEqual(cost.basis.indexDifferences, { [links.id]: report.indexDifferences })
  report.differences = ["额外唯一约束"]
  assert.deepEqual(migration().blockers, ["protectionUnconfirmed", "indexCostReviewRequired"])
  report.differences = []
  delete report.indexDifferences
  delete report.indexes
  assert.deepEqual(migration().blockers, ["indexCoverageUnknown"])
  report.indexes = [[groupId]]
  assert.deepEqual(migration().blockers, ["indexCoverageUnknown"])
  for (const indexes of [[], [[sourceId]]]) {
    report.indexes = indexes
    assert.deepEqual(migration().blockers, ["indexCostReviewRequired"])
  }
  report.newWritesProtected = false
  assert.deepEqual(migration().blockers, ["protectionUnconfirmed", "indexCostReviewRequired"])
})

test("组合成员必须绑定到本模型的回调参数，错误精确指向成员或内层数组", async () => {
  const project = join(sample, "apps/links")
  await using session = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  const base = await session.analyze({ revision: "base" })
  assert.deepEqual(base.diagnostics, [])
  const file = base.facts.declarations.find(d => d.name === "GroupLink").span.file
  const source = readFileSync(resolve(project, file), "utf8")
  const conditional = "{ fields: [fields.sourceId], where: row => row.sourceId === row.targetId }"
  const nullable = "  /** @nowuiId 580cfa34-4293-4ac6-bdcb-761f913fb96d */\n  label: Field.text({ maxLength: 40, nullable: true }),\n"
  for (const [revision, text, fragment, reason] of [
    ["external", 'import { Item } from "./item.js"\n' + source.replace("fields.sourceId", "Item.fields.groupId"),
      "Item.fields.groupId", /回调参数/],
    ["access", source.replace("fields.sourceId", 'fields["sourceId"]'), 'fields["sourceId"]', /回调参数/],
    ["spread", source.replace("fields.targetId", "...[fields.targetId]"), "...[fields.targetId]", /回调参数/],
    ["duplicate", source.replace("fields.targetId", "fields.sourceId"), "fields.sourceId", /重复使用字段/],
    ["pair", source.replace("[[fields.targetId]]", "[[fields.targetId], [fields.targetId]]"),
      "[fields.targetId]", /重复相同顺序/],
    ["primary", source.replace("[[fields.targetId]]", "[[fields.linkId]]"), "[fields.linkId]", /重复相同顺序/],
    ["unique", source.replace("[[fields.targetId]]", "[[fields.sourceId, fields.targetId]]"),
      "[fields.sourceId, fields.targetId]", /重复相同顺序/],
    ["partial", source.replace("[fields.sourceId, fields.targetId]", conditional), "row.sourceId === row.targetId", /条件唯一/],
    ["nullable", source.replace("Model({\n", "Model({\n" + nullable).replace("fields.sourceId", "fields.label"),
      "fields.label", /可空字段/],
  ]) {
    const { diagnostics } = await session.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1, revision)
    const [error] = diagnostics
    assert.equal(error.span.file, file)
    assert.match(error.message, reason)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, revision)
    if (["duplicate", "pair", "unique"].includes(revision)) assert.equal(error.span.start, text.lastIndexOf(fragment))
  }
  const alias = source.replace("[[fields.targetId]]", "[[fields.targetId], [fields.targetId, fields.sourceId]]")
    .replaceAll("fields", "columns")
  const valid = await session.analyze({ revision: "alias", edits: [{ file, text: alias }] })
  assert.deepEqual(valid.diagnostics, [])
})

test("当前 PostgreSQL 目标允许 32 个索引键，超过时指出第一个多余的成员", t => {
  const { project, file, source } = linksProject(t)
  const names = Array.from({ length: 33 }, (_, i) => "n" + i)
  const columns = names.map((name, i) =>
    "  /** @nowuiId 425b400d-69e8-4bd4-8599-" + String(i).padStart(12, "0") + " */\n  " + name + ": Field.integer(),\n")
  const withIndex = count => source.replace("Model({\n", "Model({\n" + columns.join(""))
    .replace("[[fields.targetId]]", "[[" + names.slice(0, count).map(name => "fields." + name).join(", ") + "]]")
  writeFileSync(file, withIndex(32))
  assert.equal(plan(project).models.find(m => m.name === "GroupLink").indexes[0].fields.length, 32)
  const text = withIndex(33)
  writeFileSync(file, text)
  const [error] = failure(project, "source").diagnostics
  assert.match(error.message, /PostgreSQL.*32/)
  assert.equal(text.slice(error.span.start, error.span.end), "fields.n32")
})

test("整数上下限和默认值按源码检查，舍入后碰巧合法的数字仍须拒绝", async () => {
  const project = join(sample, "apps/writes")
  await using session = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  const base = await session.analyze({ revision: "base" })
  assert.deepEqual(base.diagnostics, [])
  const file = base.facts.declarations.find(d => d.name === "Item").span.file
  const source = readFileSync(resolve(project, file), "utf8")
  for (const [settings, fragment, reason] of [
    ["min: -9_007_199_254_740_992", "-9_007_199_254_740_992", /安全范围/],
    ["max: 9007199254740990.1", "9007199254740990.1", /十进制整数/],
    ["default: 1.0000000000000001", "1.0000000000000001", /十进制整数/],
    ["min: 1, max: 0", "0", /上限/],
    ["min: -1, max: 1, default: -2", "-2", /默认值超出/],
    ["max: -1, default: 0", "0", /默认值超出/],
  ]) {
    const text = source.replace("min: 0", settings)
    const { diagnostics } = await session.analyze({ revision: settings, edits: [{ file, text }] })
    const [error] = diagnostics
    assert.equal(error.span.file, file)
    assert.match(error.message, reason)
    assert.equal(text.slice(error.span.start, error.span.end), fragment)
  }
  const text = source.replace("min: 0", "min: -9_007_199_254_740_991, max: 9007199254740991, default: -9007199254740991")
  const fixed = await session.analyze({ revision: "endpoints", edits: [{ file, text }] })
  assert.deepEqual(fixed.diagnostics, [])
})

test("有效整数边界用于结构和候选比较，安全端点与缺省等价", t => {
  const copy = copyProject(t, ["apps/reads"])
  const project = join(copy, "apps/reads")
  const file = join(copy, "modules/inventory/model/item.ts")
  const source = readFileSync(file, "utf8")
  function quantity(settings) {
    writeFileSync(file, source.replace("Field.integer({ min: 0 })", "Field.integer(" + settings + ")"))
    return plan(project)
  }
  const scope = result => approval(result, [top])
  const base = quantity("")
  const full = quantity("{ min: -9007199254740991, max: 9007199254740991 }")
  const equal = compare(copy, base, full)
  assert.deepEqual(equal.changes, [])
  assert.equal(equal.migration.structureChanged, false)
  assert.deepEqual(compareScopes(copy, base, full, scope(base), scope(full)).changes, [])
  const bounded = quantity("{ max: 4294967296 }")
  const { changes, migration } = compare(copy, base, bounded)
  assert.deepEqual(changes.map(c => [c.aspect, c.after]), [["max", 4294967296]])
  assert.equal(migration.proposals[0].kind, "constraintTightened")
  assert.ok(migration.blockers.includes("manualResolutionRequired"))
  assert.equal(compare(copy, bounded, base).migration.proposals[0].kind, "constraintRelaxed")
  const delivery = compareScopes(copy, base, bounded, scope(base), scope(bounded))
  assert.deepEqual(delivery.changes.map(c => c.aspect), ["contract"])
  assert.deepEqual(delivery.changes[0].after.output.fields[2], {
    name: "quantity", kind: "integer", nullable: false, min: Number.MIN_SAFE_INTEGER, max: 4294967296,
  })
})

test("可空整数和布尔列保留零、假和显式空默认，更新不继承创建默认", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const original = plan(copy)
  const writes = plan(project)
  const item = original.models.find(m => m.name === "Item")
  const file = resolve(copy, item.span.file)
  const source = readFileSync(file, "utf8")
  const adjustment = item.fields.find(f => f.name === "adjustment")
  const reviewed = item.fields.find(f => f.name === "reviewed")
  assert.deepEqual([adjustment.min, adjustment.max], [-8, 12])
  assert.equal(reviewed.max, undefined)
  const update = original.operations.find(op => op.name === "itemWebUpdate")
  const command = readFileSync(resolve(copy, update.span.file), "utf8")
  for (const [field, expected] of [[adjustment, { integer: 0 }], [reviewed, { boolean: false }]]) {
    assert.equal(field.nullable, true)
    assert.deepEqual(field.default, expected)
    const declaration = source.slice(field.span.start, field.span.end)
    assert.ok(declaration.startsWith(field.name + ": Field." + field.kind))
    const assignment = update.action.set.find(a => a.field === field.name)
    assert.equal(assignment.input, field.name)
    assert.equal(command.slice(assignment.inputSpan.start, assignment.inputSpan.end), "item." + field.name)
  }
  const nulls = source.replace("default: 0", "default: null").replace("default: false", "default: null")
  writeFileSync(file, nulls)
  const create = writes.operations.find(op => op.action.kind === "create")
  const delta = changes(copy, writes, plan(project))
  assert.deepEqual(delta.map(c => c.id).sort(), [adjustment.id, reviewed.id].sort())
  for (const change of delta) {
    assert.equal(change.aspect, "default")
    assert.equal(change.after, "null")
    assert.deepEqual(change.operationIds, [create.id])
  }
  const noDefault = source.replace(", default: 0", "").replace(", default: false", "")
  writeFileSync(file, noDefault)
  const main = plan(copy)
  assert.deepEqual(main.operations.find(op => op.id === update.id).action, update.action)
  const noDefaults = changes(copy, original, main)
  assert.equal(noDefaults.length, 2)
  assert.ok(noDefaults.every(c => c.aspect === "default" && c.after === null && !c.operationIds.length))
  const [error] = failure(project, "source").diagnostics
  assert.match(error.span.file, /group\/create\.ts|group\/request\/create\.ts/)
})

test("新增投影按原字段交付整数和布尔值域，旧批准范围不得自动扩大", t => {
  const copy = copyProject(t, ["apps/reads"])
  const project = join(copy, "apps/reads")
  const file = join(copy, "modules/inventory/api/web/item/response/read.ts")
  const source = readFileSync(file, "utf8")
  const added = "  delta: Item.fields.adjustment,\n  checked: Item.fields.reviewed,\n"
  writeFileSync(file, source.replace("  version:", added + "  version:"))
  const revised = plan(project)
  candidate(t, revised, approval(revised, [top]), /批准范围/)
  const selection = { ...top, output: [...list, "list.delta", "list.checked"] }
  const scope = approval(revised, [selection])
  const [op] = candidate(t, revised, scope).operations
  assert.deepEqual(op.output.fields.slice(3, 5), [
    { name: "delta", kind: "integer", nullable: true, min: -8, max: 12 },
    { name: "checked", kind: "boolean", nullable: true },
  ])
  const model = join(copy, "modules/inventory/model/item.ts")
  writeFileSync(model, readFileSync(model, "utf8").replace("default: false", "default: true"))
  const after = plan(project)
  assert.deepEqual(compareScopes(copy, revised, after, scope, approval(after, [selection])).changes, [])
  const sorted = join(copy, "modules/inventory/api/web/item/top.ts")
  writeFileSync(sorted, readFileSync(sorted, "utf8").replace("row.quantity", "row.adjustment"))
  const [error] = failure(project, "source").diagnostics
  assert.equal(resolve(project, error.span.file), sorted)
  assert.match(error.message, /非空/)
})

test("只把默认值变化追到可能省略该列的创建，包括未列入 values 的列", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const inventory = join(copy, "modules/inventory")
  const model = join(inventory, "model/item.ts")
  const source = readFileSync(model, "utf8")
  const before = plan(project)
  const item = before.models.find(m => m.name === "Item")
  const enabled = item.fields.find(f => f.name === "enabled").id
  const quantity = item.fields.find(f => f.name === "quantity").id
  const changed = source.replace("default: true", "default: false").replace("min: 0", "min: 0, default: 0")
  function defaults(app) {
    writeFileSync(model, source)
    const original = plan(app)
    writeFileSync(model, changed)
    const result = compare(copy, original, plan(app))
    assert.deepEqual(result.migration.proposals.map(p => p.kind), ["defaultChanged", "defaultChanged"])
    return new Map(result.changes.map(c => [c.id, c.operationIds]))
  }
  // quantity 始终必传。enabled 可选，调用者省略时才会使用默认值。
  const create = before.operations.find(op => op.action.kind === "create")
  const explicit = defaults(project)
  assert.deepEqual(explicit.get(quantity), [])
  assert.deepEqual(explicit.get(enabled), [create.id])
  for (const path of ["api/web/group/request/create.ts", "api/web/group/create.ts"]) {
    const file = join(inventory, path)
    writeFileSync(file, readFileSync(file, "utf8").replace(/^ +enabled: .*\n/m, ""))
  }
  assert.deepEqual(defaults(project).get(enabled), [create.id])
  const main = defaults(copy)
  assert.deepEqual(main.get(quantity), [])
  assert.deepEqual(main.get(enabled), [])
})

test("每个模型保留三列系统字段，结构差异按实际创建和更新职责标明受影响的操作", t => {
  const copy = copyProject(t, ["apps/writes"])
  for (const project of [copy, join(copy, "apps/writes")]) {
    const current = plan(project)
    assert.equal(current.models.length, 2)
    const entry = join(project, "src/main.ts")
    writeFileSync(entry, readFileSync(entry, "utf8").replace(/operations: \[.*\]/, "operations: []"))
    const report = compare(copy, plan(project), current)
    assert.ok(report.migration.blockers.includes("manualResolutionRequired"))
    for (const model of current.models) {
      const columns = model.fields.slice(-3)
      assert.deepEqual(columns.map(f => f.column), ["version", "created_at", "updated_at"])
      assert.deepEqual(columns.map(f => f.kind), ["version", "createdAt", "updatedAt"])
      for (const field of columns) {
        assert.equal(field.id, model.id + "/" + field.kind)
        assert.equal(field.name, field.kind)
        assert.deepEqual(field.span, model.span)
        assert.equal(field.nullable, false)
        assert.equal(field.default, null)
        if (field.kind === "version") continue
        const affected = current.operations.filter(({ action }) => {
          if (action.kind === "create") return true
          if (field.kind !== "updatedAt") return false
          if (action.kind === "variantCommand") return action.branches.some(b => b.command.model === model.name)
          return action.kind === "command" && action.model === model.name
        })
        const index = report.changes.findIndex(change => change.id === field.id)
        assert.deepEqual(report.changes[index].operationIds, affected.map(op => op.id).sort())
        const proposal = report.migration.proposals.find(p => p.changeIndex === index)
        assert.equal(proposal.requiresRule, true)
        assert.match(proposal.prerequisite, /历史来源和回填规则/)
      }
    }
  }
})

test("同一投影别名改用另一列系统时间时按身份比较，输出路径须显式批准", t => {
  const copy = copyProject(t, ["apps/reads"])
  const project = join(copy, "apps/reads")
  const file = join(copy, "modules/inventory/api/web/item/response/read.ts")
  const source = readFileSync(file, "utf8")
  function read(name) {
    const text = source.replace("version: Item.fields.version", "version: Item.fields.version,\n  recorded: Item.fields." + name)
    writeFileSync(file, text)
    const result = plan(project)
    const op = result.operations.find(op => op.id === top.operationId)
    const field = op.action.projection.at(-1).field
    assert.equal(field.field, name)
    assert.equal(resolve(project, field.span.file), file)
    assert.equal(text.slice(field.span.start, field.span.end), name)
    candidate(t, result, approval(result, [top]), /list\.recorded/)
    return result
  }
  const before = read("createdAt")
  const model = before.models.find(m => m.name === "Item")
  const report = compare(copy, before, read("updatedAt"))
  assert.equal(report.migration.structureChanged, false)
  const change = report.changes.find(c => c.id === top.operationId && c.aspect === "output")
  assert.equal(change.before.at(-1).source.fieldId, model.id + "/createdAt")
  assert.equal(change.after.at(-1).source.fieldId, model.id + "/updatedAt")
})

test("系统时间不能重声明、占用物理列名或加入组合，三列系统字段都计入上限", t => {
  const { project, file, source } = linksProject(t)
  function insert(names) {
    const fields = names.map((name, i) =>
      "  /** @nowuiId 384219bc-f32a-499d-b01d-" + String(i).padStart(12, "0") + " */\n  " + name + ": Field.integer(),\n")
    writeFileSync(file, source.replace("Model({\n", "Model({\n" + fields.join("")))
  }
  for (const [name, column] of [["CreatedAt", "created_at"], ["UpdatedAt", "updated_at"]]) {
    insert([name])
    const [error] = failure(project, "source").diagnostics
    assert.ok(error.message.includes(column))
    assert.equal(readFileSync(file, "utf8").slice(error.span.start, error.span.end), name + ": Field.integer()")
  }
  insert(["createdAt"])
  assert.ok(failure(project, "source").diagnostics.some(d => resolve(project, d.span.file) === file))
  writeFileSync(file, source.replace("[[fields.targetId]]", "[[fields.updatedAt]]"))
  const [member] = failure(project, "source").diagnostics
  assert.equal(readFileSync(file, "utf8").slice(member.span.start, member.span.end), "updatedAt")
  // GroupLink 已有主键、两个外键及三列系统字段。
  const names = Array.from({ length: 64 - 6 }, (_, i) => "n" + i)
  insert(names)
  assert.equal(plan(project).models.find(m => m.name === "GroupLink").fields.length, 64)
  insert([...names, "last"])
  const [extra] = failure(project, "source").diagnostics
  assert.match(extra.message, /64 列/)
  assert.match(readFileSync(file, "utf8").slice(extra.span.start, extra.span.end), /^targetId:/)
})

test("创建和更新禁止写入系统时间，时间也不能代替旧版本", t => {
  const copy = copyProject(t, ["apps/writes"])
  const directory = join(copy, "modules/inventory/api/web")
  for (const [project, path, from, to, name] of [
    [join(copy, "apps/writes"), "group/create.ts", "groupName: item.name", "createdAt: item.name, groupName: item.name", "createdAt"],
    [copy, "item/update.ts", "memo: item.memo", "updatedAt: item.memo, memo: item.memo", "updatedAt"],
  ]) {
    const file = join(directory, path)
    const source = readFileSync(file, "utf8")
    const edited = source.replace(from, to)
    writeFileSync(file, edited)
    const [error] = failure(project, "source").diagnostics
    assert.equal(resolve(project, error.span.file), file)
    assert.ok(edited.slice(error.span.start, error.span.end).includes(name))
    writeFileSync(file, source)
  }
  const request = join(directory, "item/request/update.ts")
  const update = join(directory, "item/update.ts")
  writeFileSync(request, readFileSync(request, "utf8").replace("Item.fields.version", "Item.fields.updatedAt"))
  writeFileSync(update, readFileSync(update, "utf8").replace("row.version", "row.updatedAt"))
  const [guard] = failure(copy, "source").diagnostics
  assert.match(guard.message, /行键与旧版本/)
  assert.equal(resolve(copy, guard.span.file), update)
})

test("四类时间字段沿用普通投影和集合写入，创建缺项须有默认值，更新可独立省略", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const modelFile = join(copy, "modules/inventory/model/item.ts")
  const item = readFileSync(modelFile, "utf8")
  const requestFile = join(copy, "modules/inventory/api/web/group/request/create.ts")
  const request = readFileSync(requestFile, "utf8")
  function setType(type) {
    writeFileSync(modelFile, item.replace("Field.text({ maxLength: 200, nullable: true, default: null })", type))
  }
  for (const [kind, settings, nullable, initial] of [
    ["instant", "", false, null],
    ["instant", "{ nullable: true }", true, null],
    ["instant", "{ nullable: true, default: null }", true, "null"],
    ["dateOnly", "", false, null],
    ["timeOnly", "{ nullable: true }", true, null],
    ["localDateTime", "{ nullable: true, default: null }", true, "null"],
  ]) {
    setType(`Field.${kind}(${settings})`)
    const main = plan(copy)
    const field = main.models.find(m => m.name === "Item").fields.find(f => f.name === "memo")
    assert.deepEqual([field.kind, field.nullable, field.default], [kind, nullable, initial])
    const query = main.operations.find(op => op.name === "itemWebList").action
    assert.equal(query.projection.find(p => p.name === "memo").field.field, field.name)
    const update = main.operations.find(op => op.name === "itemWebUpdate").action
    assert.equal(update.set.find(a => a.field === field.name).input, "memo")
    const optional = initial !== null
    writeFileSync(requestFile, optional ? request : request.replace("memo.optional()", "memo"))
    const create = plan(project).operations.find(op => op.action.kind === "create").action
    assert.equal(create.child.values.find(v => v.field === field.name).optional, optional)
    const [read] = candidate(t, main, approval(main, [page])).operations
    assert.deepEqual(read.output.fields.find(f => f.name === "memo"), { name: "memo", kind, nullable })
  }
  setType("Field.instant({ nullable: true })")
  const [missing] = failure(project, "source").diagnostics
  assert.match(missing.span.file, /group\/create\.ts|group\/request\/create\.ts/)
  setType('Field.instant({ default: "2026-01-01T00:00:00.000000Z" })')
  const [unsupported] = failure(copy, "source").diagnostics
  assert.equal(resolve(copy, unsupported.span.file), modelFile)
})

const runs = [{
  operationId: "4175c880-208f-429a-b091-5d255ac5a63f", input: [],
  output: ["list.runId", "list.groupId", "list.endedAt"],
}]

test("分页和限量列表按本表可空时间排序，保留方向和主键，旧批准只交付原列表", t => {
  const copy = copyProject(t, ["apps/runs"])
  const project = join(copy, "apps/runs")
  const baseline = plan(project)
  const page = baseline.operations.find(o => o.name === "groupRunWebPage")
  const first = baseline.operations.find(o => o.name === "groupRunWebFirst")
  const text = span => readFileSync(resolve(project, span.file), "utf8").slice(span.start, span.end)
  assert.equal(page.action.kind, "query")
  assert.deepEqual([first.action.bound.kind, first.action.bound.limit, text(first.action.bound.span)], ["limit", 4, "4"])
  for (const [op, direction] of [[page, "desc"], [first, "asc"]]) {
    assert.deepEqual(op.action.orderBy.map(({ field, direction, span }) =>
      [field.model, field.via, field.field, direction, text(span), text(field.span)]), [
      ["GroupRun", null, "endedAt", direction, "orderBy", "row.endedAt"],
      ["GroupRun", null, "runId", "asc", "orderBy", "row.runId"],
    ])
  }
  const result = candidate(t, baseline, approval(baseline, runs))
  assert.deepEqual(result.operations.map(op => op.operationId), [runs[0].operationId])
  const file = resolve(project, page.span.file)
  writeFileSync(file, readFileSync(file, "utf8").replace('"desc"', '"asc"'))
  const revised = plan(project)
  const delta = changes(copy, baseline, revised)
  assert.deepEqual(delta.map(c => [c.id, c.aspect]), [[page.id, "order"]])
  const model = baseline.models.find(m => m.name === "GroupRun")
  const fieldId = model.fields.find(f => f.name === "endedAt").id
  assert.deepEqual(delta[0].after[0], { direction: "asc", source: { modelId: model.id, fieldId, join: null } })
})

test("可空排序只开放给根查询直接列，不扩展服务、分组预览或客户端候选", t => {
  const { copy, project, provider } = serviceProject(t)
  const order = '.orderBy(row => row.itemId, "asc")'
  const nullable = '.orderBy(row => row.memo, "desc")'
  const source = readFileSync(provider, "utf8").replace(order, nullable + order)
  writeFileSync(provider, source)
  const [serviceError] = failure(project, "source").diagnostics
  assert.equal(source.slice(serviceError.span.start, serviceError.span.end), "row.memo")
  assert.match(serviceError.message, /服务转调/)

  const group = join(copy, "modules/inventory/api/web/group/list.ts")
  const preview = readFileSync(group, "utf8").replace('item.quantity, "asc"', 'item.memo, "asc"')
  writeFileSync(group, preview)
  const [previewError] = failure(copy, "source").diagnostics
  assert.equal(preview.slice(previewError.span.start, previewError.span.end), "item.memo")
  assert.match(previewError.message, /分组查询/)

  const { project: reads, file, baseline } = filteredPage(t)
  writeFileSync(file, readFileSync(file, "utf8").replace(order, nullable + order))
  const limited = resolve(reads, baseline.operations.find(op => op.id === top.operationId).span.file)
  writeFileSync(limited, readFileSync(limited, "utf8").replace("row.quantity", "row.adjustment"))
  const changed = plan(reads)
  candidate(t, changed, approval(changed, [filtered]), /分页排序字段/)
  candidate(t, changed, approval(changed, [top]), /可空字段排序/)
})

test("分页不得沿关联读取可空排序字段", t => {
  const copy = copyProject(t)
  const dir = join(copy, "modules/inventory")
  const model = join(dir, "model/group.ts")
  const response = join(dir, "api/web/item/response/list-row.ts")
  const query = join(dir, "api/web/item/list.ts")
  writeFileSync(model, readFileSync(model, "utf8").replace("maxLength: 512", "maxLength: 512, nullable: true"))
  writeFileSync(response, readFileSync(response, "utf8") +
    "\nexport const treePath = Field.via(Item.fields.groupId, Group.fields.treePath)\n")
  const source = readFileSync(query, "utf8").replace("groupName, ItemWebListRow", "treePath, groupName, ItemWebListRow")
    .replace('db.value(row, groupName), "asc"', 'db.value(row, treePath), "asc"')
  writeFileSync(query, source)
  const [error] = failure(copy, "source").diagnostics
  assert.match(error.message, /关联排序/)
  assert.equal(source.slice(error.span.start, error.span.end), "treePath")
})

test("条件唯一模型按本表主键限量读取，候选仅交付外键值和可空瞬时", t => {
  const copy = copyProject(t, ["apps/runs"])
  const project = join(copy, "apps/runs")
  const baseline = plan(project)
  const approved = approval(baseline, runs)
  const value = candidate(t, baseline, approved)
  assert.equal(value.formatVersion, 1)
  const [query] = value.operations
  assert.deepEqual(query.input, { kind: "none" })
  assert.deepEqual(query.output, {
    name: "list", kind: "list", maxItems: 10,
    fields: [
      { name: "runId", kind: "uuid", nullable: false },
      { name: "groupId", kind: "uuid", nullable: false },
      { name: "endedAt", kind: "instant", nullable: true },
    ],
  })
  const json = JSON.stringify(value)
  assert.doesNotMatch(json, /GroupRun|reference|predicate|unique|isNull|fieldId|\.ts"/)
  for (const model of baseline.models) {
    assert.ok(!json.includes(model.id))
    for (const field of model.fields) assert.ok(!json.includes(field.id))
  }
  const [scope] = runs
  candidate(t, baseline, approval(baseline, [{ ...scope, output: scope.output.slice(0, -1) }]), /list\.endedAt/)
  const file = resolve(project, baseline.operations[0].span.file)
  const source = readFileSync(file, "utf8")
  writeFileSync(file, source.replace('"asc"', '"desc"'))
  const descending = plan(project)
  candidate(t, descending, approval(descending, runs), /条件唯一.*主键升序/)
})

function checkGroupReference(t, { app, model, operations, aspect }) {
  const copy = copyProject(t, [app])
  const project = join(copy, app)
  const baseline = plan(project)
  const owner = baseline.models.find(m => m.name === model)
  const target = baseline.models.find(m => m.name === "Group")
  const foreign = owner.fields.find(f => f.name === "groupId")
  const key = target.fields.find(f => f.kind === "primaryKey")
  const groupId = entries => entries.find(p => (aspect === "filter" ? p.input : p.name) === "groupId").source
  const source = {
    modelId: owner.id, fieldId: foreign.id, join: null,
    reference: { modelId: target.id, fieldId: key.id },
  }
  const other = "fd5a3a33-93b2-4eb2-9dfa-0085d9e55a78"
  for (const [declaration, expected] of [
    [foreign, { ...source, fieldId: other }],
    [target, { ...source, reference: { ...source.reference, modelId: other } }],
    [key, { ...source, reference: { ...source.reference, fieldId: other } }],
  ]) {
    const file = resolve(project, declaration.span.file)
    const text = readFileSync(file, "utf8")
    writeFileSync(file, text.replace(declaration.id, other))
    const revised = plan(project)
    const result = compareScopes(copy, baseline, revised, approval(baseline, operations), approval(revised, operations))
    assert.deepEqual(result.changes.map(c => c.aspect), [aspect])
    assert.deepEqual(result.scope.affectedOperationIds, operations.map(op => op.operationId))
    const [change] = result.changes
    assert.deepEqual(groupId(change.before), source)
    assert.deepEqual(groupId(change.after), expected)
    writeFileSync(file, text)
  }
}

test("外键来源与目标主键分别追溯，返回 UUID 不表示读取了目标表", t => {
  checkGroupReference(t, { app: "apps/runs", model: "GroupRun", operations: runs, aspect: "output" })
})

test("分页筛选追溯外键、目标模型和目标主键，同形换源只改变筛选来源", t => {
  checkGroupReference(t, { app: "apps/reads", model: "Item", operations: [filtered], aspect: "filter" })
})

test("重新计算计划摘要也不能把跨模块字段、缺失或重复的主键当作外键目标", t => {
  const baseline = plan(join(sample, "apps/runs"))
  for (const [change, reason] of [
    [target => { target.moduleId = baseline.assembly.project.id }, /同一模块/],
    [(target, key) => { key.kind = "boolean" }, /必须声明一个主键/],
    [target => { target.fields.find(f => f.name === "groupName").kind = "primaryKey" }, /非空主键/],
    [(target, key) => { key.nullable = true }, /非空主键/],
    [(target, key) => { key.id = target.id }, /其他声明/],
  ]) {
    const after = structuredClone(baseline)
    const target = after.models.find(m => m.name === "Group")
    change(target, target.fields.find(f => f.kind === "primaryKey"))
    after.buildId = createHash("sha256").update(JSON.stringify({ ...after, buildId: "" })).digest("hex")
    candidate(t, after, approval(after, runs), reason)
  }
})

test("条件唯一不放行单键、键集和按其他列排序的读取", t => {
  const copy = copyProject(t, ["apps/reads"])
  const file = join(copy, "modules/inventory/model/item.ts")
  writeFileSync(file, readFileSync(file, "utf8").replace("}) {}", `}, fields => ({
  unique: [{ fields: [fields.groupId], where: row => row.memo === null }]
})) {}`))
  const reads = plan(join(copy, "apps/reads"))
  for (const op of [one, keys, top]) candidate(t, reads, approval(reads, [op]), /条件唯一/)
})

test("条件唯一只覆盖实际空值行，条件字段与有序键独立进入差异和核验资料", t => {
  const copy = copyProject(t, ["apps/runs"])
  const project = join(copy, "apps/runs")
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/runs")))
  const model = baseline.models.find(m => m.name === "GroupRun")
  const property = name => model.fields.find(f => f.name === name)
  const key = property("groupId").id
  const end = property("endedAt")
  const file = resolve(project, model.span.file)
  const source = readFileSync(file, "utf8")
  const text = span => source.slice(span.start, span.end)
  const [group] = model.unique
  assert.deepEqual([end.kind, end.nullable, end.default], ["instant", true, null])
  assert.deepEqual(group.fields.map(f => f.fieldId), [key])
  assert.deepEqual([group.predicate.kind, group.predicate.fieldId], ["isNull", end.id])
  assert.equal(text(group.predicate.span), "row.endedAt === null")
  assert.equal(text(group.predicate.fieldSpan), "row.endedAt")
  assert.match(text(group.span), /^\{\s*fields: .*\s+where: .*\s*\}$/)
  const evidence = testEvidence(copy, baseline)
  const reported = evidence.verification.models.find(m => m.modelId === model.id)
  reported.unique = []
  reported.indexes = []
  const verify = () => compare(copy, baseline, baseline, evidence).migration
  const predicate = { kind: "isNull", fieldId: end.id }
  const partial = { fields: [key], predicate }
  assert.deepEqual(verify().blockers, ["protectionUnconfirmed", "partialUniqueCoverageUnknown"])
  for (const entries of [[], [{ fields: [property("runId").id], predicate }],
    [{ fields: [key], predicate: { kind: "isNull", fieldId: key } }], [partial, partial]]) {
    reported.partialUnique = entries
    assert.deepEqual(verify().blockers, ["protectionUnconfirmed"])
  }
  reported.partialUnique = [partial]
  assert.equal(verify().status, "reviewRequired")
  reported.unique = [[key]]
  assert.deepEqual(verify().blockers, ["protectionUnconfirmed"])

  function edit(text) {
    writeFileSync(file, text)
    return plan(project)
  }
  assert.deepEqual(changes(copy, baseline, edit("\n" + source.replaceAll("row", "entry"))), [])
  const ordinary = source.replace(text(group.span), "[fields.groupId]")
  writeFileSync(file, ordinary)
  assert.match(failure(project, "source").diagnostics[0].message, /唯一组/)
  const second = "b17cd9f3-3e11-4b98-8cfe-55b9dc87c10d"
  const two = source.replace("Model({\n", "Model({\n  /** @nowuiId " + second + " */\n  closedAt: Field.instant({ nullable: true }),\n")
  const previous = edit(two)
  const active = resolve(project, baseline.operations[1].span.file)
  writeFileSync(active, readFileSync(active, "utf8").replace("row.endedAt", "row.closedAt"))
  const comparison = compare(copy, previous, edit(two.replace("row.endedAt", "row.closedAt")))
  assert.equal(comparison.migration.structureChanged, true)
  assert.deepEqual(comparison.changes.map(c => c.aspect).sort(), ["bound", "partialUnique"])
  const structure = comparison.changes.find(c => c.aspect === "partialUnique")
  assert.deepEqual(structure.before, [partial])
  assert.equal(structure.after[0].predicate.fieldId, second)
  const lookup = comparison.changes.find(c => c.aspect === "bound")
  assert.equal(lookup.id, baseline.operations[1].id)
  assert.deepEqual(lookup.before.predicate, predicate)
  assert.equal(lookup.after.predicate.fieldId, second)
  assert.deepEqual(comparison.migration.proposals.map(p => [p.kind, p.requiresRule]), [["partialUniqueChanged", true]])
  removeOperation(copy, "runs.ts", "groupRunWebActive")
  assert.deepEqual(changes(copy, edit(source), edit(ordinary)).map(c => c.aspect), ["partialUnique", "unique"])
})

test("条件唯一拒绝非空列、捕获、非严格比较与额外条件，保留同键的全表普通索引", async () => {
  const project = join(sample, "apps/runs")
  await using session = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  const base = await session.analyze({ revision: "base" })
  assert.deepEqual(base.diagnostics, [])
  const file = base.facts.declarations.find(d => d.name === "GroupRun").span.file
  const source = readFileSync(resolve(project, file), "utf8")
  const condition = "row.endedAt === null"
  for (const [revision, text, fragment] of [
    ["non-null", source.replace("nullable: true", ""), "row.endedAt"],
    ["capture", source.replace("row.endedAt", "fields.endedAt"), "fields"],
    ["loose", source.replace("===", "=="), "row.endedAt == null"],
    ["other", source.replace(condition, condition + " || Date.now() > 0"), condition + " || Date.now() > 0"],
  ]) {
    const { diagnostics } = await session.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1, revision)
    const [error] = diagnostics
    assert.equal(error.span.file, file)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, error.message)
  }
  const indexed = source.replace("unique: [{", "indexes: [[fields.groupId]], unique: [{")
  const valid = await session.analyze({ revision: "indexed", edits: [{ file, text: indexed }] })
  assert.deepEqual(valid.diagnostics, [])
})

const values = [{
  operationId: "d545b60f-89dd-4fd5-9733-f09799140b96", input: [], output: ["list.valueId", "list.status", "list.delta"],
}]

test("枚举键按原字面量定位，同形字段换来源时按身份追溯，长整数保留精度和可空性", t => {
  const copy = copyProject(t, ["apps/values"])
  const project = join(copy, "apps/values")
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/values")))
  const [model] = baseline.models
  const [operation] = baseline.operations
  const state = model.fields.find(f => f.name === "state")
  const delta = model.fields.find(f => f.name === "delta")
  const file = span => resolve(project, span.file)
  const text = span => readFileSync(file(span), "utf8").slice(span.start, span.end)
  assert.deepEqual([state.kind, state.nullable, delta.kind, delta.nullable], ["enum", false, "int64", true])
  assert.deepEqual(state.enumValues.map(v => v.key), ["A", "a", "甲", "😀"])
  for (const value of state.enumValues) assert.equal(text(value.span), JSON.stringify(value.key))
  for (const field of model.fields) assert.equal("enumValues" in field, field === state)
  const status = operation.action.projection.find(p => p.name === "status")
  assert.equal(status.field.field, "state")
  assert.equal(text(status.span), "status: ValueSample.fields.state")
  assert.equal(text(status.field.span), "state")
  const approved = approval(baseline, values)
  const projected = candidate(t, baseline, approved)
  assert.equal(projected.formatVersion, 1)
  const [query] = projected.operations
  assert.deepEqual(query.input, { kind: "none" })
  assert.deepEqual(query.output, {
    name: "list", kind: "list", maxItems: 10,
    fields: [
      { name: "valueId", kind: "uuid", nullable: false },
      { name: "status", kind: "enum", nullable: false, values: ["A", "a", "甲", "😀"] },
      { name: "delta", kind: "int64", nullable: true, min: "-9223372036854775808" },
    ],
  })
  assert.doesNotMatch(JSON.stringify(projected), /"state"|enumValues|\.ts"|fieldId|sourceSpan/)
  candidate(t, baseline, approval(baseline, [{ ...values[0], output: ["list.valueId", "list.state", "list.delta"] }]), /输出/)

  const modelSource = readFileSync(file(model.span), "utf8")
  const rowSource = readFileSync(file(status.span), "utf8")
  const other = "ab949af6-f207-4231-b507-e646fa34caf1"
  writeFileSync(file(model.span), modelSource.replace("Model({\n",
    'Model({\n  /** @nowuiId ' + other + ' */\n  phase: Field.enum(["A", "a", "甲", "😀"]),\n'))
  const original = plan(project)
  writeFileSync(file(status.span), rowSource.replace("fields.state", "fields.phase"))
  const retargeted = plan(project)
  const changed = compare(copy, original, retargeted)
  assert.equal(changed.migration.structureChanged, false)
  assert.deepEqual(changed.changes.map(c => c.aspect), ["output"])
  const [output] = changed.changes
  assert.equal(output.before.find(p => p.name === "status").source.fieldId, state.id)
  assert.equal(output.after.find(p => p.name === "status").source.fieldId, other)
  const delivered = compareScopes(copy, original, retargeted, approval(original, values), approval(retargeted, values))
  assert.deepEqual(delivered.changes, [output])

  writeFileSync(file(status.span), rowSource)
  writeFileSync(file(model.span), modelSource.replace("Field.int64({ nullable: true })", "Field.int64()"))
  const required = plan(project)
  assert.equal(required.models[0].fields.find(f => f.id === delta.id).nullable, false)
  const [difference] = compareScopes(copy, baseline, required, approved, approval(required, values)).changes
  assert.equal(difference.aspect, "contract")
  assert.deepEqual(difference.after.output.fields[2], { ...query.output.fields[2], nullable: false })
})

test("枚举换序和等价转义不改变值域，换键仍须核对旧数据、任务和消费者", t => {
  const copy = copyProject(t, ["apps/values"])
  const project = join(copy, "apps/values")
  const baseline = plan(project)
  const state = baseline.models[0].fields.find(f => f.kind === "enum")
  const file = resolve(project, state.span.file)
  const source = readFileSync(file, "utf8")
  function edit(keys) {
    writeFileSync(file, source.replace('["A", "a", "甲", "😀"]', keys))
    return plan(project)
  }
  const reordered = edit('["\\uD83D\\uDE00", "甲", "a", "\\x41"]')
  assert.notEqual(reordered.buildId, baseline.buildId)
  const same = compare(copy, baseline, reordered)
  assert.deepEqual(same.changes, [])
  assert.equal(same.migration.structureChanged, false)
  const scope = approval(baseline, values)
  const delivery = after => compareScopes(copy, baseline, after, scope, approval(after, values))
  candidate(t, reordered, scope, /构建版本/)
  const reorderedScope = delivery(reordered)
  assert.notEqual(reorderedScope.previousCandidateId, reorderedScope.candidateId)
  assert.deepEqual(reorderedScope.changes, [])

  const added = edit('["A", "a", "甲", "😀", "é", "e\\u0301"]')
  const expanded = compare(copy, baseline, added)
  assert.equal(expanded.migration.proposals[0].kind, "enumValuesAdded")
  assert.equal(expanded.changes[0].after.length, 6)
  const [addition] = delivery(added).changes
  assert.equal(addition.aspect, "contract")
  assert.deepEqual(addition.after.output.fields[1].values, ["A", "a", "e\u0301", "é", "甲", "😀"])
  const replaced = edit('["A", "B", "甲", "😀"]')
  const result = compare(copy, baseline, replaced, testEvidence(copy, baseline))
  assert.deepEqual(result.changes.map(c => [c.id, c.aspect, c.operationIds]), [
    [state.id, "enumValues", [baseline.operations[0].id]],
  ])
  assert.deepEqual(result.changes[0].before, ["A", "a", "甲", "😀"])
  assert.deepEqual(result.changes[0].after, ["A", "B", "甲", "😀"])
  assert.equal(result.migration.structureChanged, true)
  assert.equal(result.migration.proposals[0].kind, "enumValuesRemoved")
  assert.ok(result.migration.blockers.includes("manualResolutionRequired"))
  const [replacement] = delivery(replaced).changes
  assert.equal(replacement.aspect, "contract")
  assert.deepEqual(replacement.before.output.fields[1].values, result.changes[0].before)
  assert.deepEqual(replacement.after.output.fields[1].values, result.changes[0].after)

  // U+E000 在 UTF-8 下排在补充平面之前，按 JS 默认 UTF-16 码元排序会反过来。
  const special = edit(JSON.stringify(["😀", "\ue000", 'a"b', "a\\b", "a\nb"]))
  const [query] = candidate(t, special, approval(special, values)).operations
  assert.deepEqual(query.output.fields[1].values, ["a\nb", 'a"b', "a\\b", "\ue000", "😀"])
})

test("枚举拒绝空键、解码后重复的键、非法文本和计算值，错误定位到原项", async () => {
  const project = join(sample, "apps/values")
  await using session = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  const base = await session.analyze({ revision: "base" })
  assert.deepEqual(base.diagnostics, [])
  const file = base.facts.declarations.find(d => d.name === "ValueSample").span.file
  const source = readFileSync(resolve(project, file), "utf8")
  for (const [revision, key, reason] of [
    ["empty", '""', /不能为空/],
    ["duplicate", '"\\x41"', /重复/],
    ["surrogate", '"\\ud800"', /代理码元/],
    ["zero", '"\\u0000"', /U\+0000/],
    ["expression", '"b" + "c"', /字面量/],
  ]) {
    const text = source.replace('"a"', key)
    const { diagnostics } = await session.analyze({ revision, edits: [{ file, text }] })
    assert.equal(diagnostics.length, 1, revision)
    const [error] = diagnostics
    assert.match(error.message, reason)
    assert.equal(error.span.file, file)
    assert.equal(text.slice(error.span.start, error.span.end), key)
  }
})

test("分页投影沿关联键读取日期时，同样核对来源模型的条件唯一约束", t => {
  const copy = copyProject(t)
  const group = join(copy, "modules/inventory/model/group.ts")
  const source = readFileSync(group, "utf8").replace("Model({", `Model({
  /** @nowuiId cfb49e66-a47a-4fa1-9ea7-2a5457992bee */
  endedOn: Field.dateOnly({ nullable: true }),`)
  writeFileSync(group, source)
  const row = join(copy, "modules/inventory/api/web/item/response/list-row.ts")
  writeFileSync(row, readFileSync(row, "utf8")
    .replace("export class", "const endedOn = Field.via(Item.fields.groupId, Group.fields.endedOn)\n\nexport class")
    .replace("memo: Item.fields.memo", "memo: endedOn"))
  const before = plan(copy)
  const [query] = candidate(t, before, approval(before, [page])).operations
  assert.deepEqual(query.output.fields.find(f => f.name === "memo"), { name: "memo", kind: "dateOnly", nullable: true })

  writeFileSync(group, source.replace("Field.dateOnly", "Field.instant"))
  const joined = plan(copy)
  candidate(t, joined, approval(joined, [page]), /list\.memo.*仅支持本表直接投影/)

  writeFileSync(group, source.replace("}) {}", `}, fields => ({
  unique: [{ fields: [fields.groupName], where: row => row.endedOn === null }]
})) {}`))
  const after = plan(copy)
  candidate(t, after, approval(after, [page]), /条件唯一/)
})

const calendar = [{
  operationId: "f5fefc5b-ffa4-48d4-b333-6066e8c5ec82", input: [],
  output: ["list.calendarId", "list.day", "list.clock", "list.local"],
}]

test("日期候选只交付获准的四列，本地时间改成瞬时必须明确转换规则", t => {
  const copy = copyProject(t, ["apps/calendar"])
  const project = join(copy, "apps/calendar")
  const manifest = join(project, "package.json")
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/calendar")))
  assert.equal(baseline.assembly.project.id, JSON.parse(readFileSync(manifest, "utf8")).nowui.id)
  const [model] = baseline.models
  const [operation] = baseline.operations
  const columns = operation.action.projection.map(p => {
    const field = model.fields.find(f => f.name === p.field.field)
    assert.equal(p.field.model, model.name)
    assert.equal(p.name, field.name)
    assert.equal(field.nullable, false)
    return [p.name, field.kind]
  })
  assert.deepEqual(columns, [
    ["calendarId", "primaryKey"], ["day", "dateOnly"], ["clock", "timeOnly"], ["local", "localDateTime"],
  ])
  const approved = approval(baseline, calendar)
  const projected = candidate(t, baseline, approved)
  assert.equal(projected.formatVersion, 1)
  const [query] = projected.operations
  assert.deepEqual(query.input, { kind: "none" })
  assert.deepEqual(query.output, {
    name: "list", kind: "list", maxItems: 10,
    fields: [
      { name: "calendarId", kind: "uuid", nullable: false },
      { name: "day", kind: "dateOnly", nullable: false },
      { name: "clock", kind: "timeOnly", nullable: false },
      { name: "local", kind: "localDateTime", nullable: false },
    ],
  })
  const [scope] = calendar
  candidate(t, baseline, approval(baseline, [{ ...scope, output: scope.output.slice(0, -1) }]), /输出路径 list\.local/)

  const local = model.fields.find(f => f.kind === "localDateTime")
  const file = resolve(project, local.span.file)
  const source = readFileSync(file, "utf8")
  writeFileSync(file, source.replace("Field.localDateTime()", "Field.instant()"))
  const instant = plan(project)
  const delivery = compareScopes(copy, baseline, instant, approved, approval(instant, calendar))
  assert.deepEqual(delivery.changes.map(c => c.aspect), ["contract"])
  assert.deepEqual(delivery.changes[0].after.output.fields.at(-1), { name: "local", kind: "instant", nullable: false })
  const change = compare(copy, baseline, instant)
  assert.deepEqual(change.changes.map(c => [c.id, c.aspect, c.before, c.after, c.operationIds]), [
    [local.id, "kind", "localDateTime", "instant", [operation.id]],
  ])
  assert.equal(change.migration.structureChanged, true)
  assert.equal(change.migration.proposals[0].kind, "conversionRequired")
  assert.match(change.migration.proposals[0].prerequisite, /不得推断时区/)
  assert.ok(change.migration.blockers.includes("manualResolutionRequired"))

  writeFileSync(file, source)
  rmSync(manifest)
  const [missing] = failure(project, "source").diagnostics
  assert.equal(missing.span.file, "src/main.ts")
  assert.match(missing.message, /入口与应用配置须属于同一工程/)
})

test("日期候选的公开类型与可空性按合同比较，同形换源单独追溯", t => {
  const copy = copyProject(t, ["apps/calendar"])
  const project = join(copy, "apps/calendar")
  const baseline = plan(project)
  const approved = approval(baseline, calendar)
  const delivery = after => compareScopes(copy, baseline, after, approved, approval(after, calendar))
  const [model] = baseline.models
  const file = resolve(project, model.span.file)
  const source = readFileSync(file, "utf8")
  writeFileSync(file, source.replace("Field.timeOnly()", "Field.dateOnly()")
    .replace("Field.localDateTime()", "Field.localDateTime({ nullable: true })"))
  const revised = plan(project)
  candidate(t, revised, approved, /构建版本/)
  const contract = delivery(revised)
  assert.deepEqual(contract.changes.map(c => c.aspect), ["contract"])
  const fields = contract.changes[0].after.output.fields
  assert.deepEqual(fields.find(f => f.name === "clock"), { name: "clock", kind: "dateOnly", nullable: false })
  assert.deepEqual(fields.find(f => f.name === "local"), { name: "local", kind: "localDateTime", nullable: true })

  const local = model.fields.find(f => f.name === "local")
  const other = "7cbeaede-2ec5-47b5-87d6-a1f299351c16"
  writeFileSync(file, source.replace("Model({\n",
    "Model({\n  /** @nowuiId " + other + " */\n  alternate: Field.localDateTime(),\n"))
  assert.deepEqual(delivery(plan(project)).changes, [])
  const row = resolve(project, baseline.operations[0].span.file)
  writeFileSync(row, readFileSync(row, "utf8").replace("fields.local", "fields.alternate"))
  const retargeted = delivery(plan(project))
  assert.deepEqual(retargeted.changes.map(c => c.aspect), ["output"])
  const [output] = retargeted.changes
  assert.equal(output.before.find(p => p.name === "local").source.fieldId, local.id)
  assert.equal(output.after.find(p => p.name === "local").source.fieldId, other)
})

const decimals = {
  operationId: "5d2254d3-c07d-4d18-b845-9bfe89013fe8", input: [],
  output: ["list.sampleId", "list.fraction", "list.price", "list.unit",
    "list.secondPrice", "list.version", "list.createdAt", "list.updatedAt"],
}

test("两笔金额按公开别名共用一个币种，系统时间逐列核准且不暴露内部来源", t => {
  const baseline = plan(join(sample, "apps/decimals"))
  const value = candidate(t, baseline, approval(baseline, [decimals]))
  assert.equal(value.formatVersion, 1)
  assert.deepEqual(value.operations.map(op => op.operationId), [decimals.operationId])
  const [query] = value.operations
  assert.deepEqual(query.input, { kind: "none" })
  assert.deepEqual(query.output, {
    name: "list", kind: "list", maxItems: 10,
    fields: [
      { name: "sampleId", kind: "uuid", nullable: false },
      { name: "fraction", kind: "decimal", nullable: false, precision: 6, scale: 6 },
      { name: "price", kind: "decimal", nullable: false, precision: 18, scale: 2, currency: "unit" },
      { name: "unit", kind: "currency", nullable: false },
      { name: "secondPrice", kind: "decimal", nullable: false, precision: 18, scale: 2, currency: "unit" },
      { name: "version", kind: "version", nullable: false },
      { name: "createdAt", kind: "instant", nullable: false },
      { name: "updatedAt", kind: "instant", nullable: false },
    ],
  })
  assert.doesNotMatch(JSON.stringify(value), /currencyCode|amount|secondAmount|fieldId|DecimalSample|WebUpdate|\.ts"/)
  for (const path of ["list.unit", "list.createdAt", "list.updatedAt"]) {
    const output = decimals.output.filter(name => name !== path)
    candidate(t, baseline, approval(baseline, [{ ...decimals, output }]), new RegExp(path, "u"))
  }
  for (const replacement of [
    { id: baseline.models[0].id + "/updatedAt" },
    { id: "6469f50b-036c-4284-ab08-15d55ac10244", kind: "instant" },
  ]) {
    const invalid = structuredClone(baseline)
    Object.assign(invalid.models[0].fields.find(f => f.kind === "createdAt"), replacement)
    invalid.buildId = createHash("sha256").update(JSON.stringify({ ...invalid, buildId: "" })).digest("hex")
    candidate(t, invalid, approval(invalid, [decimals]), /系统字段必须由所属模型派生/)
  }
})

test("当前候选要求完整有序的系统列及模型位置，旧表仍可核对时间回填", t => {
  const baseline = plan(join(sample, "apps/decimals"))
  function revised(change) {
    const after = structuredClone(baseline)
    const query = after.operations.find(op => op.id === decimals.operationId).action
    change(after.models[0].fields, query.projection)
    after.buildId = createHash("sha256").update(JSON.stringify({ ...after, buildId: "" })).digest("hex")
    return after
  }
  const moved = revised(fields => { fields.at(-1).span = fields[0].span })
  const swapped = revised(fields => { fields.push(fields.splice(-2, 1)[0]) })
  const missing = revised((fields, output) => {
    fields.pop()
    output.pop()
  })
  for (const changed of [moved, swapped, missing]) {
    const output = changed === missing ? decimals.output.slice(0, -1) : decimals.output
    candidate(t, changed, approval(changed, [{ ...decimals, output }]), /系统字段/)
  }

  const old = revised((fields, output) => {
    fields.splice(-2)
    output.splice(-2)
  })
  const report = compare(copyProject(t), old, baseline)
  assert.ok(report.migration.blockers.includes("manualResolutionRequired"))
  for (const name of ["createdAt", "updatedAt"]) {
    const index = report.changes.findIndex(c => c.id === baseline.models[0].id + "/" + name)
    const proposal = report.migration.proposals.find(p => p.changeIndex === index)
    assert.equal(proposal.requiresRule, true)
    assert.match(proposal.prerequisite, /历史来源和回填规则/)
  }
})

test("同形金额和系统时间互换来源只改变来源差异，币种改名则两处合同都改变", t => {
  const copy = copyProject(t, ["apps/decimals"])
  const project = join(copy, "apps/decimals")
  const before = plan(project)
  const approved = approval(before, [decimals])
  const file = resolve(project, before.operations.find(o => o.id === decimals.operationId).span.file)
  const text = readFileSync(file, "utf8")
  const swap = { amount: "secondAmount", secondAmount: "amount", createdAt: "updatedAt", updatedAt: "createdAt" }
  writeFileSync(file, text.replace(/fields\.(amount|secondAmount|createdAt|updatedAt)/g, (_, name) => "fields." + swap[name]))
  const swapped = plan(project)
  const report = compareScopes(copy, before, swapped, approved, approval(swapped, [decimals]))
  assert.deepEqual(report.changes.map(c => c.aspect), ["output"])
  const [change] = report.changes
  for (const [left, right] of [["price", "secondPrice"], ["createdAt", "updatedAt"]]) {
    const original = change.before.find(p => p.name === left).source
    assert.notEqual(original.fieldId, change.after.find(p => p.name === left).source.fieldId)
    assert.deepEqual(original, change.after.find(p => p.name === right).source)
  }

  writeFileSync(file, text.replace("unit:", "code:"))
  const renamed = plan(project)
  const output = decimals.output.map(path => path === "list.unit" ? "list.code" : path)
  const current = approval(renamed, [{ ...decimals, output }])
  const alias = compareScopes(copy, before, renamed, approved, current).changes.find(c => c.aspect === "contract")
  const bindings = query => query.output.fields.filter(f => f.currency).map(f => [f.name, f.currency])
  assert.deepEqual(bindings(alias.before), [["price", "unit"], ["secondPrice", "unit"]])
  assert.deepEqual(bindings(alias.after), [["price", "code"], ["secondPrice", "code"]])

  writeFileSync(file, text.replace("  unit:", "  code: DecimalSample.fields.currencyCode,\n  unit:"))
  const ambiguous = plan(project)
  const both = approval(ambiguous, [{ ...decimals, output: [...decimals.output, "list.code"] }])
  candidate(t, ambiguous, both, /原币种字段已有其他公开名/)
})

test("小数按原字段身份配对币种，公开别名不改变来源，错投和漏投都阻断", t => {
  const copy = copyProject(t, ["apps/decimals"])
  const project = join(copy, "apps/decimals")
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/decimals")))
  const [model] = baseline.models
  const op = baseline.operations.find(o => o.name === "decimalSampleWebList")
  const update = baseline.operations.find(o => o.name === "decimalSampleWebUpdate")
  assert.equal(op.action.kind, "boundedQuery")
  assert.equal(update.action.kind, "command")
  const amount = model.fields.find(f => f.name === "amount")
  const unit = model.fields.find(f => f.kind === "currency")
  const modelFile = resolve(project, model.span.file)
  const rowFile = resolve(project, op.span.file)
  const source = readFileSync(modelFile, "utf8")
  const row = readFileSync(rowFile, "utf8")
  const link = amount.decimal.currency
  assert.equal(link.fieldId, unit.id)
  assert.equal(model.fields.find(f => f.name === "secondAmount").decimal.currency.fieldId, unit.id)
  assert.equal(source.slice(link.span.start, link.span.end), '"currencyCode"')
  assert.deepEqual(model.fields.find(f => f.name === "fraction").decimal, { precision: 6, scale: 6 })
  assert.deepEqual(op.action.projection.map(p => [p.name, p.field.field]), [
    ["sampleId", "sampleId"], ["fraction", "fraction"], ["price", "amount"], ["unit", "currencyCode"],
    ["secondPrice", "secondAmount"], ["version", "version"], ["createdAt", "createdAt"], ["updatedAt", "updatedAt"],
  ])
  const second = "e2831565-2045-4cf6-b827-c21c8df2f97e"
  const two = source.replace("Model({\n", "Model({\n  /** @nowuiId " + second + " */\n  otherCode: Field.currency(),\n")
  writeFileSync(modelFile, two)
  const original = plan(project)
  const alternate = row.replace("fields.currencyCode", "fields.otherCode")
  const wrongSource = structuredClone(original)
  wrongSource.models[0].fields.find(f => f.id === amount.id).decimal.currency.fieldId = second
  wrongSource.buildId = createHash("sha256").update(JSON.stringify({ ...wrongSource, buildId: "" })).digest("hex")
  candidate(t, wrongSource, approval(wrongSource, [decimals]), /list\.price.*原币种投影/)
  for (const text of [row.replace("unit: DecimalSample.fields.currencyCode,", ""), alternate]) {
    writeFileSync(rowFile, text)
    const [error] = failure(project, "source").diagnostics
    assert.match(error.message, /原币种字段/)
    assert.equal(text.slice(error.span.start, error.span.end), "amount")
  }
  // 只改第一笔金额的绑定，第二笔仍须保留原币种。
  writeFileSync(rowFile, alternate.replace("  secondPrice:", "  secondUnit: DecimalSample.fields.currencyCode,\n  secondPrice:"))
  const before = plan(project)
  writeFileSync(modelFile, two.replace('"currencyCode"', '"otherCode"'))
  const rebound = plan(project)
  const scope = [{ ...decimals, output: [...decimals.output, "list.secondUnit"] }]
  const delivered = compareScopes(copy, before, rebound, approval(before, scope), approval(rebound, scope))
  assert.deepEqual(delivered.changes.map(c => c.aspect), ["contract", "output"])
  const [contract, output] = delivered.changes
  assert.equal(contract.before.output.fields.find(f => f.name === "price").currency, "secondUnit")
  assert.equal(contract.after.output.fields.find(f => f.name === "price").currency, "unit")
  const originalPrice = output.before.find(p => p.name === "price").source
  assert.equal(originalPrice.currencyFieldId, unit.id)
  assert.deepEqual(output.after.find(p => p.name === "price").source, { ...originalPrice, currencyFieldId: second })
  assert.equal(output.after.find(p => p.name === "secondPrice").source.currencyFieldId, unit.id)
  const result = compare(copy, original, rebound)
  const binding = result.changes.find(c => c.aspect === "currencyFieldId")
  assert.deepEqual([binding.id, binding.before, binding.after], [amount.id, unit.id, second])
  assert.deepEqual(binding.operationIds, [op.id, update.id].sort())
  assert.equal(result.migration.structureChanged, true)
  assert.equal(result.migration.proposals[0].kind, "currencyBindingChanged")
  assert.ok(result.migration.blockers.includes("manualResolutionRequired"))
})

test("同一模型经两个外键关联时，金额不能借用另一行的币种", t => {
  const copy = copyProject(t)
  const root = join(copy, "modules/inventory")
  function add(file, fields) {
    const path = join(root, "model", file)
    const source = readFileSync(path, "utf8")
    writeFileSync(path, source.replace("Model({", "Model({" + fields))
  }
  add("group.ts", `
  /** @nowuiId c7d61b3a-c48f-4165-8bc1-1fbb5a62b473 */
  unit: Field.currency(),
  /** @nowuiId a634cf64-3375-4027-8fed-abaa121beffa */
  amount: Field.decimal({ precision: 18, scale: 2, currency: "unit" }),`)
  add("item.ts", `
  /** @nowuiId 2251d2e7-cf89-4640-8a8b-3900d92f6690 */
  otherGroupId: Field.reference(() => Group),`)
  const file = join(root, "api/web/item/response/list-row.ts")
  const row = readFileSync(file, "utf8").replace("export class", `
export const price = Field.via(Item.fields.groupId, Group.fields.amount)
export const unit = Field.via(Item.fields.groupId, Group.fields.unit)
export class`).replace("  groupName,", "  groupName, price, unit,")
  writeFileSync(file, row)
  const linked = plan(copy)
  const list = linked.operations.find(op => op.name === "itemWebList")
  const pair = list.action.projection.filter(p => ["price", "unit"].includes(p.name))
  assert.deepEqual(pair.map(p => p.field.via), ["groupId", "groupId"])
  const output = [...page.output, "list.price", "list.unit"]
  candidate(t, linked, approval(linked, [{ ...page, output }]), /list\.price.*本表直接投影/)
  writeFileSync(file, row.replace("groupId, Group.fields.unit", "otherGroupId, Group.fields.unit"))
  const [error] = failure(copy, "source").diagnostics
  assert.equal(resolve(copy, error.span.file), file)
  assert.match(error.message, /关联角色/)
})

test("集合更新保留两笔金额和币种的原项来源，禁止错列、跨项和金额计算", t => {
  const copy = copyProject(t, ["apps/decimals"])
  const project = join(copy, "apps/decimals")
  const baseline = plan(project)
  const update = baseline.operations.find(op => op.name === "decimalSampleWebUpdate")
  const command = update.action
  const file = resolve(project, update.span.file)
  const source = readFileSync(file, "utf8")
  const fragment = span => source.slice(span.start, span.end)
  assert.deepEqual([command.kind, command.items, command.minItems, command.maxItems, command.recovery],
    ["command", "items", 1, 100, null])
  assert.deepEqual([fragment(command.key.span), fragment(command.version.span)],
    ["row.sampleId === item.sampleId", "row.version === item.version"])
  const columns = ["amount", "secondAmount", "currencyCode"]
  assert.deepEqual(command.set.map(a => [a.field, a.input, fragment(a.inputSpan)]),
    columns.map(name => [name, name, "item." + name]))
  candidate(t, baseline, approval(baseline, [{
    operationId: update.id, input: ["sampleId", "version", ...columns].map(k => "items." + k),
    output: ["list.sampleId", "list.version"],
  }]), /显式指定/)
  for (const [replacement, code, marked] of [
    ["item.secondAmount", "NUI2001", "item.secondAmount"],
    ["input.items[0]!.amount", "NUI1001", "input.items[0]!"],
    ["item.amount?.add(item.secondAmount!)", "NUI1001", "item.amount?.add(item.secondAmount!)"],
  ]) {
    const text = source.replace("amount: item.amount", "amount: " + replacement)
    writeFileSync(file, text)
    const [error] = failure(project, "source").diagnostics
    assert.equal(error.code, code, error.message)
    assert.equal(resolve(project, error.span.file), file)
    assert.equal(text.slice(error.span.start, error.span.end), marked)
  }
})

test("仅阻断直接更新可空金额或更新它绑定的币种，保留读取和无币种小数", t => {
  const copy = copyProject(t, ["apps/decimals"])
  const project = join(copy, "apps/decimals")
  const baseline = plan(project)
  const file = resolve(project, baseline.models[0].span.file)
  const source = readFileSync(file, "utf8")
  const nullable = source.replace("secondAmount: Field.decimal({", "secondAmount: Field.decimal({ nullable: true,")
  const extra = '  /** @nowuiId 307e2359-1870-4957-8443-676366ae7f2b */\n' +
    '  extra: Field.decimal({ nullable: true, precision: 8, scale: 2, currency: "currencyCode" }),\n'
  for (const [model, assignment] of [
    [nullable, "secondAmount: item.secondAmount"],
    [source.replace("Model({\n", "Model({\n" + extra), "currencyCode: item.currencyCode"],
  ]) {
    writeFileSync(file, model)
    const [error] = failure(project, "source").diagnostics
    assert.match(error.message, /可空金额/)
    const command = readFileSync(resolve(project, error.span.file), "utf8")
    assert.equal(command.slice(error.span.start, error.span.end), assignment)
  }
  writeFileSync(file, nullable.replace('nullable: true, precision: 18, scale: 2, currency: "currencyCode"', 'nullable: true, precision: 18, scale: 2'))
  const plain = plan(project).models[0].fields.find(f => f.name === "secondAmount")
  assert.equal(plain.nullable, true)
  assert.equal(plain.decimal.currency, undefined)

  const other = '  /** @nowuiId 318d382a-8114-470d-91c1-cdbcc44f020a */\n  otherCode: Field.currency(),\n'
  writeFileSync(file, source.replace("Model({\n", "Model({\n" + other + extra.replace("currencyCode", "otherCode")))
  const unrelated = plan(project).operations.find(op => op.name === "decimalSampleWebUpdate")
  assert.ok(unrelated.action.set.some(a => a.field === "currencyCode"))

  writeFileSync(file, nullable)
  const entry = join(copy, "modules/inventory/decimals.ts")
  const group = readFileSync(entry, "utf8").replace(/import .*decimalSampleWebUpdate.*\n/, "")
  writeFileSync(entry, group.replace(", decimalSampleWebUpdate]", "]"))
  const read = plan(project)
  assert.deepEqual(read.operations.map(op => op.name), ["decimalSampleWebList"])
  assert.ok(read.operations[0].action.projection.some(p => p.field.field === "secondAmount"))
})

test("金额或币种单列更新只声明该列写入，差异仍能追到关联字段", t => {
  const copy = copyProject(t, ["apps/decimals"])
  const project = join(copy, "apps/decimals")
  const baseline = plan(project)
  const [model] = baseline.models
  const fieldId = name => model.fields.find(f => f.name === name).id
  const amount = fieldId("amount")
  const second = fieldId("secondAmount")
  const unit = fieldId("currencyCode")
  const update = baseline.operations.find(op => op.name === "decimalSampleWebUpdate")
  const file = resolve(project, update.span.file)
  const request = join(copy, "modules/inventory/api/web/decimal-sample/request/update.ts")
  const originals = [file, request].map(path => [path, readFileSync(path, "utf8")])
  const modelFile = resolve(project, model.span.file)
  const source = readFileSync(modelFile, "utf8")
  const tighter = source.replace("secondAmount: Field.decimal({ precision: 18", "secondAmount: Field.decimal({ precision: 17")
  for (const name of ["amount", "currencyCode"]) {
    for (const [path, text] of originals) {
      const lines = text.split("\n").filter(line =>
        !update.action.set.some(a => a.field !== name && line.trimStart().startsWith(a.field + ":")))
      writeFileSync(path, lines.join("\n"))
    }
    writeFileSync(modelFile, source)
    const single = plan(project)
    const delta = changes(copy, baseline, single).filter(c => c.id === update.id)
    assert.deepEqual(delta.find(c => c.aspect === "write").after, [{ fieldId: fieldId(name), input: name }])
    if (name === "amount") {
      const checks = delta.find(c => c.aspect === "currencyChecks")
      assert.deepEqual(checks.before, { [amount]: unit, [second]: unit })
      assert.deepEqual(checks.after, { [amount]: unit })
      writeFileSync(modelFile, source.replace(unit, "78172648-6ca6-4f79-8caf-82a4c4d597f4"))
      const removed = changes(copy, single, plan(project)).find(c => c.id === unit)
      assert.ok(removed.operationIds.includes(update.id))
    } else {
      assert.ok(!delta.some(c => c.aspect === "currencyChecks"))
    }
    writeFileSync(modelFile, tighter)
    const change = changes(copy, single, plan(project)).find(c => c.id === second)
    assert.equal(change.operationIds.includes(update.id), name === "currencyCode")
  }
})

test("小数精度按整数位和小数位分别核对，放宽也可能改变传输编码", t => {
  const copy = copyProject(t, ["apps/decimals"])
  const project = join(copy, "apps/decimals")
  const baseline = plan(project)
  const file = resolve(project, baseline.models[0].span.file)
  const source = readFileSync(file, "utf8")
  const evidence = testEvidence(copy, baseline)
  for (const [precision, scale, tightened, encodingChanged] of [
    [19, 4, true, true], [18, 1, true, true], [17, 2, true, false],
    [19, 3, false, true], [19, 2, false, false],
  ]) {
    writeFileSync(file, source.replace("precision: 18, scale: 2", `precision: ${precision}, scale: ${scale}`))
    const current = plan(project)
    const result = compare(copy, baseline, current, evidence)
    const [change] = result.changes
    const [proposal] = result.migration.proposals
    assert.equal(change.aspect, "decimal")
    const scope = compareScopes(copy, baseline, current, approval(baseline, [decimals]), approval(current, [decimals]))
    assert.deepEqual(scope.changes.map(c => c.aspect), ["contract"])
    const { fields } = scope.changes[0].after.output
    assert.deepEqual(fields.find(f => f.name === "price"),
      { name: "price", kind: "decimal", nullable: false, precision, scale, currency: "unit" })
    assert.deepEqual(change.before, { precision: 18, scale: 2 })
    assert.deepEqual(change.after, { precision, scale })
    assert.equal(proposal.kind, tightened ? "constraintTightened" : "constraintRelaxed")
    assert.equal(proposal.encodingChanged, encodingChanged)
    assert.equal(proposal.requiresRule, tightened)
    assert.equal(result.migration.blockers.includes("manualResolutionRequired"), tightened)
    assert.ok(result.migration.unsupported.includes("decimalDataPreflight"))
  }
})

test("小数声明的非法位数、币种和排序在编辑时指向原表达式", async () => {
  const project = join(sample, "apps/decimals")
  await using session = new Compiler({ tsconfig: join(project, "tsconfig.json"), entry: "src/main.ts" })
  const base = await session.analyze({ revision: "base" })
  assert.deepEqual(base.diagnostics, [])
  const path = name => base.facts.declarations.find(d => d.name === name).span.file
  const model = path("DecimalSample")
  const operation = path("decimalSampleWebList")
  for (const [file, original, replacement, fragment, reason] of [
    [model, "precision: 18", "precision: 1001", "1001", /precision/],
    [model, "scale: 2", "scale: 19", "19", /scale/],
    [model, "scale: 2", "scale: 2.0000000000000001", "2.0000000000000001", /scale/],
    [model, '"currencyCode"', '"fraction"', '"fraction"', /Field.currency/],
    [model, '"currencyCode"', '"missing"', '"missing"', /币种字段/],
    [operation, "row.sampleId", "row.amount", "row.amount", /排序/],
  ]) {
    const text = readFileSync(resolve(project, file), "utf8").replace(original, replacement)
    const edits = [{ file, text }]
    if (file === operation) edits.push({ file: model, text: readFileSync(resolve(project, model), "utf8") })
    const { diagnostics } = await session.analyze({ revision: replacement, edits })
    assert.equal(diagnostics.length, 1, replacement)
    const [error] = diagnostics
    assert.equal(error.span.file, file)
    assert.match(error.message, reason)
    assert.equal(text.slice(error.span.start, error.span.end), fragment, replacement)
  }
})
