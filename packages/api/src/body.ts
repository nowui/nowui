import { invalid } from "./wire.js"

type Access = {
  signal: AbortSignal, active(): boolean
  /** @internal 取消等待与底层流归还分开核算。 */
  drain?(done: Promise<void>): void
}

export async function readBody(
  response: Response, maxBytes: number, parseBody: (text: string) => unknown, access?: Access
): Promise<unknown> {
  if (!response.body) {
    if (response.status === 204) return undefined
    invalid("body", "缺少响应正文")
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let size = 0
  let text = ""
  const reader = response.body.getReader()
  let cancelling = false
  function cancel() {
    if (cancelling) return
    cancelling = true
    const done = reader.cancel().catch(() => {})
    access?.drain?.(done)
  }
  access?.signal.addEventListener("abort", cancel, { once: true })
  try {
    if (access && !access.active()) invalid("body", "读取资格失效")
    for (;;) {
      const chunk = await reader.read()
      if (access && !access.active()) invalid("body", "读取资格失效")
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > maxBytes) invalid("body", "响应超过 256 KiB")
      text += decoder.decode(chunk.value, { stream: true })
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    access?.signal.removeEventListener("abort", cancel)
    reader.releaseLock()
  }
  return parseBody(text + decoder.decode())
}
