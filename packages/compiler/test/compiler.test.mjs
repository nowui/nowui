import assert from "node:assert/strict"
import { channel } from "node:diagnostics_channel"
import { readFileSync } from "node:fs"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { Compiler } from "@nowui/compiler"
import { API } from "typescript/async"
import { createFileSystemLayer } from "typescript/fs"
import { location, paths } from "../dist/api/source.js"
import { componentSites } from "../dist/components.js"
import { checkEvaluation } from "../dist/evaluation.js"
import { checkForms } from "../dist/forms.js"
import { checkIndexLists } from "../dist/index-lists.js"
import { checkClientCalls } from "../dist/pages.js"
import { checkResources } from "../dist/resources.js"
import { checkEvents, checkStates } from "../dist/state.js"
import { checkLists } from "../dist/lists.js"
import { listUpdates } from "../dist/list-updates.js"
import { lowerChoice } from "../dist/lower-choice.js"
import { lowerIndexList } from "../dist/lower-index-list.js"
import { lowerTable } from "../dist/lower-table.js"
import { lowerReference } from "../dist/lower-navigation.js"
import { lowerFinish, lowerWait } from "../dist/lower-result.js"
import { lowerSwitch } from "../dist/lower-state.js"
import { lowerTree } from "../dist/lower-tree.js"
import { checkTables } from "../dist/tables.js"
import { checkTimeArguments } from "../dist/time.js"
import { checkTrees } from "../dist/trees.js"
import { updateInputs } from "../dist/update-inputs.js"
import { createProject, projectPaths } from "../dist/project.js"

const tsconfig = fileURLToPath(new URL("../fixtures/tsconfig.json", import.meta.url))
const main = readFileSync(new URL("../fixtures/main.ts", import.meta.url), "utf8")
const options = { tsconfig, entry: "main.ts" }

test("下一版未收到响应时子进程退出，分析失败且不能再使用旧快照", async t => {
  await using compiler = new Compiler(options)
  const starts = channel("tracing:child_process.spawn:end")
  let child
  const capture = event => {
    if (event.process.spawnargs[1] === "--api") child = event.process
  }
  starts.subscribe(capture)
  try {
    await compiler.analyze({ revision: "before" })
  } finally {
    starts.unsubscribe(capture)
  }
  // 在下一笔请求送达前结束本次进程的输入。即使进程正常退出，请求也没有应答。
  const pipe = child.stdin
  t.mock.method(pipe, "write", () => { pipe.end(); return true }, { times: 1 })
  await assert.rejects(compiler.analyze({ revision: "edit" }), /TypeScript 子进程已退出/)
  await assert.rejects(compiler.analyze({ revision: "next" }), /会话已关闭/)
})

test("从入口解析路径映射和重导出，按实际绑定区分同名参数与两处外层读取", async () => {
  await using compiler = new Compiler(options)
  const { facts, diagnostics } = await compiler.analyze({ revision: "first" })
  assert.deepEqual(diagnostics, [])
  assert.deepEqual(facts.declarations.map(item => item.name), ["echo", "read", "sum", "input"])
  const input = facts.declarations.find(item => item.name === "input")
  const parameter = facts.declarations.find(item => item.name === "read")
  const uses = facts.references.filter(ref => ref.span.file === "main.ts")
  assert.deepEqual(uses.map(ref => ref.target), [input.id, parameter.id, input.id, input.id])
  assert.deepEqual(uses.map(({ span }) => span.start), [
    main.indexOf("read"), main.indexOf("read\n"), main.indexOf("read +"), main.lastIndexOf("read"),
  ])
  assert.ok(uses.every(({ span }) => main.slice(span.start, span.end) === "read"))
  assert.deepEqual(facts.coverage.map(c => [c.file, c.status, c.referenceCount]), [
    ["barrel.ts", "checked", 1], ["main.ts", "checked", 4], ["source.ts", "checked", 0],
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(facts)), facts)
})

test("文件有未解析引用时保留已知绑定与覆盖修订，不能证明零引用", async () => {
  await using compiler = new Compiler(options)
  const text = "const known = 1\nconst result = known + missing"
  const file = "main.ts"
  const { facts, diagnostics } = await compiler.analyze({ revision: "draft", edits: [{ file, text }] })
  assert.deepEqual(diagnostics.map(error => error.code), ["TS2304"])
  assert.equal(facts.references[0].target, facts.declarations.find(item => item.name === "known").id)
  assert.deepEqual(facts.coverage, [{
    revision: "draft", producer: "@nowui/compiler", file, version: 1, status: "incomplete", referenceCount: 1,
  }])
  const suppressed = await compiler.analyze({
    revision: "suppressed", edits: [{ file, text: '// @ts-ignore\nimport "./missing.js"' }],
  })
  assert.deepEqual(suppressed.diagnostics, [])
  assert.equal(suppressed.facts.coverage[0].status, "incomplete")
  const empty = await compiler.analyze({ revision: "empty", edits: [{ file, text: "" }] })
  assert.deepEqual(empty.facts.coverage, [{
    revision: "empty", producer: "@nowui/compiler", file, version: 1, status: "checked", referenceCount: 0,
  }])
})

test("const 断言不缺引用，同名属性保留绑定，未知类型仍缺证", async () => {
  await using compiler = new Compiler(options)
  const analyze = (revision, text) => compiler.analyze({ revision, edits: [{ file: "main.ts", text }] })
  const text = "const row = { const: 1 } as const\nconst items = [row.const] as const satisfies readonly number[]"
  const { facts, diagnostics } = await analyze("first", text)
  assert.deepEqual(diagnostics, [])
  assert.equal(facts.coverage[0].status, "checked")
  const property = facts.declarations.find(d => d.name === "const")
  assert.equal(property.span.start, text.indexOf("const:"))
  assert.equal(facts.references.find(r => r.target === property.id).span.start, text.indexOf(".const") + 1)
  const invalid = await analyze("invalid", text.replace("as const", "as Missing"))
  assert.deepEqual(invalid.diagnostics.map(d => d.code), ["TS2304"])
  assert.equal(invalid.facts.coverage[0].status, "incomplete")
})

test("批量更新按原项定位生效赋值，未知覆盖与转义标识符不回退到早先的值", async () => {
  const source = String.raw`send(op, { rows: [
    { ...base, x: first }, { x: first, ...base }, { ...{ x: first }, x: second },
    { ...{ x: first }, \u0078: second, y }, { "x": first }
  ] })`
  const { root } = projectPaths(tsconfig, "main.ts")
  await using api = new API({ cwd: root, runExternalCode: false })
  await using parsed = await api.createSourceFile("main.ts", source)
  paths.set(parsed.sourceFile, "main.ts")
  const call = parsed.sourceFile.statements[0].expression
  const span = { file: "main.ts", start: call.getStart(), end: call.end }
  const names = ["id", "version", "x", "y"]
  const map = { operations: [{ operationId: "op", kind: "command", input: names.map(n => "rows." + n) }] }
  const assignments = maxItems => {
    const input = { kind: "batchUpdate", name: "rows", minItems: 1, maxItems, fields: names.map(name => ({ name })) }
    const inputs = updateInputs({ projection: { map, operations: [{ input }] }, requests: new Map([[call, span]]) })
    return inputs.attach({ calls: [{ operationId: "op", span }] }).calls[0].assignments
  }
  const text = s => source.slice(s.start, s.end)
  assert.deepEqual(assignments(5).map(a => [a.inputIndex, a.fieldPath, text(a.nameSpan), text(a.valueSpan)]), [
    [0, "rows.x", "x", "first"], [2, "rows.x", "x", "second"], [3, "rows.y", "y", "y"], [4, "rows.x", '"x"', "first"],
  ])
  assert.equal(assignments(4), undefined)
})

test("内建 undefined 不缺引用，局部同名仍指向参数，动态下标仍缺证", async () => {
  await using compiler = new Compiler(options)
  const analyze = (revision, text) => compiler.analyze({ revision, edits: [{ file: "main.ts", text }] })
  const original = "export function check(value?: string) { return value === undefined }"
  const first = await analyze("first", original)
  assert.deepEqual(first.diagnostics, [])
  assert.equal(first.facts.coverage[0].status, "checked")
  assert.deepEqual(first.facts.declarations.map(d => d.name), ["check", "value"])
  const local = await analyze("shadow", "export function check(undefined: string) { return undefined }")
  assert.deepEqual(local.diagnostics, [])
  assert.equal(local.facts.references[0].target, local.facts.declarations.find(d => d.name === "undefined").id)
  const gap = await analyze("gap", "const i = 0, a = [1], x = a[i] === undefined")
  assert.deepEqual(gap.diagnostics, [])
  assert.equal(gap.facts.coverage[0].status, "incomplete")
  const restored = await analyze("restored", original)
  assert.equal(restored.facts.coverage[0].status, "checked")
  assert.deepEqual(restored.facts.references, first.facts.references)
})

test("同版编辑被拒绝且不污染基线，包括已经被替换的旧版本", async () => {
  await using compiler = new Compiler(options)
  const initial = await compiler.analyze({ revision: "first" })
  const edits = [{ file: "source.ts", text: null }]
  await assert.rejects(compiler.analyze({ revision: "first", edits }), /已发布/)
  const unchanged = await compiler.analyze({ revision: "next" })
  assert.deepEqual(unchanged.facts.references, initial.facts.references)
  await assert.rejects(compiler.analyze({ revision: "first", edits }), /已发布/)
})

