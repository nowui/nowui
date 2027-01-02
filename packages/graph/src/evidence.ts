import type { SourceSpan } from "@nowui/compiler"

// 核对整数原文，避免小数或指数被舍入后冒充边界、分支或原项下标。独立采样另有小数指标。
export function exactNumber(_key: string, value: unknown, context?: { source?: string }) {
  if (typeof value === "number" && (!Number.isSafeInteger(value) || context?.source !== String(value))) {
    throw new RangeError("计划、候选和执行记录中的数字须为规范的安全整数")
  }
  return value
}

export const permanentId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

// 调用方已用 JSON.parse 核对语法。原文仍须逐个对象检查，避免最后一列覆盖同身份的另一列。
export function checkReportKeys(line: string) {
  const objects: Set<string>[] = []
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "{") objects.push(new Set())
    else if (line[i] === "}") objects.pop()
    else if (line[i] === '"') {
      const start = i++
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\") i++
        i++
      }
      let next = i + 1
      while (line[next] === " " || line[next] === "\t" || line[next] === "\r" || line[next] === "\n") next++
      if (line[next] !== ":") continue
      const key: string = JSON.parse(line.slice(start, i + 1))
      const keys = objects.at(-1)!
      if (keys.has(key)) throw new Error("核验报告同一对象内有重复键，无法确认唯一映射")
      keys.add(key)
    }
  }
}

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

export function only(data: Record<string, unknown>, keys: string[], message = "候选包含合同以外的字段") {
  if (Object.keys(data).some(key => !keys.includes(key))) throw new Error(message)
}

export function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("证据缺少必要的标识")
  return value
}

// SourceFacts 和查询范围都相对工程根。保留工作区上级包的相对定位。
export function sourceFile(value: unknown) {
  const file = text(value)
  if (file.startsWith("/") || file.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(file)) {
    throw new Error("源码定位须使用工程相对路径")
  }
  return file
}

export function publicName(value: unknown, label = "公开字段") {
  const name = text(value)
  if (!name.isWellFormed() || name.includes("\0") || Buffer.byteLength(name) > 63) throw new Error(label + "名称无效")
  return name
}

export function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("证据中的数量或下标无效")
  }
  return value
}

export function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw new TypeError("证据缺少必要的布尔值")
  return value
}

export function location(raw: unknown): SourceSpan {
  const value = record(raw)
  return { file: text(value.file), start: count(value.start), end: count(value.end) }
}
