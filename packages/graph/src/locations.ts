import type { SourceSpan } from "@nowui/compiler"
import { createHash, randomUUID } from "node:crypto"

export const maxRoots = 32
export const pageSize = 32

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

// 宿主为每个读者单独建立索引。游标区分实例，不能代替身份和授权核验。
const readers = new WeakMap<object, string>()

export function readerKey(index: object) {
  let key = readers.get(index)
  if (!key) {
    key = randomUUID()
    readers.set(index, key)
  }
  return key
}

// 离线 CLI 每页重新装入索引，只在同一组本地输入之间续查。
export function bindFileReader(index: object, paths: readonly (string | undefined)[]) {
  readers.set(index, digest(paths))
}

export function pageKey(reader: object, basis: unknown) {
  return digest([readerKey(reader), basis])
}

export function page<T>(reader: object, items: readonly T[], offset: string | undefined, basis: unknown,
  start = 0, limit = items.length) {
  return slicePage(pageKey(reader, basis), items, offset, start, limit)
}

export function slicePage<T>(key: string, items: readonly T[], offset: string | undefined,
  start = 0, limit = items.length) {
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