test("项目不能通过 strict 子选项放宽参数、空值、可选属性和数组下标检查", async () => {
  await using compiler = new Compiler(options)
  const text = [
    '/*🌈*/ function id(input) { return input }',
    'const name: string = null',
    'const data: { id?: number } = { id: undefined }',
    'const first: number = [1][0]',
  ].join("\n")
  const { diagnostics } = await compiler.analyze({ revision: "strict", edits: [{ file: "main.ts", text }] })
  assert.deepEqual(diagnostics.map(item => item.code), ["TS7006", "TS2322", "TS2375", "TS2322"])
  assert.deepEqual(diagnostics.map(({ span }) => text.slice(span.start, span.end)), ["input", "name", "data", "first"])
})

test("重导出改向、删除和恢复依赖后，未编辑的调用方与全量分析一致", async () => {
  await using compiler = new Compiler(options)
  const initial = await compiler.analyze({ revision: "initial" })
  const redirect = { file: "barrel.ts", text: 'export { input as value } from "./other.js"' }
  const checks = [
    { revision: "redirect", text: 'export const input = "abc"', errors: ["TS2322"] },
    { revision: "missing", text: null, errors: ["TS2307"] },
    { revision: "invalid", text: "export const input = ;", errors: ["TS1109"] },
    { revision: "repaired", text: "export const input = 1", errors: [] },
  ]
  for (const { revision, text, errors } of checks) {
    const change = { file: "other.ts", text }
    const edits = revision === "redirect" ? [redirect, change] : [change]
    const incremental = await compiler.analyze({ revision, edits })
    await using fresh = new Compiler(options)
    const full = await fresh.analyze({ revision, edits: [redirect, change] })
    assert.deepEqual(incremental, full)
    assert.deepEqual(incremental.diagnostics.map(d => d.code), errors)
    const { declarations, references } = incremental.facts
    const input = declarations.find(item => item.name === "input")
    if (text === null) {
      assert.equal(input, undefined)
      assert.equal(references.length, 1) // 只有同名形参的读取仍能解析。
    } else {
      assert.equal(input.span.file, "other.ts")
      assert.equal(references.filter(item => item.target === input.id).length, 4)
    }
  }
  assert.equal(initial.facts.declarations.find(item => item.name === "input").span.file, "source.ts")
})

test("同一类的两处导入互换别名，字段跟随本次接收者，删去中间文件仍保留直引", async () => {
  await using compiler = new Compiler(options)
  const source = [
    "const other = { shared: 0 }",
    "function shape<T>(props: T) { return class { static fields = { ...props, ...other } } }",
    "export class Row extends shape({ part: 1 }) {}",
  ].join("\n")
  const via = 'export { Row } from "./source.js"'
  const text = (a, b) => [
    `import { Row as ${a} } from "./barrel.js"`,
    `import { Row as ${b} } from "./source.js"`,
    "const list = [East.fields.part, West.fields.part, East.fields.shared]",
  ].join("\n")
  const left = text("East", "West"), right = text("West", "East")
  const first = await compiler.analyze({ revision: "left", edits: [
    { file: "source.ts", text: source }, { file: "barrel.ts", text: via }, { file: "main.ts", text: left },
  ] })
  const second = await compiler.analyze({ revision: "right", edits: [{ file: "main.ts", text: right }] })
  assert.deepEqual(first.facts.references, second.facts.references)
  for (const [{ facts, diagnostics }, name] of [[first, "East"], [second, "West"]]) {
    assert.deepEqual(diagnostics, [])
    const [relay, indirect, direct] = facts.importBindings
    assert.equal(relay.reexport, true)
    assert.deepEqual(indirect.viaSpan, relay.span)
    assert.equal(direct.viaSpan, undefined)
    assert.equal(left.slice(indirect.moduleSpan.start, indirect.moduleSpan.end), '"./barrel.js"')
    assert.equal(left.slice(indirect.originalSpan.start, indirect.originalSpan.end), "Row")
    const use = indirect.uses[0]
    assert.equal(use.span.start, left.indexOf(name + ".fields"))
    assert.equal(use.fieldSpan.start, use.span.start + name.length + ".fields.".length)
    const east = name === "East" ? indirect : direct
    assert.equal(east.uses[1].fieldSpan, undefined)
  }
  const missing = await compiler.analyze({ revision: "missing", edits: [{ file: "barrel.ts", text: null }] })
  assert.deepEqual(missing.diagnostics.map(d => d.code), ["TS2307"])
  assert.deepEqual(missing.facts.importBindings, [second.facts.importBindings[2]])
})

test("具名转出可以经过本地导入，星号和命名空间不能补作具名路径", async () => {
  await using compiler = new Compiler(options)
  const barrel = 'import { Entry as E } from "./source.js"\nexport { E as Entry }'
  const { facts, diagnostics } = await compiler.analyze({ revision: "named", edits: [
    { file: "source.ts", text: "export class Entry {}" },
    { file: "barrel.ts", text: barrel },
    { file: "main.ts", text: 'import { Entry } from "./barrel.js"\nimport * as ns from "./barrel.js"\nvoid [Entry, ns.Entry]' },
  ] })
  assert.deepEqual(diagnostics, [])
  const [local, relay, use] = facts.importBindings
  assert.equal(relay.moduleSpan, undefined)
  assert.deepEqual(relay.viaSpan, local.span)
  assert.deepEqual(relay.uses, [])
  assert.deepEqual(use.viaSpan, relay.span)
  assert.equal(use.uses.length, 1)
  const star = await compiler.analyze({ revision: "star", edits: [
    { file: "barrel.ts", text: 'export { Entry } from "./via.js"' },
    { file: "via.ts", text: 'export * from "./source.js"' },
  ] })
  assert.deepEqual(star.diagnostics, [])
  assert.equal(star.facts.importBindings, undefined)
  assert.ok(star.facts.references.some(r => r.span.start === use.uses[0].span.start && r.span.file === "main.ts"))
})

test("TSX 同一绑定跨批次读取，保留每处源码位置", async () => {
  await using compiler = new Compiler({ tsconfig, entry: "view.tsx" })
  const reads = Array.from({ length: 150 }, () => "<View value={value} />").join(",\n")
  const text = `declare function View(props: {value:number}): any
const value = 1
const views = [${reads}]`
  const edits = [{ file: "view.tsx", text }]
  await assert.rejects(compiler.analyze({ revision: "x".repeat(257), edits }), /256/)
  const { facts, diagnostics } = await compiler.analyze({ revision: "tsx", edits })
  assert.deepEqual(diagnostics, [])
  const target = facts.declarations.find(item => item.name === "View")
  const uses = facts.references.filter(ref => ref.target === target.id)
  assert.equal(new Set(uses.map(ref => ref.span.start)).size, 150)
  assert.ok(uses.every(({ span }) => text.slice(span.start, span.end) === "View"))
})

test("无法核实 SDK 绑定时不回显类型字面量，移除导入后恢复普通诊断", async () => {
  await using compiler = new Compiler(options)
  const marker = "SYNTHETIC_LITERAL"
  const body = `function accept(x: { field: "${marker}" }) {}\naccept({ field: "other" })`
  const unresolved = 'import { Field } from "@nowui/api"\n' + body
  for (const [revision, text] of [["missing", unresolved], ["ordinary", body], ["restored", unresolved]]) {
    const { diagnostics } = await compiler.analyze({ revision, edits: [{ file: "main.ts", text }] })
    const type = diagnostics.find(item => item.code === "TS2322")
    assert.ok(type?.related?.length)
    assert.equal(type.span.file, "main.ts")
    assert.equal(type.span.start, text.lastIndexOf("field"))
    assert.equal(type.related[0].span.start, text.indexOf("field"))
    assert.equal(JSON.stringify(diagnostics).includes(marker), revision === "ordinary")
  }
})

