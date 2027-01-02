import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join, relative, resolve, sep } from "node:path"
import { TypeScriptSession } from "./dist/session.js"

// Core 可能并行构建，也可能尚未构建。直接从同树源码取得本版的声明和运行文件，不读写 Core 的 dist。
const root = resolve(import.meta.dirname, "../core")
const { name, version, type, exports } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
await using session = new TypeScriptSession(root)
const files = await session.run(async api => {
  const config = await api.parseConfigFile(join(root, "tsconfig.json"))
  if (config.errors.length) throw new Error("无法读取 Core 编译设置")
  await using program = await api.createProgram(config.fileNames, config.options)
  const result = await program.emitToString()
  if (result.emitSkipped || result.diagnostics.length || !result.outputFiles.size)
    throw new Error("无法从同版源码核实 Core 声明及实现")
  return [...result.outputFiles].map(([file, { text }]) => [
    relative(root, file).split(sep).join("/"), createHash("sha256").update(text).digest("hex"),
  ]).sort()
})
const controls = {}
for (const part of ["time", "number"]) {
  const declaration = await readFile(new URL("../ui/types/" + part + ".d.ts", import.meta.url))
  controls[part] = createHash("sha256").update(declaration).digest("hex")
}
const data = { name, version, type, exports, files: Object.fromEntries(files), controls }
await writeFile(new URL("./dist/core.json", import.meta.url), JSON.stringify(data) + "\n")
