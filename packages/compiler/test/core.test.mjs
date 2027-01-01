import assert from "node:assert/strict"
import { copyFile, mkdir, mkdtempDisposable, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { API } from "typescript/async"
import { paths } from "../dist/api/source.js"
import { checkCore } from "../dist/core.js"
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
  await writeFile(entry, 'import { Instant as Stamp } from "@nowui/core"')
  const options = fileURLToPath(new URL("../fixtures/tsconfig.json", import.meta.url))
  const { snapshot, id } = await createProject(api, options, entry)
  const project = snapshot.getProject(id)
  const source = await project.program.getSourceFile(entry)
  paths.set(source, "main.ts")
  const at = source.imports[0]
  const { resolvedFileName: file } = await project.program.getResolvedModuleFromModuleSpecifier(at)
  const verify = await checkCore(project, root, { at, file, dependency, sources: new Set([entry]) }, undefined, [])
  assert.equal(await verify(), undefined)
  await writeFile(join(installed, "dist/time.js"), "export {}")
  assert.deepEqual((await verify()).span, { file: "main.ts", start: at.getStart(), end: at.end })
})