test("表格同标题按行字段定位，重复列回指初次选用", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "table.tsx")
  const source = `
    const rows = [{ k: "1", a: "", b: "" }, { b: "", k: "2", a: "" }]
    const table = <Page><Table items={rows} rowKey="k" columns={[
      { colKey: "b", title: "X" }, { colKey: "a", title: "X" }, { colKey: "k", title: "K" }
    ]} /></Page>
    const other = <Table items={rows} rowKey="k" columns={[
      { colKey: "a", title: "X" }, { colKey: "a", title: "Y" }
    ]} />
    const duplicate = <Table items={[{ k: "A", x: "" }, { k: "\\u0041", x: "" }]}
      rowKey="k" columns={[{ colKey: "x", title: "X" }]} />
    const empty = <List items={[{ k: "" }]} rowKey="k">{row => null}</List>
    const one = rows, visible = one
    const alias = <Table items={visible} rowKey="k" columns={[{ colKey: "b", title: "X" }]} />
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const { snapshot, id } = await createProject(api, config, entry, createFileSystemLayer([[entry, source]]))
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "table.tsx")
  const [page, second, duplicate, empty] = file.statements.slice(1).map(s => s.declarationList.declarations[0].initializer)
  const [table] = await checkTables(project, "web", [page.children[0]], new Set())
  const offsets = key => [...source.slice(0, source.indexOf("const table")).matchAll(new RegExp(key + ":", "g"))].map(m => m.index)
  assert.deepEqual(table.declarations.map(s => s.start), offsets("k"))
  assert.deepEqual(table.columns.map(c => [c.colKey, c.declarations.map(s => s.start)]),
    [["b", offsets("b")], ["a", offsets("a")], ["k", offsets("k")]])
  const { rows } = await lowerTable(project, page, [file.statements[0]], table)
  for (const [index, row] of rows.entries()) {
    assert.deepEqual(row.cells.map(cell => cell.fieldSpan.start), ["b", "a", "k"].map(k => offsets(k)[index]))
    assert.deepEqual(row.cells[2].textSpan, row.keySpan)
    assert.equal(row.cells[2].text, row.key)
  }
  await assert.rejects(checkTables(project, "web", [second], new Set()), ({ diagnostic }) => {
    assert.equal(diagnostic.span.start, source.lastIndexOf('"a"'))
    assert.equal(diagnostic.related[0].span.start, source.indexOf('"a"', source.indexOf("const other")))
    return true
  })
  await assert.rejects(checkTables(project, "web", [duplicate], new Set()), ({ diagnostic }) => {
    assert.equal(diagnostic.span.start, source.indexOf('"\\u0041"'))
    assert.equal(diagnostic.related[0].span.start, source.indexOf('"A"'))
    return true
  })
  await assert.rejects(checkLists(project, [empty], new Set()),
    ({ diagnostic }) => diagnostic.span.start === source.lastIndexOf('""'))
  const alias = file.statements.at(-1).declarationList.declarations[0].initializer
  const [indirect] = await checkTables(project, "web", [alias], new Set())
  const original = span => source.slice(span.start, span.end)
  assert.deepEqual(indirect.sourceSpan, table.sourceSpan)
  assert.deepEqual(indirect.aliases.map(a => [original(a.declaration), original(a.initializer)]),
    [["visible", "one"], ["one", "rows"]])
})

test("App 索引段按原绑定引用直属列表，行键可跨段复用，段值在同一索引内判重", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "index.tsx")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const types = `
    declare global { namespace JSX { interface ElementChildrenAttribute { children: unknown } } }
    export declare function IndexList(p: { children: unknown }): unknown
    export declare function IndexSection(p: { value: string, label: string, children: unknown }): unknown
    export declare function Page(p: { children: unknown }): unknown
    export declare function Text(p: { children: string }): unknown
    export declare function List<T>(p: { items: readonly T[], rowKey: string, children: (r: T) => unknown }): unknown
  `
  const source = `
    import { IndexList, IndexSection as Part, List, Page, Text } from "./source.js"
    const rows = [{ k: "1", v: "T" }]
    const view = <Page><IndexList>
      <Part value="A" label="X"><List items={rows} rowKey="k">{r => <Text>{r.v}</Text>}</List></Part>
      <Part value="B" label="X"><List items={rows} rowKey="k">{r => <Text>{r.v}</Text>}</List></Part>
    </IndexList></Page>
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text) {
    const layer = createFileSystemLayer([[entry, text], [sdk, types]])
    const current = await createProject(api, config, entry, layer)
    await using snapshot = current.snapshot
    const project = snapshot.getProject(current.id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "index.tsx")
    const { indexes, lists, components } = await componentSites(project, sdk, [file], new Set())
    const checked = await checkLists(project, lists, new Set())
    const [index] = checkIndexLists("app", indexes, lists)
    assert.deepEqual(index.sections.map(s => s.listSpan), checked.lists.map(l => l.span))
    assert.deepEqual(index.sections.map(s => text.slice(s.valueSpan.start, s.valueSpan.end)), ['"A"', '"B"'])
    const page = file.statements.at(-1).declarationList.declarations[0].initializer
    const tag = (node, name) => components.find(c => c.name === name && c.span.start === node.getStart())
    return await lowerIndexList(project, page, file.statements.slice(1, -1), index, checked.lists, tag)
  }
  const full = await inspect(source)
  assert.deepEqual(full.sections.map(s => s.list.rows[0].key), ["1", "1"])
  const empty = source.replace("const rows", "const first: readonly { k: string, v: string }[] = []; const rows")
    .replace("items={rows}", "items={first}")
  const { sections: [first, second] } = await inspect(empty)
  assert.equal(first.emptyTypeSpan.start, empty.indexOf("readonly"))
  assert.equal(first.list.rows, undefined)
  assert.equal(second.list.rows[0].key, "1")
  assert.notEqual(first.labelSpan.start, second.labelSpan.start)
  const duplicate = source.replace('"B"', '{"\\u0041"}')
  await assert.rejects(inspect(duplicate), ({ diagnostic }) =>
    diagnostic.span.start === duplicate.indexOf('"\\u0041"') &&
    diagnostic.related[0].span.start === duplicate.indexOf('"A"'))
  for (const label of ['" "', '{" " as const}', '{"\\ud800"}']) {
    const invalid = source.replace('"X"', label)
    await assert.rejects(inspect(invalid), ({ diagnostic }) =>
      diagnostic.span.start === invalid.indexOf('"', source.indexOf('"X"')))
  }
})

test("固定树按所选数组定位直接父项，跨层判重并拒绝改写原分支", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "tree.tsx")
  const source = `
    declare global { namespace JSX { interface ElementChildrenAttribute { children: unknown } } }
    type R = { k: string, a: R[], b: R[] }
    declare function Tree<T>(p: {items: T[], rowKey: string, childrenKey: string, accessibilityLabel: string, children: (r: T) => unknown}): unknown
    const rows: R[] = [{ k: "X", a: [{ k: "Y", a: [], b: [] }], b: [{ k: "\\u0058", a: [], b: [] }] }]
    const visible = rows
    for (const row of visible) row.b.reverse()
    visible.forEach(row => row.a.length)
    ;(visible.slice)().pop()
    let copy = visible
    copy = []
    copy.reverse()
    const tree = <Tree items={visible} rowKey="k" childrenKey="a" accessibilityLabel="A">{r => r.k}</Tree>
    const duplicate = <Tree items={rows} rowKey="k" childrenKey="b" accessibilityLabel="B">{r => r.k}</Tree>
    const mutable: R[] = [{ k: "Z", a: [], b: [] }]
    const branch = mutable[0]!.a
    branch.push(mutable[0]!)
    const changed = <Tree items={mutable} rowKey="k" childrenKey="a" accessibilityLabel="C">{r => r.k}</Tree>
    const first: R[] = [{ k: "1", a: [], b: [] }]
    const second: R[] = [{ k: "2", a: [], b: [] }]
    const third: R[] = [{ k: "3", a: [], b: [] }]
    for (const item of first) item.k = "0"
    ;(second.forEach)(r => (r.a.pop)())
    let same = third
    same[0]!.k = "0"
    const loop = <Tree items={first} rowKey="k" childrenKey="a" accessibilityLabel="D">{r => r.k}</Tree>
    const callback = <Tree items={second} rowKey="k" childrenKey="a" accessibilityLabel="E">{r => r.k}</Tree>
    const alias = <Tree items={third} rowKey="k" childrenKey="a" accessibilityLabel="F">{r => r.k}</Tree>
    const page = <Page><Tree accessibilityLabel="G" rowKey="k" childrenKey="a" items={[
      { k: "P", extra: "hidden", name: "N", a: [{ a: [], name: "N", extra: "hidden", k: "Q" }] }
    ]}>{r => <Text>{r.name}</Text>}</Tree></Page>
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const { snapshot, id } = await createProject(api, config, entry, createFileSystemLayer([[entry, source]]))
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "tree.tsx")
  const uses = await checkClientCalls(project, "", [file])
  const check = name => {
    const variable = file.statements.find(s => s.declarationList?.declarations[0].name.text === name)
    return checkTrees(project, "web", [variable.declarationList.declarations[0].initializer], uses)
  }
  const [tree] = await check("tree")
  assert.deepEqual(tree.nodes.map(n => n.keySpan.start), [source.indexOf('"X"'), source.indexOf('"Y"')])
  assert.equal(tree.nodes[0].parentKeySpan, undefined)
  assert.deepEqual(tree.nodes[1].parentKeySpan, tree.nodes[0].keySpan)
  assert.equal(tree.nodes[1].childrenSpan.start, source.indexOf("[]", source.indexOf('"Y"')))
  assert.equal(tree.aliases[0].declaration.start, source.indexOf("visible"))
  await assert.rejects(check("duplicate"), ({ diagnostic }) =>
    diagnostic.span.start === source.indexOf('"\\u0058"') && diagnostic.related[0].span.start === source.indexOf('"X"'))
  for (const [name, write] of [["changed", "branch.push"], ["loop", "item.k ="], ["callback", "(r.a.pop)()"], ["alias", "same[0]"]])
    await assert.rejects(check(name), ({ diagnostic }) => diagnostic.span.start === source.indexOf(write))
  const page = file.statements.at(-1).declarationList.declarations[0].initializer
  const [site] = await checkTrees(project, "web", [page.children[0]], uses)
  const { nodes, label, access } = await lowerTree(project, page, [], site)
  assert.equal(label, "G")
  assert.deepEqual(nodes.map(n => [n.key, n.text]), [["P", "N"], ["Q", "N"]])
  assert.deepEqual(nodes[1].parentKeySpan, nodes[0].keySpan)
  assert.notDeepEqual(nodes[0].textSpan, nodes[1].textSpan)
  assert.equal(source.slice(access.expressionSpan.start, access.expressionSpan.end), "r.name")
  assert.ok(!JSON.stringify(nodes).includes("hidden"))
})

test("时间比较核两侧原值，保留同域收窄并排除同名本地方法", async t => {
  const { config, root, entry } = projectPaths(tsconfig, "main.ts")
  const core = root + "/node_modules/@nowui/core"
  const source = `
    import type { Instant as Stamp, DateOnly } from "@nowui/core"
    function compare<T extends Stamp>(m: Stamp, typed: T, other: DateOnly, maybe: Stamp | null) {
      const x = maybe as Stamp | null
      if (x) x.compare(x as Stamp)
      x?.compare(m)
      if (maybe) maybe!.compare(maybe!)
      maybe?.compare(m)
      maybe!?.compare(m)
      if (maybe) m.compare(maybe as Stamp)
      m.compare(typed as Stamp)
      m.compare(typed as Stamp)
      const local = { compare(value: Stamp) { return value } }
      local.compare("local" as unknown as Stamp)
      const bad = other as unknown as Stamp
      m.compare(bad as Stamp)
      ;(m.toString() as unknown as Stamp).compare(m)
      m["compare"]("text" as unknown as Stamp)
      const forced = "other" as unknown as Stamp | null
      if (forced) m.compare(forced)
      m?.compare(maybe!)
      maybe!.compare(m)
    }
  `
  const layer = createFileSystemLayer([[entry, source],
    [core + "/package.json", JSON.stringify({ name: "@nowui/core", version: "0.0.1", types: "./dist/index.d.ts" })],
    [core + "/dist/index.d.ts", 'export { Instant, DateOnly } from "./time.js"'],
    [core + "/dist/time.d.ts", `
      export declare class Instant { #v; compare(x: Instant): number }
      export declare class DateOnly { #v; compare(x: DateOnly): number }
    `]])
  await using api = new API({ cwd: root, runExternalCode: false })
  const { snapshot, id } = await createProject(api, config, entry, layer)
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "main.ts")
  const { timeArguments } = await checkClientCalls(project, "", [file])
  const calls = t.mock.method(project.checker, "isTypeAssignableTo")
  const start = source.indexOf("const bad")
  await checkTimeArguments(project, file, timeArguments.filter(arg => arg.assertion.getStart() < start))
  assert.equal(calls.mock.callCount(), 1)
  const invalid = timeArguments.filter(arg => arg.assertion.getStart() >= start)
  assert.deepEqual(invalid.map(arg => arg.source.getText()), ["other", "m.toString()", '"text"', '"other"', "maybe", "maybe"])
  for (const arg of invalid) {
    await assert.rejects(checkTimeArguments(project, file, [arg]), error => {
      const { code, span, related } = error.diagnostic
      assert.equal(code, "NUI1001")
      assert.equal(source.slice(span.start, span.end), arg.assertion.getText())
      assert.equal(related[0].span.end, span.start + arg.source.getText().length)
      return true
    })
  }
})

test("计数步进和数组长度按实际绑定判定，括号不改变遍历来源", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "main.ts")
  const source = `
    const values: readonly number[] = []
    const limit = { length: 2, map(f: () => void) { f() } }
    const end = values["length"]
    const one = 1, first = 0, last = end - 1, two = 2
    for (let i = 0; i < end && i < one; i++) {}
    for (let i = 0; i < end && first === i; ++i) {}
    for (let i = last; i >= 0 && i === last; --i) {}
    for (let i = 0; i < end && i < two; i++) {}
    let stop = 1
    for (let i = 0; i < end && i < stop; i++) { stop++ }
    for (let i = 0; i < end && i < one; i++) { i = -1 }
    values["map"](() => 1)
    limit["map"](() => {})
    for (let i = 0; i < end; ++i) {}
    for (let i = 0; i <= values.length - 1; i++) {}
    for (let i = end - 1; i >= 0; i--) {}
    for (let i = 0; i < values["length"] && values.at(i); ++i) {}
    for (let i = 0; (i < (values.length)); i = (i + 1)) {}
    for (let i = 0; i < limit.length; ++i) {}
    for (let i = 0; i < values.length && i < 1; ++i) {}
    for (let i = 0; i === 0 && i < end; ++i) {}
    for (let i = 0; i < values.length || i < 2; ++i) {}
    let size = values.length
    size = 1
    for (let i = 0; i < size; ++i) {}
    for (let i = 0, j = 2; i < values.length; i = j + 1) {}
    let i = 0
    while (i < values.length) { let i = 0; i++; break }
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const { snapshot, id } = await createProject(api, config, entry, createFileSystemLayer([[entry, source]]))
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  const { iterations } = await checkClientCalls(project, "", [file])
  assert.deepEqual([...iterations].map(loop => loop.getText()), [
    'values["map"]',
    "for (let i = 0; i < end && i < two; i++) {}",
    "for (let i = 0; i < end && i < stop; i++) { stop++ }",
    "for (let i = 0; i < end && i < one; i++) { i = -1 }",
    "for (let i = 0; i < end; ++i) {}",
    "for (let i = 0; i <= values.length - 1; i++) {}",
    "for (let i = end - 1; i >= 0; i--) {}",
    'for (let i = 0; i < values["length"] && values.at(i); ++i) {}',
    "for (let i = 0; (i < (values.length)); i = (i + 1)) {}",
  ])
})

