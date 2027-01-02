import { relative, resolve, sep } from "node:path"
import type { API, Snapshot, SyntheticProjectId } from "typescript/async"
import { createFileSystemLayer } from "typescript/fs"
import { safeTypeDiagnostics } from "./api/diagnostic-context.js"
import { checkApplication } from "./api/check.js"
import { readDiagnostics, type Diagnostic } from "./diagnostics.js"
import type { SourceFacts } from "./facts.js"
import { createProject, projectPaths, sourcePath } from "./project.js"
import { TypeScriptSession } from "./session.js"
import { catalogFile, type CatalogEdits } from "./localization.js"
import { resourceFile } from "./resources.js"
import { checkClient, clientEntry } from "./client.js"
import { standaloneConsumer } from "./standalone.js"
import { invalidateConsumer } from "./consumer.js"
import { projectFiles, readFacts } from "./symbols.js"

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
  removedExternal: ReadonlySet<string>
  catalogEdits: CatalogEdits
}

async function editLayer(root: string, entry: string, edits: AnalysisInput["edits"], previous?: State) {
  const removedExternal = previous?.removedExternal ?? new Set<string>()
  const catalogEdits = previous?.catalogEdits ?? new Map<string, string | null>()
  if (!edits?.length) return { fileSystem: undefined, removedExternal, catalogEdits }
  let draft: Map<string, string | null> | undefined
  let changed: Set<string> | undefined
  const files: [string, string][] = []
  const removedPaths: string[] = []
  const seen = new Set<string>()
  for (const { file, text } of edits) {
    // 已删除的文件不在当前程序里。只允许恢复本会话实际加载并删除的原路径。
    const candidate = resolve(root, file)
    const restore = file.startsWith("../") && removedExternal.has(candidate)
    const external = !restore && previous && file.startsWith("../") && /\.tsx?$/.test(file) &&
      !file.endsWith(".d.ts") && !candidate.includes("/node_modules/") &&
      await previous.snapshot.getProject(previous.id)?.program.getSourceFileMetadata(candidate)
    const allowed = restore || (external && external.isFromExternalLibrary && external.packageJsonDirectory)
    const local = relative(root, candidate).split(sep).join("/")
    const catalog = entry === resolve(root, "src/main.tsx") && (catalogFile(local) || resourceFile(local))
    const path = allowed || catalog ? candidate : sourcePath(root, file)
    if (seen.has(path)) throw new Error("同一轮不能重复编辑同一文件")
    seen.add(path)
    if (catalog) {
      draft ??= new Map(catalogEdits)
      draft.set(local, text)
      if (local.endsWith(".json")) continue
    }
    if (text === null) {
      removedPaths.push(path)
      if (allowed && !restore) {
        changed ??= new Set(removedExternal)
        changed.add(path)
      }
    } else {
      files.push([path, text])
      if (restore) {
        changed ??= new Set(removedExternal)
        changed.delete(path)
      }
    }
  }
  return {
    fileSystem: createFileSystemLayer(files, { removedPaths }),
    removedExternal: changed ?? removedExternal,
    catalogEdits: draft ?? catalogEdits,
  }
}

// 一个会话固定一个工程、入口和类型环境。仅向调用方交付纯数据。
export class Compiler {
  readonly #config: string
  readonly #root: string
  readonly #entry: string
  readonly #session: TypeScriptSession
  readonly #published = new Set<string>()
  #current: State | undefined
  #busy = false
  #closed = false

  constructor({ tsconfig, entry }: CompilerOptions) {
    const paths = projectPaths(tsconfig, entry)
    this.#config = paths.config
    this.#root = paths.root
    this.#entry = paths.entry
    this.#session = new TypeScriptSession(this.#root, () => this.#invalidate())
  }

