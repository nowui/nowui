// 只读已交付 JSON 中需要展示的字段。计划结构的唯一来源是 nowui-ir。
export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("证据缺少必要的对象")
  }
  return value as Record<string, unknown>
}

export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new TypeError("证据缺少必要的数组")
  return value
}

export function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("证据缺少必要的标识")
  return value
}

export function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("证据中的数量或下标无效")
  }
  return value
}