test("仅同步求值到本端状态更新时报告原调用，事件注册、只读和同名局部函数不触发", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "main.ts")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const source = `
    import { useState as state } from "./source.js"
    function Screen() {
      const [, set] = state(false)
      const update = (set)
      function act() { (update)(true) }
      function setup() { act() }
      function render() { set(false) }
      function register() { const set = () => 0; set(); return { onClick: act } }
      function wrapped() { (set as typeof set)(true) }
      function alias() { const change = (set satisfies typeof set); change!(true) }
      function tuple() { const pair = state(false); pair[1](true) }
      function mutable() { let [, change] = state(false); change(true) }
      function direct() { const slot = { change: set }; slot.change(true) }
      function replaced() {
        let [, change] = state(false)
        change = () => {}; change(true)
        const slot = { change: set }; slot.change = () => {}; slot.change(false)
      }
      function invoke(commit: typeof set) { commit(true) }
      function pass() { invoke((set)) }
      function each() { [false].forEach(set) }
      function deferred() {
        function store(f: typeof set) { return f }
        invoke(() => {})
        store(set)
        return { onClick: pass }
      }
    }
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const layer = createFileSystemLayer([[entry, source],
    [sdk, "export declare function useState(v:boolean): readonly [boolean, (next:boolean)=>void]"]])
  const { snapshot, id } = await createProject(api, config, entry, layer)
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "main.ts")
  const { iterations, callbacks, setters } = await checkClientCalls(project, sdk, [file])
  const [, , act, setup, render, register, wrapped, alias, tuple, mutable, direct, replaced, , pass, each, deferred] =
    file.statements[1].body.statements
  const inspect = roots => checkEvaluation(project, new Set(), iterations, callbacks, new Map(),
    { setup: [], row: [], render: [], event: [act], lifecycle: [act], ...roots }, setters)
  const cut = span => source.slice(span.start, span.end)
  await assert.rejects(inspect({ setup: [setup] }), ({ diagnostic }) =>
    cut(diagnostic.span) === "(update)(true)" && cut(diagnostic.related[0].span) === "act()")
  await assert.rejects(inspect({ render: [render] }), ({ diagnostic }) => cut(diagnostic.span) === "set(false)")
  for (const [fn, call] of [[wrapped, "(set as typeof set)(true)"], [alias, "change!(true)"],
    [tuple, "pair[1](true)"], [mutable, "change(true)"], [direct, "slot.change(true)"]]) {
    await assert.rejects(inspect({ setup: [fn] }), ({ diagnostic }) => cut(diagnostic.span) === call)
  }
  await assert.rejects(inspect({ render: [deferred, pass] }), ({ diagnostic }) =>
    cut(diagnostic.span) === "commit(true)" && cut(diagnostic.related[0].span) === "invoke((set))")
  await assert.rejects(inspect({ setup: [each] }), ({ diagnostic }) => cut(diagnostic.span) === "[false].forEach(set)")
  assert.deepEqual((await inspect({ render: [register, replaced, deferred], event: [pass, each] })).requests, [])
})

test("Wrap 只拒绝本端直接放入的 Expanded，别名和同名组件按实际绑定区分", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const types = `
    export declare function Wrap(props: any): any
    export declare function Expanded(props: any): any
    export declare function Row(props: any): any
  `
  const source = `
    import { Wrap as Flow, Expanded as Flex, Row } from "./source.js"
    function Wrap() {}
    function Expanded() {}
    const local = <Wrap><Flex /></Wrap>
    const child = <Flow><Expanded /></Flow>
    const nested = <Flow><Row><Flex /></Row></Flow>
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text) {
    const layer = createFileSystemLayer([[entry, text], [sdk, types]])
    const current = await createProject(api, config, entry, layer)
    await using snapshot = current.snapshot
    const project = snapshot.getProject(current.id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "view.tsx")
    await componentSites(project, sdk, [file], new Set())
  }
  await inspect(source)
  const invalid = source + "const bad = <Flow><Flex /></Flow>"
  await assert.rejects(inspect(invalid), ({ diagnostic }) =>
    diagnostic.span.start === invalid.lastIndexOf("Flex") && diagnostic.message.includes("Expanded"))
})

