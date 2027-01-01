import type { SourceSpan } from "@nowui/compiler"
import { createHash } from "node:crypto"

export const maxRoots = 32
const pageSize = 32

export function ordered(first: SourceSpan, ...rest: SourceSpan[]) {
  let end = 0
  for (const span of [first, ...rest]) {
    if (span.file !== first.file || span.start < end || span.start >= span.end) return false
    end = span.end
  }
  return true
}

/** 原项属性访问须在赋值或等值比较右侧，且两者在同一处结束。 */
export function rightHandSide(outer: SourceSpan, input: SourceSpan) {
  return input.file === outer.file && input.start > outer.start && input.start < input.end && input.end === outer.end
}

export function spanKey({ file, start, end }: SourceSpan): string {
  if (typeof file !== "string" || !file || !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) || start < 0 || end <= start) {
    throw new RangeError("源码位置须包含文件和有效的左闭右开区间")
  }
  return `${file}:${start}:${end}`
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url")
}

export interface Page {
  /** 原页可重试，续页须原样带回 nextOffset。 */
  offset: string
  nextOffset?: string
}

// 只用于复核本地证据的一致性。读者和授权范围仍须由宿主核实。
export function page<T>(items: readonly T[], offset: string | undefined, basis: unknown,
  start = 0, limit = items.length) {
  const key = digest(basis)
  const token = (position: number) => position + "." + digest([key, position])
  let position = 0
  if (offset !== undefined) {
    if (typeof offset !== "string") return
    position = Number.parseInt(offset, 10)
    if (!Number.isSafeInteger(position) || position < 0 || position % pageSize !== 0 ||
      position > 0 && start + position >= limit || offset !== token(position)) return
  }
  const end = position + pageSize
  const next: Page = { offset: token(position) }
  if (start + end < limit) next.nextOffset = token(end)
  return { items: items.slice(start + position, Math.min(limit, start + end)), next }
}
