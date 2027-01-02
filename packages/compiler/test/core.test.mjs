import assert from "node:assert/strict"
import { copyFile, mkdir, mkdtempDisposable, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { API } from "typescript/async"
import { paths } from "../dist/api/source.js"
import { checkCore, coreDigest, coreParses, pickerValue } from "../dist/core.js"
import { checkClientCalls } from "../dist/pages.js"
import { createProject } from "../dist/project.js"

test("同一 Core 声明可按别名读取，交付前替换 JS 须在根导入处拒绝", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "nowui-core-"))
  const root = await realpath(temp.path)
  const core = fileURLToPath(new URL("../../core/", import.meta.url))
  const installed = join(root, "node_modules/@nowui/core")
  await using api = new API({ cwd: root, runExternalCode: false })
  const config = await api.parseConfigFile(join(core, "tsconfig.json"))
  await using program = await api.createProgram(config.fileNames, config.options)
  const { outputFiles } = await program.emitToString()
  await mkdir(join(installed, "dist"), { recursive: true })
  for (const [file, { text }] of outputFiles) await writeFile(join(installed, relative(core, file)), text)
  await copyFile(join(core, "package.json"), join(installed, "package.json"))
  const dependency = JSON.parse(await readFile(join(core, "package.json"), "utf8")).version
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { "@nowui/core": dependency } }))
  const entry = join(root, "main.ts")
  const barrel = join(root, "clock.ts")
  await writeFile(barrel, 'export { TimeOnly as Clock } from "@nowui/core"')
  await writeFile(entry, `import { Int64 } from "@nowui/core"
import { Clock as Watch } from "./clock.js"
Int64.parse("1")
Watch.parse("24:00")
function read(Watch: typeof Int64) { return Watch.parse("2") }
const values = ["00:00", "12:30:01.025", "2000-02-29"]`)
  const options = fileURLToPath(new URL("../fixtures/tsconfig.json", import.meta.url))
  const { snapshot, id } = await createProject(api, options, entry)
  const project = snapshot.getProject(id)
  const source = await project.program.getSourceFile(entry)
  const clock = await project.program.getSourceFile(barrel)
  paths.set(source, "main.ts")
  paths.set(clock, "clock.ts")
  const at = source.imports[0]
  const { resolvedFileName: file } = await project.program.getResolvedModuleFromModuleSpecifier(at)
  const verify = await checkCore(project, root, { at, file, dependency, sources: new Set([entry, barrel]) }, undefined, [])
  assert.equal(await verify(), undefined)
  const modules = new Map()
  for (const spec of [...source.imports, ...clock.imports])
    modules.set(spec, (await project.program.getResolvedModuleFromModuleSpecifier(spec)).resolvedFileName)
  const { parseBindings } = await checkClientCalls(project, "", [source, clock])
  const { digest, parses } = await coreParses(project, file, modules, parseBindings)
  const text = span => (span.file === "main.ts" ? source : clock).text.slice(span.start, span.end)
  assert.equal(digest, coreDigest)
  assert.deepEqual(parses.map(p => p.name), ["Int64", "TimeOnly"])
  const site = parses[1]
  assert.deepEqual([site.span, site.receiverSpan, site.methodSpan].map(text), ['Watch.parse("24:00")', "Watch", "parse"])
  assert.deepEqual(site.via.map(h => [h.reexport, text(h.originalSpan), text(h.span), text(h.moduleSpan)]),
    [[false, "Clock", "Watch", '"./clock.js"'], [true, "TimeOnly", "Clock", '"@nowui/core"']])
  // 能定位 parse 调用并不保证字面量可作初值。
  const invalid = source.statements[3].expression.arguments[0]
  await assert.rejects(pickerValue("TimeOnly", invalid), error =>
    error.diagnostic.code === "NUI1001" && text(error.diagnostic.span) === '"24:00"')
  const [short, precise, day] = source.statements[5].declarationList.declarations[0].initializer.elements
  assert.equal(await pickerValue("TimeOnly", short), "00:00:00.000000")
  assert.equal(await pickerValue("TimeOnly", precise), "12:30:01.025000")
  assert.equal(await pickerValue("DateOnly", day), "2000-02-29")
  await writeFile(join(installed, "dist/time.js"), "export {}")
  assert.deepEqual((await verify()).span, { file: "main.ts", start: at.getStart(), end: at.end })
})
