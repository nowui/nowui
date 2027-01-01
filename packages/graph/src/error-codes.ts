import { location, record } from "./evidence.js"

export const queryErrors = [
  "INVALID_INPUT", "LIMIT", "FORBIDDEN", "BUILD_MISMATCH", "DATABASE_UNVERIFIED", "OVERLOADED", "EXECUTION_FAILED",
] as const
export const commandErrors = [...queryErrors, "CONFLICT", "COMMIT_UNKNOWN"] as const

// 取消也是框架保留码，但不在当前查询或命令候选的错误清单中。
const reserved = new Set<string>([...commandErrors, "CANCELLED"])

export function declaredError(code: unknown) {
  if (typeof code !== "string" || !/^[A-Z][A-Z0-9_]{0,62}$/.test(code) || reserved.has(code)) {
    throw new Error("声明错误码须为 1 至 63 个大写字母、数字或下划线，以字母开头且不能使用框架保留码")
  }
  return code
}

export function missingResult(raw: unknown) {
  const data = record(raw)
  const branch = {
    code: declaredError(data.code), declarationSpan: location(data.declarationSpan),
    responseSpan: location(data.responseSpan), bindingSpan: location(data.bindingSpan),
    testSpan: location(data.testSpan), failSpan: location(data.failSpan),
  }
  if (Object.keys(data).some(key => !Object.hasOwn(branch, key))) throw new Error("未命中分支含多余设置")
  return branch
}
