import type { SourceSpan } from "@nowui/compiler"

export const maxRoots = 32
const pageSize = 32

export function spanKey({ file, start, end }: SourceSpan): string {
  if (typeof file !== "string" || !file || !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) || start < 0 || end <= start) {
    throw new RangeError("源码位置须包含文件和有效的左闭右开区间")
  }
  return `${file}:${start}:${end}`
}

export function page<T>(items: readonly T[], offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) {
    throw new RangeError("续页位置超出该起点的范围")
  }
  const end = offset + pageSize
  const next = end < items.length ? { nextOffset: end } : {}
  return { items: items.slice(offset, end), next }
}