  async analyze({ revision, edits }: AnalysisInput): Promise<Analysis> {
    if (this.#closed) throw new Error("编译器会话已关闭")
    if (this.#busy) throw new Error("请等待上一次分析完成后再提交编辑")
    if (!revision.trim() || revision.length > 256) throw new Error("输入版本须为 1 到 256 个字符")
    if (this.#published.has(revision)) throw new Error("输入版本已发布")
    // 不淘汰旧版本再接受同名输入。到达边界后由调用方以当前完整输入开启新会话。
    if (this.#published.size >= 4096) throw new Error("会话已发布 4096 版，请用完整输入新建会话")
    this.#busy = true
    try {
      return await this.#session.run(async api => {
        const previous = this.#current
        const next = await this.#update(api, edits)
        try {
          const project = next.snapshot.getProject(next.id)
          if (!project) throw new Error("TypeScript 快照缺少入口工程")
          const diagnostics = await readDiagnostics(this.#root, project.program)
          const files = await projectFiles(this.#root, project)
          const safe = await safeTypeDiagnostics(project, this.#root, this.#entry, diagnostics, files)
          let checked: Awaited<ReturnType<typeof checkClient>> | undefined
          let apiPages: SourceFacts["apiPages"]
          if (!safe.some(item => item.severity === "error")) {
            if (clientEntry(project, this.#root, this.#entry)) {
              checked = await checkClient(api, revision, project, this.#root, this.#entry, files, next.catalogEdits)
              safe.push(...checked.diagnostics)
            } else {
              apiPages = await checkApplication(project, this.#root, this.#entry, files, revision, safe)
            }
          }
          const standalone = !checked && /\.[cm]?ts$/i.test(this.#entry) && !safe.some(d => d.severity === "error")
            ? standaloneConsumer(api, project, this.#entry, safe) : undefined
          let sources = checked?.sources ?? await readFacts(this.#root, project, revision, safe, files, standalone)
          const changed = await checked?.verify?.()
          if (changed) safe.push(changed)
          const { verify, pages, pageErrors, unmappedRequest } = standalone?.installation ?? {}
          const page = pages && sources.consumer?.calls.find(call => pages.has(call.operationId))
          if (sources.consumer?.status === "checked" && (changed || verify && !await verify())) {
            sources = invalidateConsumer(sources)
          } else if (pageErrors) safe.push(...pageErrors)
          if (unmappedRequest) {
            safe.push({ code: "NUI1001", severity: "error", span: unmappedRequest,
              message: "无法核实 @project/api 的安装或操作映射，尚未检查请求合同。",
              suggestion: "请核对当前工程安装的 index.d.ts 与 api-map.json 是否齐全且来自同一版。" })
          } else if (page && !sources.consumer?.installation?.files) {
            safe.push({ code: "NUI1001", severity: "error", span: page.operationSpan,
              message: "无法核实该分页查询的当前安装及页长合同。",
              suggestion: "请核对本工程安装的 API 包，确认入口、声明、映射与合同来自同一版后重新分析。" })
          }
          const client = !changed && checked?.client
          if (client) sources = { ...sources, client: { revision, ...client } }
          if (apiPages && !safe.some(item => item.severity === "error")) sources = { ...sources, apiPages }
          if (this.#closed) throw new Error("编译器会话已关闭")
          this.#current = next
          this.#published.add(revision)
          return { facts: sources, diagnostics: safe }
        } finally {
          // 读取失败时保留上一版，避免把半成品当成下一次编辑的基线。
          if (this.#current === next) await previous?.snapshot.dispose()
          else await next.snapshot.dispose()
        }
      })
    } finally {
      this.#busy = false
    }
  }

  async #update(api: API, edits: AnalysisInput["edits"]): Promise<State> {
    const { fileSystem, ...state } = await editLayer(this.#root, this.#entry, edits, this.#current)
    if (this.#current) {
      const { snapshot, id } = this.#current
      return { snapshot: await snapshot.update({ fileSystem, ensurePrograms: true }), id, ...state }
    }

    const project = await createProject(api, this.#config, this.#entry, fileSystem)
    return { ...project, ...state }
  }

  async close(): Promise<void> {
    if (this.#busy) throw new Error("请等待分析完成后再关闭会话")
    if (this.#closed) return
    this.#invalidate()
    await this.#session.close()
  }

  #invalidate() {
    this.#closed = true
    this.#current = undefined
    this.#published.clear()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}