test("提交按钮只绑定当前草稿，普通按钮与旧声明中的多余展开属性不能充当提交入口", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const types = `
    export declare function Form(p: any): any
    export declare function FormItem(p: any): any
    export declare function Input(p: any): any
    export declare function Column(p: any): any
    export declare function Button(p: { disabled?: boolean, type?: "submit" }): any
  `
  const button = '<Action {...{ type: "submit" as const, disabled: false }}>{title}</Action>'
  const source = `
    import { Form, FormItem, Input, Column, Button as Action } from "./source.js"
    const title = "OK"
    const first = <Form initialValues={{ x: "" }} onSubmit={() => {}}>
      {d => <Column><FormItem field={d.fields.x}><Input /></FormItem><Action>{title}</Action></Column>}
    </Form>
    const second = <Form initialValues={{ x: "" }} onSubmit={() => {}}>
      {d => <Column><FormItem field={d.fields.x}><Input /></FormItem>${button}</Column>}
    </Form>`
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text, declaration = types) {
    const layer = createFileSystemLayer([[entry, text], [sdk, declaration]])
    const { snapshot, id } = await createProject(api, config, entry, layer)
    await using current = snapshot
    const project = snapshot.getProject(id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "view.tsx")
    const { controls, values } = await componentSites(project, sdk, [file], new Set())
    return await checkForms(project, controls, new Map(), values)
  }
  const [first, second] = await inspect(source)
  assert.equal(first.submitter, undefined)
  assert.equal(second.submitter.typeSpan.start, source.indexOf('"submit"'))
  assert.equal(second.submitter.buttonSpan.start, source.indexOf(button))
  assert.equal(second.submitter.columnSpan.start, source.lastIndexOf("<Column>"))
  await inspect(source.replace(button, button.replace("{title}", "　 OK")))
  for (const blank of ["　 ", "\ufeff"]) {
    const text = source.replace(button, button.replace("{title}", blank))
    await assert.rejects(inspect(text), ({ diagnostic: { span } }) =>
      span.start === text.indexOf(blank) && span.end === span.start + blank.length)
  }
  await assert.rejects(inspect(source, types.replace(', type?: "submit"', "")), /本端按钮声明/)
  await assert.rejects(inspect(source + "\nconst orphan = " + button), /当前表单草稿/)
  await assert.rejects(inspect(source.replace(button, button + button)), ({ diagnostic }) =>
    diagnostic.span.start === second.submitter.typeSpan.start + button.length &&
    diagnostic.related[0].span.start === second.submitter.typeSpan.start)
})

test("开关分别核对 checked 右值与本次 setter，禁用简写和省略保留区别", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const types = `
    export declare function useState(v: boolean): readonly [boolean, (v: boolean) => void]
    export declare function Page(p: unknown): unknown
    export declare function Switch(p: unknown): unknown
  `
  const source = `
    import { Page, Switch, useState as state } from "./source.js"
    function Screen(other: boolean, send: (v: boolean) => void) {
      const [checked, set] = state(false)
      return <Page><Switch onChange={set} checked={checked} accessibilityLabel="X" disabled /></Page>
    }`
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text) {
    const layer = createFileSystemLayer([[entry, text], [sdk, types]])
    const { snapshot, id } = await createProject(api, config, entry, layer)
    await using current = snapshot
    const project = current.getProject(id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "view.tsx")
    const fn = file.statements[1]
    const [init, view] = fn.body.statements
    const [state] = checkStates([init.declarationList.declarations[0].initializer], new Map(), new Map([[fn, location(fn.name)]]))
    return await lowerSwitch(project, view.expression, [init], state, "./source.js")
  }
  const { init, fields } = await inspect(source)
  assert.equal(init.initial, false)
  assert.equal(fields.readSpan.start, source.indexOf("{checked}") + 1)
  assert.equal(fields.disabled.value, true)
  assert.deepEqual(fields.disabled.valueSpan, fields.disabled.span)
  assert.equal((await inspect(source.replace(" disabled", ""))).fields.disabled, undefined)
  assert.equal((await inspect(source.replace("disabled", "disabled={false}"))).fields.disabled.value, false)
  await assert.rejects(inspect(source.replace("{checked}", "{other}")), /输入值未绑定/)
  await assert.rejects(inspect(source.replace("{set}", "{send}")), /更新函数未绑定/)
})

test("选择组分别保留候选和初值的原序，按键核实每一项", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const types = "export declare function useState<T>(v: T): readonly [T, (v: T) => void]"
  const source = `
    import { useState } from "./source.js"
    function Screen() {
      const items = [{key:"a", label:"X"}, {label:"X", key:"b"}] as const
      const [value, set] = useState(["b","a"])
      return <Page><CheckboxGroup options={items} value={value} onChange={set} accessibilityLabel="Y" /></Page>
    }`
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text) {
    const layer = createFileSystemLayer([[entry, text], [sdk, types]])
    const { snapshot, id } = await createProject(api, config, entry, layer)
    await using current = snapshot
    const project = current.getProject(id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "view.tsx")
    const fn = file.statements[1]
    const [options, init, view] = fn.body.statements
    const [state] = checkStates([init.declarationList.declarations[0].initializer], new Map(), new Map([[fn, location(fn.name)]]))
    return await lowerChoice(project, view.expression, [options, init], state, "./source.js", "CheckboxGroup")
  }
  const { init, fields } = await inspect(source)
  assert.deepEqual(init.initial.map(i => i.key), ["b", "a"])
  assert.deepEqual(fields.options.map(i => i.key), ["a", "b"])
  assert.equal(fields.options[1].labelSpan.start, source.lastIndexOf('"X"'))
  assert.equal(fields.optionsBindingSpan.start, source.indexOf("items"))
  assert.equal(fields.optionsSpan.start, source.lastIndexOf("items"))
  const empty = source.replace('["b","a"]', "[]").replace(/= \[\{key:.* as const/, "= [] as const")
  assert.deepEqual((await inspect(empty)).init.initial, [])
  await assert.rejects(inspect(empty.replace("useState([])", 'useState(["a"])')), /本组选项/)
  const duplicate = source.replace('["b","a"]', '["a","\\u0061"]')
  await assert.rejects(inspect(duplicate), ({ diagnostic }) =>
    diagnostic.span.start === duplicate.indexOf('"\\u0061"') &&
    diagnostic.related[0].span.start === duplicate.lastIndexOf('"a"'))
})

test("选择组按生效选项核名称和键，同文异键可共用，重复键回指两处原值", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const types = `
    export declare function RadioGroup(p: unknown): unknown
    export declare function CheckboxGroup(p: unknown): unknown
    export declare function Page(p: unknown): unknown
    export declare function page(p: unknown): unknown
    export declare function useState<T>(v: T): readonly [T, (v: T) => void]
  `
  const source = `
    import { RadioGroup as Pick } from "./source.js"
    declare const flag: boolean, other: {accessibilityLabel?: string}
    const options = [{key:"a", label:"X"}, {...{key:"a", label:" "}, key:"b", label:"X"}]
    const first = <Pick options={options} accessibilityLabel="A" />
    const next = <Pick {...{options:[{key:"a",label:" "}]}} options={options} accessibilityLabel="B" />
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text) {
    const layer = createFileSystemLayer([[entry, text], [sdk, types]])
    const { snapshot, id } = await createProject(api, config, entry, layer)
    await using current = snapshot
    const project = current.getProject(id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "view.tsx")
    const { escaped, references, stateCalls, renders } = await checkClientCalls(project, sdk, [file])
    const { components, values, pageRoots } = await componentSites(project, sdk, [file], escaped)
    await checkResources(project, root, "web", components, values, references, undefined,
      { states: new Set(stateCalls), renders, pageRoots })
    return components
  }
  await inspect(source)
  const blank = source.replace('"X"', '"　" as const')
  await assert.rejects(inspect(blank), ({ diagnostic }) => diagnostic.span.start === blank.indexOf('"　"'))
  const emptyKey = source.replace('"b"', '""')
  await assert.rejects(inspect(emptyKey), ({ diagnostic }) => diagnostic.span.start === emptyKey.indexOf('""'))
  await inspect(source.replace('"b"', '" "'))
  const duplicate = source.replace('"b"', '"\\u0061"')
  await assert.rejects(inspect(duplicate), ({ diagnostic }) =>
    diagnostic.span.start === duplicate.indexOf('"\\u0061"') &&
    diagnostic.related[0].span.start === duplicate.indexOf('"a"'))
  await inspect(duplicate.replace("const first", 'options[1].key = "b"; const first'))
  const spread = source.replace('accessibilityLabel="A"',
    'key="x" accessibilityLabel="A" {...(flag ? {disabled:true} : {key:"y"})}')
  const [first] = await inspect(spread)
  assert.equal(first.key.uncertain, true)
  assert.equal(first.attributes.find(a => a.name === "accessibilityLabel").uncertain, undefined)
  const empty = spread.replace('"A"', '"　"')
  await assert.rejects(inspect(empty), ({ diagnostic }) => diagnostic.span.start === empty.indexOf('"　"'))
  await inspect(empty.replace("{disabled:true}", '{accessibilityLabel:"A"}'))
  await inspect(empty.replace("{...(flag", "{...other} {...(flag"))

  const page = `
    import { page, Page, CheckboxGroup as Pick, useState as state } from "./source.js"
    const Home = page({setup() {
      const [value, set] = state(["d"])
      const options = [{key:"a", label:"X"}]
      return {render: () => <Page>
        <Pick value={value} options={options} accessibilityLabel="A" onChange={set} />
      </Page>}
    }})
  `
  await assert.rejects(inspect(page), ({diagnostic}) => diagnostic.span.start === page.indexOf('"d"'))
  await inspect(page.replace('key:"a"', 'key:value[0]'))
  await inspect(page.replace("return {render", 'options[0].key="d"; return {render'))
  const repeated = page.replace('["d"]', '["a","a"]')
  await assert.rejects(inspect(repeated), /多选初始键重复/)
  await inspect(repeated.replace(/<Pick .*?\/>/, "{false && $&}"))
  await inspect(repeated.replace("return {render", 'const send=set; return {render'))
  const direct = page.replace("value={value}", 'value={["a","a"]}')
  await assert.rejects(inspect(direct), ({diagnostic}) =>
    diagnostic.span.start === direct.lastIndexOf('"a"') && diagnostic.related[0].span.start === direct.indexOf('["a"') + 1)
  await inspect(direct.replace('value={["a","a"]}', '{...{value:["a","a"]}} value={[]}'))
})

test("按钮直接转交组件形参时，只沿生效的显式实参、组件别名与后续展开追到请求", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const source = `
    import { Button } from "./source.js"
    function load() { return request() }
    declare function request(): Promise<void>
    async function idle() {}
    function Item({ act: run }: { act: typeof load, flag?: boolean }) {
      return <Button onClick={run}>查看</Button>
    }
    const Copy = Item
    const prior = { act: idle }
    const flags = { flag: true }
    const unknown = Boolean(1) ? { act: idle } : {}
    const first = <Copy {...prior} act={load} {...flags} />
    const other = <Item act={load} />
    const uncertain = <Item act={load} {...unknown} />
    const replaced = <Item {...{ act: load }} act={idle} />
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const layer = createFileSystemLayer([[entry, source], [sdk, "export declare function Button(p: any): any"]])
  const { snapshot, id } = await createProject(api, config, entry, layer)
  await using current = snapshot
  const project = current.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "view.tsx")
  const bindings = await checkClientCalls(project, sdk, [file])
  const sites = await componentSites(project, sdk, [file], bindings.escaped)
  const event = await checkEvents(project, sites, bindings, new Set())
  const call = file.statements[1].body.statements[0].expression
  const { requests } = await checkEvaluation(project, new Set(), bindings.iterations, bindings.callbacks,
    new Map([[call, location(call)]]), { setup: [], render: [], row: [], lifecycle: [], event })
  const at = text => source.indexOf(text)
  const [first, other] = sites.components.filter(c => c.name === "Item")
  assert.deepEqual(first.origin.references.map(s => s.start), [at("= Item") + 2])
  assert.equal(other.origin.references, undefined)
  assert.deepEqual(requests[0].origins.map(o => o.handlerReferences.map(s => s.start)), [
    [at("run}"), at("Copy {"), at("= Item") + 2, at("flags}"), at("load} {...flags")],
    [at("run}"), at("Item act"), at("load} />")],
  ])
})

