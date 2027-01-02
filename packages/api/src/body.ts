import { invalid } from "./wire.js"

type Access = {
  signal: AbortSignal, active(): boolean
  /** @internal 取消等待与底层流归还分开核算。 */
  drain?(done: Promise<void>): void
}

/** @internal 连续空块可能让 read() 始终立即完成。让出一轮给撤权和超时，取消时直接唤醒。 */
export function pauseEmptyRead(signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resume, 0)
    function resume() {
      clearTimeout(timer)
      signal?.removeEventListener("abort", resume)
      resolve()
    }
    signal?.addEventListener("abort", resume, { once: true })
  })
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
  let emptyAt = -1
  let text = ""
  const reader = response.body.getReader()
  let cancelling = false
  function check() {
    if (access && !access.active()) invalid("body", "读取资格失效")
  }
  function cancel() {
    if (cancelling) return
    cancelling = true
    const done = reader.cancel().catch(() => {})
    access?.drain?.(done)
  }
  access?.signal.addEventListener("abort", cancel, { once: true })
  try {
    check()
    for (;;) {
      const chunk = await reader.read()
      check()
      if (chunk.done) break
      const length = chunk.value.byteLength
      if (length === 0) {
        if (emptyAt === size) {
          await pauseEmptyRead(access?.signal)
          check()
        }
        emptyAt = size
      }
      size += length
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
