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
  assert.ok(migration.unsupported.includes("decimalPrecision"))
})

test("账本与快照须分别匹配上版结构、目标库和已选范围", t => {
  const copy = copyProject(t)
  const baseline = plan(copy)
  const { previousStructureDigest } = compare(copy, baseline, baseline).migration
  // 仅验证输入合同的对照样本，不作为实际部署或存量核对记录。
  const targetDigest = "a".repeat(64)
  const evidence = {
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
  assert.equal(compare(copy, baseline, baseline, evidence).migration.status, "reviewRequired")
  evidence.ledger.structureDigest = "c".repeat(64)
  evidence.verification.targetDigest = "d".repeat(64)
  evidence.verification.models.pop()
  const { migration } = compare(copy, baseline, baseline, evidence)
  assert.equal(migration.status, "blocked")
  assert.deepEqual(migration.blockers, ["ledgerMismatch", "verificationMismatch", "protectionUnconfirmed"])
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
    ["per-row", "const total =", perRow + "\n      const total =", perRow],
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

test("独立写入入口按原项绑定父键、子项和可选列，删除同时核对键与版本", t => {
  const copy = copyProject(t, ["apps/writes"])
  const project = join(copy, "apps/writes")
  const baseline = plan(project)
  assert.deepEqual(baseline, plan(join(sample, "apps/writes")))
  assert.deepEqual(baseline.operations.map(op => op.action.kind), ["create", "delete"])
  const [create, deletion] = baseline.operations.map(op => op.action)
  assert.equal(create.parent.key, "groupId")
  assert.equal(create.foreignKey.field, "groupId")
  assert.equal(create.maxTotalItems, 100)
  assert.equal(create.child.minItems, 0)
  assert.deepEqual(create.child.values.map(v => [v.input, v.field, v.optional]), [
    ["name", "itemName", false], ["quantity", "quantity", false],
    ["enabled", "enabled", true], ["memo", "memo", true],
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
  const repeated = readFileSync(remove, "utf8").replace("row.version === item.version", "row.itemId === item.itemId")
  writeFileSync(remove, repeated)
  const [error] = failure(project, "source").diagnostics
  assert.equal(error.code, "NUI2001")
  assert.equal(resolve(project, error.span.file), remove)
  assert.equal(error.span.start, repeated.lastIndexOf("row.itemId"))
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