test("弹窗按本端真实绑定分别保留确认和取消的事件来源，拦截同一决定的重复入口", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const types = `
    export declare function Dialog(props: any): any
    export declare function Button(props: any): any
    export declare function useState<T>(v: T): readonly [T, (next: T) => void]
  `
  const source = `
    import { Dialog as Prompt, Button, useState } from "./source.js"
    function Screen() {
      const [open, show] = useState(true)
      const [, update] = useState(0)
      function accept() { update(1); show(false) }
      function close() { show(false) }
      return <Prompt open={open} title="X" onCancel={close} onConfirm={accept}>
        <Button onClick={close}>X</Button>
      </Prompt>
    }
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text) {
    const current = await createProject(api, config, entry, createFileSystemLayer([[entry, text], [sdk, types]]))
    await using snapshot = current.snapshot
    const project = snapshot.getProject(current.id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "view.tsx")
    const bindings = await checkClientCalls(project, sdk, [file])
    const { iterations, callbacks, escaped, stateCalls } = bindings
    const sites = await componentSites(project, sdk, [file], escaped)
    const event = await checkEvents(project, sites, bindings, new Set(stateCalls))
    const [, , accept, close] = file.statements[1].body.statements
    const calls = new Map([accept, close].map(fn => {
      const call = fn.body.statements[0].expression
      return [call, { file: "view.tsx", start: call.getStart(), end: call.end }]
    }))
    const { requests: origins } = await checkEvaluation(project, new Set(), iterations, callbacks, calls,
      { setup: [], render: [], row: [], lifecycle: [], event })
    return origins.map(site => site.origins.map(o => [o.kind, o.span.start]))
  }
  assert.deepEqual(await inspect(source), [
    [["event", source.indexOf("accept}")]],
    [["event", source.indexOf("close}")], ["event", source.lastIndexOf("close}")]],
  ])
  await inspect(source.replace("onConfirm={accept}", "onConfirm={close}"))
  await inspect(source.replace("function accept()", "async function accept()").replace("update(1)", "await Promise.resolve()"))
  for (const [before, after] of [["onClick={close}", "onClick={()=>accept()}"], ["onCancel={close}", "onCancel={accept}"]]) {
    const text = source.replace(before, after)
    await assert.rejects(inspect(text), ({ diagnostic }) =>
      diagnostic.span.start === text.indexOf(after) + after.indexOf("{") + 1 &&
      diagnostic.related[0].span.start === text.indexOf("accept}", text.indexOf("onConfirm")) &&
      diagnostic.related[1].span.start === text.indexOf("update(1)"))
  }
  await assert.rejects(inspect(source.replace("open={open}", "open={true}")), /始终开启/)
  await assert.rejects(inspect(source.replace('title="X"', 'title="  "')), /非空白/)
  await assert.rejects(inspect(source.replace("onCancel={close} onConfirm={accept}", "onCancel={() => {}}")), /空动作/)
})

test("弹窗的每个决定都只交付一次，按同一展示状态的末次写入检查出口", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const types = `
    export declare function Dialog(p: any): any
    export declare function Button(p: any): any
    export declare function Text(p: any): any
    export declare function Page(p: any): any
    export declare function page(p: any): any
    export declare function useState<T>(v: T): readonly [T, (next: T) => void]
  `
  const source = `
    import { page, Page, Button, Text, Dialog as Prompt, useState } from "./source.js"
    export const Example = page({ setup() {
      const [visible, show] = useState(true)
      const [result, store] = useState("")
      function save() { store("ok"); show(false) }
      function leave() { show(false) }
      return { render: () => <Page>
        <Prompt title="确定" open={visible} onConfirm={save} onCancel={leave}><Text>{result}</Text></Prompt>
      </Page> }
    } })
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text) {
    const layer = createFileSystemLayer([[entry, text], [sdk, types]])
    const { snapshot, id } = await createProject(api, config, entry, layer)
    await using current = snapshot
    const project = current.getProject(id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "view.tsx")
    const bindings = await checkClientCalls(project, sdk, [file])
    const sites = await componentSites(project, sdk, [file], bindings.escaped)
    await checkEvents(project, sites, bindings, new Set(bindings.stateCalls))
  }
  await inspect(source)
  const stuck = source.replace('; show(false)', '')
  for (const [text, handler, write] of [
    [stuck.replace(" onCancel={leave}", ""), "save", 'store("ok")'],
    [source.replace("show(false)", "show(false); show(true)"), "save", "show(true)"],
    [source.replace("leave() { show(false)", "leave() { show(true)"), "leave", "show(true)"],
  ]) {
    await assert.rejects(inspect(text), ({ diagnostic: { span, related } }) =>
      span.start === text.indexOf(handler + "}") && related[0].span.start === text.indexOf("visible}") &&
      related[1].span.start === text.indexOf(write))
  }
  await inspect(source.replace("show(false)", "show(true); show(false)"))
  await inspect(stuck.replace("<Page>", "<Page key={result}>"))
  await inspect(stuck.replace("<Text>{result}</Text></Prompt>", "<Button onClick={leave}>X</Button></Prompt>"))
  await inspect(stuck.replace("function save()", "async function save()").replace('store("ok")', "await Promise.resolve(); leave()"))
})

