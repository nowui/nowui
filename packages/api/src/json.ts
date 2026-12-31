import { invalid } from "./scalar.js"

const utf8 = new TextEncoder()
export const maxBytes = 256 * 1024
export const maxDepth = 12

export function checkSize(text: string) {
  if (text.length > maxBytes || utf8.encode(text).length > maxBytes) invalid("body", "请求或响应超过 256 KiB")
}

// JSON.parse 会合并重复属性并先把数字转换为浮点数。在此之前只核对原文边界。
// 完整 JSON 语法、转义和最终的值仍交给标准解析器。
export function parseBody(text: string): unknown {
  checkSize(text)
  const objects: Set<string>[] = []
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const token = text[i]
    if (token === "{" || token === "[") {
      if (++depth > maxDepth) invalid("body", "嵌套过深")
      if (token === "{") objects.push(new Set())
    } else if (token === "}" || token === "]") {
      depth--
      if (token === "}") objects.pop()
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
        const keys = objects.at(-1)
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
  }
  return JSON.parse(text)
}
