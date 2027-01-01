import { stat } from "node:fs/promises"
import { TypeScriptSession } from "./session.js"
import type { CompilerOptions } from "./compiler.js"
import type { Diagnostic } from "./diagnostics.js"
import type { ClientFacts, ConsumerFacts } from "./facts.js"
import { extractShow as extract } from "./lower-client.js"
import { createProject, projectPaths } from "./project.js"

// 受信调用方从独立核准的同一投影和原生成件取得。安装目录不能自证，编译也不发调用票据。
export interface ShowProjection {
  readonly providerApplicationId: string
  readonly target: ClientFacts["target"]
  readonly buildId: string
  readonly candidateId: string
  readonly installation: Required<NonNullable<ConsumerFacts["installation"]>>
  // 仅由提供方核对本次操作的直接主键投影与升序后给出，不能从安装的 UUID 类型推断。
  readonly orderedKey?: string
  readonly operation: {
    readonly operationId: string
    readonly name: string
    readonly kind: "query"
    readonly input: { readonly kind: "page", readonly minPageIndex: number, readonly defaultPageIndex: number,
      readonly maxPageIndex: number, readonly minPageSize: number, readonly defaultPageSize: number,
      readonly maxPageSize: number, readonly maxOffset: number, readonly fields: readonly unknown[] }
    readonly output: { readonly kind: "page", readonly name: string, readonly maxItems: number,
      readonly fields: readonly { readonly name: string, readonly kind: string, readonly nullable: boolean }[] }
  } | {
    readonly operationId: string
    readonly name: string
    readonly kind: "query"
    readonly input: { readonly kind: "uuid", readonly name: string }
    readonly output: {
      readonly kind: "nullableObject"
      readonly name: string
      readonly fields: readonly { readonly name: string, readonly kind: string, readonly nullable: boolean }[]
    }
  }
}

/** 只提取本次磁盘工程的首显前端原件。受信调用方须另核批准、安装代次和原件。 */
export async function extractShow({ tsconfig, entry: file }: CompilerOptions, current: () => ShowProjection | undefined):
  Promise<{ readonly diagnostics: readonly [], readonly source: string } |
    { readonly diagnostics: readonly [Diagnostic, ...Diagnostic[]], readonly source?: never }> {
  let paths
  try {
    paths = projectPaths(tsconfig, file)
    for (const path of [paths.config, paths.entry]) {
      if (!(await stat(path)).isFile()) throw new Error()
    }
  } catch {
    return { diagnostics: [{
      code: "NUI9002", severity: "error", span: null, message: "无法读取工程配置或相对入口文件。",
      suggestion: "检查工程清单、配置文件和相对入口。",
    }] }
  }

  const { root, config, entry } = paths
  try {
    await using session = new TypeScriptSession(root)
    return await session.run(async api => {
      const opened = await createProject(api, config, entry)
      await using snapshot = opened.snapshot
      const project = snapshot.getProject(opened.id)
      if (!project) throw new Error("入口工程未加载")
      const result = await extract(api, project, root, entry, current)
      if (result.input) return { diagnostics: [], source: JSON.stringify(result.input) } as const
      const [first, ...rest] = result.diagnostics
      if (!first) throw new Error("缺少展示查询诊断")
      return { diagnostics: [first, ...rest] } as const
    })
  } catch {
    return { diagnostics: [{
      code: "NUI9001", severity: "error", span: null, message: "无法完成 TypeScript 前端检查。",
      suggestion: "检查同版 Node、TypeScript 和编译器的安装及执行权限。",
    }] }
  }
}