test("时间选择器和独立数值输入按子路径的实际声明识别别名与事件，区分同名本地组件", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const time = projectPaths(tsconfig, "time.d.ts").entry
  const number = projectPaths(tsconfig, "number.d.ts").entry
  const types = `
    type Props = { value: number, onChange(value: number): void, accessibilityLabel: string }
    export declare function DatePicker(p: Props): unknown
    export declare function TimePicker(p: Props): unknown
  `
  const source = `
    import { DatePicker as Day, TimePicker } from "./time.js"
    import { InputNumber as Numeric } from "./number.js"
    function DatePicker(p: Omit<Parameters<typeof Day>[0], "accessibilityLabel">) {
      return <Day value={p.value} onChange={p.onChange} accessibilityLabel="日期" />
    }
    function change() {}
    const clock = <TimePicker value={0} onChange={change} {...{accessibilityLabel:"时间"}} />
    const local = <DatePicker value={0} onChange={change} />
    const input = <Numeric value={null} onChange={change} accessibilityLabel="数值" />
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text) {
    const layer = createFileSystemLayer([[entry, text], [time, types],
      [number, "export declare function InputNumber(p: unknown): unknown"]])
    const { snapshot, id } = await createProject(api, config, entry, layer)
    await using current = snapshot
    const project = current.getProject(id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "view.tsx")
    const entries = new Map([["number", { file: number }], ["time", { file: time }]])
    const bindings = await checkClientCalls(project, "", [file], entries)
    const { escaped, references } = bindings
    const sites = await componentSites(project, "", [file], escaped, entries)
    const handlers = await checkEvents(project, sites, bindings, new Set())
    await checkResources(project, root, "web", sites.components, sites.values, references)
    return { components: sites.components, handlers: handlers.map(node => node.getStart()) }
  }
  const { components, handlers } = await inspect(source)
  const cut = s => source.slice(s.start, s.end)
  assert.deepEqual(components.map(c => [c.name, c.origin.kind, cut(c.tagSpan)]), [
    ["DatePicker", "sdk", "Day"], ["TimePicker", "sdk", "TimePicker"], ["DatePicker", "source", "DatePicker"],
    ["InputNumber", "sdk", "Numeric"],
  ])
  assert.equal(cut(components[0].origin.importSpan), '"./time.js"')
  assert.equal(cut(components[3].origin.importSpan), '"./number.js"')
  assert.deepEqual(handlers, [
    source.indexOf("p.onChange"), source.indexOf("change}"), source.lastIndexOf("change}"),
  ])
  const missing = source.replace(' accessibilityLabel="日期"', "")
  await assert.rejects(inspect(missing), ({ diagnostic }) => diagnostic.span.start === missing.indexOf("<Day") + 1)
  const blank = source.replace('"时间"', '"　" as const')
  await assert.rejects(inspect(blank), ({ diagnostic }) => diagnostic.span.start === blank.indexOf('"　"'))
  await inspect(blank.replace('as const}}', 'as const}} accessibilityLabel="时刻"'))
})

test("首次展示只拦两个钩子无条件执行的同一列表加载", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "view.tsx")
  const source = `
    type Row = { id: string }
    declare const rows: unique symbol
    declare function request(op: typeof rows, options: {}): Promise<{ list: Row[] }>
    declare function useState<T>(initial: T): readonly [T, (items: T) => void]
    function setup() {
      const [items, set] = useState<readonly Row[]>([])
      async function load() {
        const result = await request(rows, {})
        set(result.list)
      }
      const start = load
      return { onShow: load, onLoad: start, render: () =>
        <List items={items} rowKey="id">{row => <Text>{row.id}</Text>}</List> }
    }
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  async function inspect(text) {
    const current = await createProject(api, config, entry, createFileSystemLayer([[entry, text]]))
    await using snapshot = current.snapshot
    const project = snapshot.getProject(current.id)
    const file = await project.program.getSourceFile(entry)
    paths.set(file, "view.tsx")
    const [state, loader, , exit] = file.statements.at(-1).body.statements
    const [show, load, render] = exit.expression.properties
    const bindings = new Map([[render.initializer.body, state.declarationList.declarations[0].initializer]])
    const query = loader.body.statements.at(-2).declarationList.declarations[0].initializer.expression
    const span = location(query)
    const projection = { operations: [{ name: "rows", kind: "query", output: { kind: "page", name: "list" } }] }
    const result = await listUpdates(project, bindings, [show, load], { requests: new Map([[query, span]]), projection },
      [{ span, name: "rows" }])
    return result.duplicate
  }
  const error = await inspect(source)
  const cut = d => source.slice(d.span.start, d.span.end)
  assert.deepEqual([error, ...error.related].map(cut), ["onLoad: start", "request(rows, {})", "onShow: load"])
  assert.equal(await inspect(source.replace("const result", "if (items.length) return; const result")), undefined)
  assert.equal(await inspect(source.replace("start = load", "start = () => set([])")), undefined)
  assert.equal(await inspect(source.replace("set(result.list)", "set([])")), undefined)
})

test("等候请求要检查每个调用处，保留返回、延后等待和仅注册的回调", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "main.ts")
  const source = `
    declare function request(): Promise<void>
    async function load() { await request() }
    function relay(run: () => void) { run() }
    function idle() {}
    async function kept() { relay(idle); const task = load(); await task; const later = () => load(); return load() }
    async function twice() { await load(); load() }
    function ignored() { relay(load) }
    function direct() { void request() }
    function nested() { const again = () => load(); again() }
    async function array() { await [load()] }
    function ignoredAll() { Promise.all([load()]) }
    async function joined() { await Promise.all([load()]); const tasks = await [load()]; await Promise.all(tasks) }
    function local(Promise: PromiseConstructor) { Promise.all([load()]) }
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const { snapshot, id } = await createProject(api, config, entry, createFileSystemLayer([[entry, source]]))
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "main.ts")
  const { iterations, callbacks, aggregates } = await checkClientCalls(project, "", [file])
  const [, load, , , kept, twice, ignored, direct, nested, array, ignoredAll, joined, local] = file.statements
  const first = load.body.statements[0].expression.expression
  const second = direct.body.statements[0].expression.expression
  const calls = new Map([first, second].map(call => [call, location(call)]))
  const inspect = fn => checkEvaluation(project, new Set(), iterations, callbacks, calls,
    { setup: [], row: [], render: [], lifecycle: [], event: [fn], aggregates })
  const valid = await inspect(kept)
  assert.equal(valid.unhandled, undefined)
  assert.equal(valid.requests[0].origins.length, 1)
  const repeated = await inspect(twice)
  assert.equal(repeated.unhandled.span.start, source.indexOf("load() }", twice.getStart()))
  assert.equal(repeated.requests[0].origins.length, 1)
  const cut = d => source.slice(d.span.start, d.span.end)
  const { unhandled } = await inspect(ignored)
  assert.deepEqual([unhandled, ...unhandled.related.slice(1)].map(cut), ["run()", "relay(load)", "request()"])
  assert.equal(cut((await inspect(direct)).unhandled), "request()")
  assert.equal(cut((await inspect(nested)).unhandled), "again()")
  assert.equal(cut((await inspect(array)).unhandled), "await [load()]")
  assert.equal(cut((await inspect(ignoredAll)).unhandled), "Promise.all([load()])")
  assert.equal((await inspect(joined)).unhandled, undefined)
  assert.equal((await inspect(local)).unhandled, undefined)
})

test("结果导航按页面确认交付字段，没有 API 调用也要检查外层动作是否丢弃等待", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "main.ts")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const source = String.raw`
    import { page, navigate as open, finishRoute as finish } from "./source.js"
    const Target = page({
      route: { path: "/pick", result: { \u0069d: "string" } },
      setup() {
        const send = finish, forward = send
        const first = { id: "x" }, selected = first
        function confirm() { forward({ ...selected }) }
        return { render: () => ({ onClick: confirm }) }
      }
    })
    const Home = page({
      route: { path: "/" },
      setup() {
        async function choose() { await open(Target.route) }
        async function keep() { const task = choose(); await task; return choose() }
        async function drop() { await choose(); choose() }
        return { render: () => ({ onClick: drop }) }
      }
    })
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const layer = createFileSystemLayer([[entry, source], [sdk, `
    export declare function page<T>(options: T): T
    export declare function navigate(route: object): Promise<unknown>
    export declare function finishRoute(value: Record<string, string>): void
  `]])
  const { snapshot, id } = await createProject(api, config, entry, layer)
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "main.ts")
  const { pageSites, navigations, finishes, waits, owners, calls, iterations, callbacks } =
    await checkClientCalls(project, sdk, [file])
  const cut = span => source.slice(span.start, span.end)
  const [field] = pageSites[0].route.result
  assert.equal(field.name, "id")
  assert.equal(field.rawName, String.raw`\u0069d`)
  assert.equal(cut(field.nameSpan), field.rawName)
  assert.equal(cut(field.span), String.raw`\u0069d: "string"`)
  assert.equal(pageSites[1].route.result, undefined)
  assert.deepEqual(finishes[0].source, navigations[0].target)
  assert.equal(cut(finishes[0].fields[0].valueSpan), '"x"')
  assert.deepEqual(finishes[0].references.map(cut), ["forward", "send", "selected", "first"])
  assert.equal(navigations[0].references, undefined)
  assert.equal(cut(navigations[0].awaitSpan), "await open(Target.route)")
  const [, home] = owners.keys()
  const [, keep, drop] = home.body.statements
  const inspect = fn => checkEvaluation(project, calls, iterations, callbacks, new Map(),
    { setup: [], row: [], render: [], lifecycle: [], event: [fn], navigationWaits: waits })
  assert.equal((await inspect(keep)).navigationError, undefined)
  const { navigationError } = await inspect(drop)
  assert.equal(navigationError.span.start, source.lastIndexOf("choose()"))
  assert.deepEqual(navigationError.related.at(-1).span, navigations[0].awaitSpan)
})

test("重复导航按实参位置批查，同一类型只核一次，先报前面的值错误", async t => {
  const { config, root, entry } = projectPaths(tsconfig, "main.ts")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const source = `
    import { page, navigate as open } from "./source.js"
    const Target = page({ route: { path: "/pick", params: { id: "string" } }, setup() {} })
    const Home = page({ setup() {
      function choose() {
        open(Target.route, { id: "x" })
        open(Target.route, { id: "x" })
        open(Target.route, { id: "x" as any })
        open(Target.route, { ...{ id: "x", extra: "y" } })
      }
      return { render: () => ({ onClick: choose }) }
    } })
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const layer = createFileSystemLayer([[entry, source], [sdk, `
    export declare function page<T>(options: T): T
    export declare function navigate(route: object, params: { id: string }): void
  `]])
  const { snapshot, id } = await createProject(api, config, entry, layer)
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "main.ts")
  const types = t.mock.method(project.checker, "getTypeAtLocation")
  const checks = t.mock.method(project.checker, "isTypeAssignableTo")
  await assert.rejects(checkClientCalls(project, sdk, [file]), error =>
    error.diagnostic.code === "NUI1001" && error.diagnostic.span.start === source.indexOf('"x" as any'))
  assert.equal(types.mock.callCount(), 1)
  assert.deepEqual(types.mock.calls[0].arguments[0].map(node => node.getStart()),
    [...source.matchAll(/"x"/g)].map(match => match.index))
  assert.equal(checks.mock.callCount(), 1)
})

test("两页共用具名 setup 时分别保留实参引用，只检查一次同一钩子", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "main.ts")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const source = `
    import { page } from "./source.js"
    const setup = () => ({ onShow() {}, render() {} })
    const First = page({ setup })
    const Next = page({ setup: setup })
    const Other = page({ setup() { return { render() {} } } })
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const layer = createFileSystemLayer([[entry, source], [sdk, "export declare function page<T>(options: T): T"]])
  const { snapshot, id } = await createProject(api, config, entry, layer)
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "main.ts")
  const { pageSites: [first, next, other], lifecycle } = await checkClientCalls(project, sdk, [file])
  assert.deepEqual([first, next].map(p => p.setupReference.span.start),
    [source.indexOf("setup }"), source.indexOf("setup }", source.indexOf("setup:"))])
  assert.equal(first.setupReference.declaration.start, source.indexOf("setup ="))
  assert.deepEqual(first.setupReference.declaration, next.setupReference.declaration)
  assert.equal(other.setupReference, undefined)
  assert.deepEqual(first.hooks, next.hooks)
  assert.deepEqual(lifecycle.map(location), [first.hooks[0].span])
})

