import { invalid } from "./scalar.js"

const utf8 = new TextEncoder()
export const maxBytes = 256 * 1024
export const maxDepth = 12
export const maxResponseItems = 1024

export function checkSize(text: string) {
  if (text.length > maxBytes || utf8.encode(text).length > maxBytes) invalid("body", "请求或响应超过 256 KiB")
}

// HTTP 传输层保留原始字段和值，调用方仍需按本次操作的响应合同核对。
export async function readResponse(response: globalThis.Response): Promise<unknown> {
  if (!response.body) {
    if (response.status === 204) return undefined
    invalid("body", "缺少响应正文")
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let size = 0
  let text = ""
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxBytes) invalid("body", "响应超过 256 KiB")
    text += decoder.decode(chunk, { stream: true })
  }
  return parseBody(text + decoder.decode())
}

// JSON.parse 会合并重复属性并先把数字转换为浮点数。在此之前只核对原文边界。
// 完整 JSON 语法、转义和最终的值仍交给标准解析器。
export function parseBody(text: string): unknown {
  checkSize(text)
  // 对象保存已解码的键。数组只累计元素个数。
  const stack: (Set<string> | null)[] = []
  let items = 0
  for (let i = 0; i < text.length; i++) {
    const token = text[i]
    if (token === "{" || token === "[") {
      if (stack.length >= maxDepth) invalid("body", "嵌套过深")
      stack.push(token === "{" ? new Set() : null)
      if (token === "[") {
        while (/\s/.test(text[i + 1] ?? "")) i++
        if (text[i + 1] !== "]") items++
      }
    } else if (token === "}" || token === "]") {
      stack.pop()
    } else if (token === "," && stack.at(-1) === null) {
      items++
    } else if (token === '"') {
      const start = i++
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++
        i++
      }
      let next = i + 1
      while (next < text.length && /\s/.test(text[next]!)) next++
      if (text[next] === ":") {
        const key: string = JSON.parse(text.slice(start, i + 1))
        const keys = stack.at(-1)
        if (!keys || keys.size >= 64 || keys.has(key)) invalid("body", "重复键或对象字段过多")
        keys.add(key)
      }
    } else if (token === "-" || token && token >= "0" && token <= "9") {
      const start = i
      while (i + 1 < text.length && /[0-9.eE+-]/.test(text[i + 1]!)) i++
      const number = text.slice(start, i + 1)
      if (number.length > 17 || !/^-?\d+$/.test(number) || !Number.isSafeInteger(Number(number))) {
        invalid("body", "普通数字必须是安全整数字面量")
      }
    }
    if (items > maxResponseItems) invalid("body", "响应数组累计项数超限")
  }
  return JSON.parse(text)
}
