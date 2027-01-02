// 仅依赖平台原生值，生成的客户端也使用这里的检查。
export const queryErrors = {
  INVALID_INPUT: 400, LIMIT: 413, FORBIDDEN: 403, BUILD_MISMATCH: 409,
  DATABASE_UNVERIFIED: 503, OVERLOADED: 503, EXECUTION_FAILED: 500
}

// 只认编码器自己的校验失败，不能从外部异常的消息或属性提取路径。
const validationPaths = new WeakMap<object, string>()

/** @internal */
export function validationPath(error: unknown) {
  return error !== null && typeof error === "object" ? validationPaths.get(error) : undefined
}

export function invalid(path: string, reason: string): never {
  const error = new TypeError(path + " " + reason)
  validationPaths.set(error, path)
  throw error
}

export function plain(value: unknown, path: string): asserts value is object {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(path, "需要对象")
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) invalid(path, "需要普通对象")
}

export function data(value: object, key: string, path: string): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key)
  if (!property && Array.isArray(value)) invalid(path, "数组不能有空洞")
  if (!property?.enumerable || !("value" in property) || property.value === undefined) {
    invalid(path, "需要明确的值，缺项请省略该属性")
  }
  return property.value
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function key(value: unknown, path: string): string {
  if (typeof value !== "string" || !uuid.test(value)) invalid(path, "需要小写 UUID")
  return value
}

export function integer(value: unknown, path: string, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(path, "整数超出范围")
  }
  return value
}

export function encodeInt64(value: unknown, path: string, version: boolean) {
  if (typeof value !== "bigint" || BigInt.asIntN(64, value) !== value) invalid(path, "需要 Int64 整数")
  if (version && value < 1n) invalid(path, "版本必须为正整数")
  return value.toString()
}

export function booleanValue(value: unknown, path: string) {
  if (typeof value !== "boolean") invalid(path, "需要布尔值")
  return value
}

export function currency(value: unknown, path: string) {
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) invalid(path, "需要三位大写币种代码")
  return value
}

export function isText(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && !value.includes("\0")
}

export function enumValue(value: unknown, path: string, keys: readonly string[]) {
  if (!isText(value) || !keys.includes(value)) invalid(path, "枚举键无效")
  return value
}

export function text(value: unknown, path: string, maxLength: number) {
  if (!isText(value)) invalid(path, "需要合法文本")
  if (value.length > maxLength) {
    let length = 0
    for (const _ of value) if (++length > maxLength) invalid(path, "文本过长")
  }
  return value
}