test("路由参数只为显式解构保留原键与局部绑定，同名及转义均取实际位置", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "main.ts")
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const source = String.raw`
    import { page } from "./source.js"
    const Pick = page({
      route: { path: "/pick", params: { \u0069d: "string", name: "string", key: "string" } },
      setup({ id: id, n\u0061me: label, key }) {}
    })
    const Other = page({ route: { path: "/other", params: { id: "string" } }, setup(params) {} })
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const layer = createFileSystemLayer([[entry, source], [sdk, "export declare function page<T>(options: T): T"]])
  const { snapshot, id } = await createProject(api, config, entry, layer)
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "main.ts")
  const { pageSites: [pick, other] } = await checkClientCalls(project, sdk, [file])
  const cut = span => source.slice(span.start, span.end)
  assert.deepEqual(pick.route.params.map(p => [p.name, p.rawName]),
    [["id", String.raw`\u0069d`], ["name", undefined], ["key", undefined]])
  assert.deepEqual(pick.parameterBindings.map(b => [cut(b.keySpan), cut(b.bindingSpan)]),
    [["id", "id"], [String.raw`n\u0061me`, "label"]])
  const [same] = pick.parameterBindings
  assert.ok(same.keySpan.end < same.bindingSpan.start)
  assert.equal(other.parameterBindings, undefined)
})

test("两页计划只接受本次等待结果的声明，入参同名也不能替代", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "home.tsx")
  const detail = projectPaths(tsconfig, "detail.tsx").entry
  const sdk = projectPaths(tsconfig, "source.ts").entry
  const source = String.raw`
    import { page, Page, Button, Text, useState, navigate as open } from "./source.js"
    import { Target } from "./detail.js"
    const Home = page({ route: { path: "/" }, setup() {
      async function choose() {
        const next = await open(Target.route, { id: "X" })
        if (next.outcome === "confirmed") { set(next.value.i\u0064) }
      }
      const [value, set] = useState("X")
      return { render: () => <Page><Button onClick={choose}>X</Button><Text>{value}</Text></Page> }
    } })
  `
  const target = String.raw`
    import { page, Page, Button, finishRoute as finish } from "./source.js"
    export const Target = page({
      route: { path: "/pick", params: { id: "string" }, result: { \u0069d: "string" } },
      setup({ id }: { id: string }) {
        function done() { finish({ id: "" }) }
        return { render: () => <Page><Button onClick={done}>{id}</Button></Page> }
      }
    })
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const layer = createFileSystemLayer([[entry, source], [detail, target], [sdk, `
    export declare function page<T>(options: T): T
    export declare function useState(v: string): readonly [string, (v: string) => void]
    export declare function navigate<R>(route: { result: R }, args: object):
      Promise<{ outcome: "confirmed", value: { [K in keyof R]: string } } | { outcome: "cancelled" }>
    export declare function finishRoute(value: Record<string, string>): void
    export declare function Button(p: unknown): unknown
    export declare function Page(p: unknown): unknown
    export declare function Text(p: unknown): unknown
  `]])
  const { snapshot, id } = await createProject(api, config, entry, layer)
  await using current = snapshot
  const project = current.getProject(id)
  const files = await Promise.all([entry, detail].map(file => project.program.getSourceFile(file)))
  paths.set(files[0], "home.tsx")
  paths.set(files[1], "detail.tsx")
  const { owners, stateCalls, navigations, finishes, renders, pages } = await checkClientCalls(project, sdk, files)
  const [home, destination] = owners.keys()
  const [state] = checkStates(stateCalls, owners, new Map())
  const { params, result } = owners.get(destination).route
  assert.equal(owners.get(destination).parameterBindings, undefined)
  const wait = field => lowerWait(project, "./source.js", renders[0].initializer.body,
    home.body.statements.slice(0, -1), state, navigations[0], params[0].name, field)
  const { action } = await wait(result[0])
  assert.equal(source.slice(action.update.span.start, action.update.span.end), String.raw`set(next.value.i\u0064)`)
  const parameter = Array.from(pages.values())[1].params.properties[0].name
  await assert.rejects(wait({ ...result[0], nameSpan: location(parameter) }), error =>
    error.diagnostic.span.start === action.fieldSpan.start)
  const { text } = await lowerReference(project, renders[1].initializer.body, destination.parameters[0], params[0])
  const done = await lowerFinish(project, "./source.js", text,
    destination.body.statements.slice(0, -1), finishes[0], result[0])
  assert.equal(done.call.argument.value, "")
})

test("同一函数逐项调用不同的实参，区分注册、改绑和实际调用", async () => {
  const { config, root, entry } = projectPaths(tsconfig, "main.ts")
  const source = `
    declare function terminal(): void
    function read() { terminal() }
    function each(f: () => void) { [1, 2].map(f) }
    function once(f: () => void) { f() }
    function register(f: () => void) { return [1, 2].map(() => () => f()) }
    function change(f: () => void) { f = () => {}; [1, 2].map(f) }
    function normal() { register(read); change(read); once(read) }
    function repeat() { each(() => {}); each(read) }
    function relay(f?: () => void) { if (!f) return; const run = f; [1, 2].map(() => run()) }
    function wrapper(g: () => void) { relay(g) }
    function indirect() { wrapper(read) }
    const action = read
    const pick = action
    function viaAlias() { (pick)() }
    const run = once
    function viaArgument() { run(pick) }
    const handlers = [read, (read), action as () => void]
    function wrapped() { (once)((read)) }
  `
  await using api = new API({ cwd: root, runExternalCode: false })
  const { snapshot, id } = await createProject(api, config, entry, createFileSystemLayer([[entry, source]]))
  const project = snapshot.getProject(id)
  const file = await project.program.getSourceFile(entry)
  paths.set(file, "main.ts")
  const { iterations, callbacks } = await checkClientCalls(project, "", [file])
  const [, read, , , , , normal, repeat, , , indirect] = file.statements
  const call = read.body.statements[0].expression
  const requests = new Map([[call, { file: "main.ts", start: call.getStart(), end: call.end }]])
  const inspect = async root => (await checkEvaluation(project, new Set(), iterations, callbacks, requests,
    { setup: [], row: [], render: [], event: [], lifecycle: [root] })).requests
  const cut = span => source.slice(span.start, span.end)
  const [site] = await inspect(normal)
  const event = file.statements.at(-2).declarationList.declarations[0].initializer.elements
  const { requests: [events] } = await checkEvaluation(project, new Set(), iterations, callbacks, requests,
    { setup: [], row: [], render: [], event, lifecycle: [] })
  assert.deepEqual(events.origins.map(o => o.handlerReferences?.map(cut)), [undefined, ["read"], ["action", "read"]])
  assert.equal(events.origins[2].handlerReferences[1].start, source.indexOf("read\n    const pick"))
  const [alias] = await inspect(file.statements.at(-5))
  const step = alias.origins[0].via[0]
  assert.deepEqual([cut(step), cut(step.calleeSpan)], ["(pick)()", "pick"])
  assert.deepEqual(step.calleeReferences.map(ref => ref.start), [
    source.indexOf("pick)"), source.indexOf("action\n"), source.indexOf("read\n    const pick"),
  ])
  const [forwarded] = await inspect(file.statements.at(-3))
  const via = forwarded.origins[0].via[0]
  assert.deepEqual(via.calleeReferences.map(cut), ["run", "once"])
  assert.deepEqual(via.argumentReferences[0], via.argumentSpan)
  assert.deepEqual(via.argumentReferences.map(ref => ref.start), [
    source.indexOf("run(pick)") + 4, source.indexOf("action\n"), source.indexOf("read\n    const pick"),
  ])
  assert.deepEqual(site.origins.map(o => o.via.map(cut)), [["once(read)", "f()"]])
  const [plain, invocation] = site.origins[0].via
  assert.equal(plain.calleeSpan, undefined)
  assert.equal(plain.calleeReferences, undefined)
  assert.equal(plain.argumentReferences, undefined)
  assert.equal(cut(plain.argumentSpan), "read")
  assert.deepEqual(Object.keys(invocation).sort(), ["end", "file", "start"])
  const [wrapped] = await inspect(file.statements.at(-1))
  const first = wrapped.origins[0].via[0]
  assert.deepEqual([first, first.calleeSpan, first.argumentSpan].map(cut), ["(once)((read))", "once", "read"])
  await assert.rejects(inspect(repeat), error => {
    assert.equal(cut(error.diagnostic.span), "terminal()")
    assert.deepEqual(error.diagnostic.related.map(r => cut(r.span)), ["[1, 2].map", "each(read)", "[1, 2].map(f)"])
    return true
  })
  await assert.rejects(inspect(indirect), error => {
    assert.equal(cut(error.diagnostic.span), "terminal()")
    assert.deepEqual(error.diagnostic.related.map(r => cut(r.span)),
      ["[1, 2].map", "wrapper(read)", "relay(g)", "[1, 2].map(() => run())", "run()"])
    return true
  })
})
