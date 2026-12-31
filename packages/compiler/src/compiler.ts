import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { API, type RawCompilerOptions, type Snapshot, type SyntheticProjectId } from "typescript/async"
import { createFileSystemLayer } from "typescript/fs"
import { readDiagnostics, type Diagnostic } from "./diagnostics.js"
import type { SourceFacts } from "./facts.js"
import { readFacts } from "./symbols.js"

export interface CompilerOptions {
  readonly tsconfig: string
  // 入口和编辑路径均相对 tsconfig 所在目录。
  readonly entry: string
}

export interface AnalysisInput {
  // 由工作区提供，标识本次完整输入。会话内唯一，最长 256 个 UTF-16 码元。
  readonly revision: string
  // 相对上一版的文件变化。文本整体替换，null 删除，仅在当前会话生效。
  readonly edits?: readonly { file: string, text: string | null }[]
}

export interface Analysis {
  readonly facts: SourceFacts
  readonly diagnostics: readonly Diagnostic[]
}

interface State {
  snapshot: Snapshot
  id: SyntheticProjectId
}

// TypeScript 允许单独的子选项覆盖 strict，需一并固定。
const requiredChecks = {
  strict: true,
  alwaysStrict: true,
  noImplicitAny: true,
  noImplicitThis: true,
  strictBindCallApply: true,
  strictBuiltinIteratorReturn: true,
  strictFunctionTypes: true,
  strictNullChecks: true,
  strictPropertyInitialization: true,
  useUnknownInCatchVariables: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  noCheck: false,
} satisfies RawCompilerOptions

function sourcePath(root: string, file: string): string {
  const path = resolve(root, file)
  const local = relative(root, path)
  if (!local || local === ".." || local.startsWith(".." + sep) || isAbsolute(local)) {
    throw new Error(`源码路径超出项目范围：${file}`)
  }
  if (!/\.(?:[cm]?ts|tsx)$/i.test(local)) {
    throw new Error(`需要 TypeScript 源文件：${file}`)
  }
  return path
}

function editLayer(root: string, edits: AnalysisInput["edits"]) {
  if (!edits?.length) return undefined
  const files: [string, string][] = []
  const removedPaths: string[] = []
  const seen = new Set<string>()
  for (const { file, text } of edits) {
    const path = sourcePath(root, file)
    if (seen.has(path)) throw new Error(`同一轮不能重复编辑：${file}`)
    seen.add(path)
    if (text === null) removedPaths.push(path)
    else files.push([path, text])
  }
  return createFileSystemLayer(files, { removedPaths })
}

// 一个会话固定一个工程、入口和类型环境。仅向调用方交付纯数据。
export class Compiler {
  readonly #config: string
  readonly #root: string
  readonly #entry: string
  readonly #api: API
  readonly #published = new Set<string>()
  #current: State | undefined
  #busy = false
  #closed = false

  constructor({ tsconfig, entry }: CompilerOptions) {
    this.#config = resolve(tsconfig)
    this.#root = dirname(this.#config)
    this.#entry = sourcePath(this.#root, entry)
    this.#api = new API({ cwd: this.#root, runExternalCode: false })
  }

  async analyze({ revision, edits }: AnalysisInput): Promise<Analysis> {
    if (this.#closed) throw new Error("编译器会话已关闭")
    if (this.#busy) throw new Error("请等待上一次分析完成后再提交编辑")
    if (!revision.trim() || revision.length > 256) throw new Error("输入版本须为 1 到 256 个字符")
    if (this.#published.has(revision)) throw new Error(`输入版本已发布：${revision}`)
    // 不淘汰旧版本再接受同名输入。到达边界后由调用方以当前完整输入开启新会话。
    if (this.#published.size >= 4096) throw new Error("会话已发布 4096 版，请用完整输入新建会话")
    this.#busy = true
    try {
      const previous = this.#current
      const next = await this.#update(edits)
      try {
        const project = next.snapshot.getProject(next.id)
        if (!project) throw new Error("TypeScript 快照缺少入口工程")
        const diagnostics = await readDiagnostics(this.#root, project.program)
        const facts = await readFacts(this.#root, project, revision)
        this.#current = next
        this.#published.add(revision)
        return { facts, diagnostics }
      } finally {
        // 读取失败时保留上一版，避免把半成品当成下一次编辑的基线。
        if (this.#current === next) await previous?.snapshot.dispose()
        else await next.snapshot.dispose()
      }
    } finally {
      this.#busy = false
    }
  }

  async #update(edits: AnalysisInput["edits"]): Promise<State> {
    const fileSystem = editLayer(this.#root, edits)
    if (this.#current) {
      const { snapshot, id } = this.#current
      return { snapshot: await snapshot.update({ fileSystem, ensurePrograms: true }), id }
    }

    const config = await this.#api.parseConfigFile(this.#config)
    // 继承工程的模块解析和类型环境，消费时仅沿选定入口的实际依赖加载。
    const snapshot = await this.#api.createSnapshot({
      fileSystem,
      createPrograms: [{
        rootFiles: [this.#entry],
        compilerOptions: { ...config.options, ...requiredChecks },
        options: {
          projectReferences: config.projectReferences,
          configFileParsingDiagnostics: config.errors,
        },
      }],
    })
    return { snapshot, id: snapshot.operation.createdPrograms[0].id }
  }

  async close(): Promise<void> {
    if (this.#busy) throw new Error("请等待分析完成后再关闭会话")
    if (this.#closed) return
    this.#closed = true
    this.#current = undefined
    this.#published.clear()
    await this.#api.close()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}
