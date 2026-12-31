type Failure = { readonly ok: false, readonly reason: "format" | "range" | "limit" }
export type Parsed<T> = { readonly ok: true, readonly value: T } | Failure

export const format = Object.freeze({ ok: false, reason: "format" })
export const range = Object.freeze({ ok: false, reason: "range" })
export const limit = Object.freeze({ ok: false, reason: "limit" })

// 在正则、截取和大整数转换前限制单个输入。
export function checkInput(text: string): Failure | undefined {
  if (typeof text !== "string") return format
  if (text.length > 1024) return limit
}
