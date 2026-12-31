import { isAbsolute, relative, resolve, sep } from "node:path"
import type { API, CreateSnapshotParams, RawCompilerOptions } from "typescript/async"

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

export function sourcePath(root: string, file: string): string {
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

export async function createProject(api: API, configPath: string, entry: string, fileSystem?: CreateSnapshotParams["fileSystem"]) {
  const config = await api.parseConfigFile(configPath)
  // 继承工程的模块解析和类型环境，消费时仅沿选定入口的实际依赖加载。
  const snapshot = await api.createSnapshot({
    fileSystem,
    createPrograms: [{
      rootFiles: [entry],
      compilerOptions: { ...config.options, ...requiredChecks },
      options: {
        projectReferences: config.projectReferences,
        configFileParsingDiagnostics: config.errors,
      },
    }],
  })
  return { snapshot, id: snapshot.operation.createdPrograms[0].id }
}
