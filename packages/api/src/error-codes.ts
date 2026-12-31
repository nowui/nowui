import { queryErrors } from "./wire.js"

export const commandErrors = { ...queryErrors, CONFLICT: 409, COMMIT_UNKNOWN: 503 }

// 取消由框架保留，当前传输合同没有对外提供该错误。
export function isDeclaredError(code: unknown): code is string {
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,62}$/.test(code) &&
    code !== "CANCELLED" && !Object.hasOwn(commandErrors, code)
}
