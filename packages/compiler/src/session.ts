import { AsyncLocalStorage } from "node:async_hooks"
import { ChildProcess } from "node:child_process"
import { channel } from "node:diagnostics_channel"
import { API } from "typescript/async"

// TS 7.1.2 的 JSON-RPC 连接关闭时，已发出的请求可能一直未决。
// 只在首次建连时监听启动事件。同一工程的并行会话按各自的异步调用区分。
const spawning = channel("tracing:child_process.spawn:end")
const owner = new AsyncLocalStorage<symbol>()

export class TypeScriptSession {
  #api: API | undefined
  #attached = false
  #reject: ((error: Error) => void) | undefined

  constructor(private readonly root: string, private readonly invalidate?: () => void) {
    this.#api = new API({ cwd: root, runExternalCode: false })
  }

  async #start<T>(job: (api: API) => Promise<T>, api: API) {
    const token = Symbol()
    const watch = (event: unknown) => {
      if (owner.getStore() !== token || !event || typeof event !== "object" || !("process" in event)) return
      const child = event.process
      if (!(child instanceof ChildProcess)) return
      const [, mode, kind, cwd, root] = child.spawnargs
      if (mode !== "--api" || kind !== "--async" || cwd !== "--cwd" || root !== this.root) return
      spawning.unsubscribe(watch)
      this.#attached = true
      child.once("close", () => {
        if (!this.#api) return
        this.#api = undefined
        this.invalidate?.()
        this.#reject?.(new Error("TypeScript 子进程已退出，请使用完整输入重新开启编译器会话"))
      })
    }
    spawning.subscribe(watch)
    try {
      return await owner.run(token, job, api)
    } finally {
      if (!this.#attached) spawning.unsubscribe(watch)
    }
  }

  // 调用方逐次分析、释放快照和关闭会话。任何一步都有可能在等应答时失联。
  async run<T>(job: (api: API) => Promise<T>): Promise<T> {
    if (!this.#api) throw new Error("编译器会话已关闭")
    const lost = Promise.withResolvers<never>()
    this.#reject = lost.reject
    try {
      const task = this.#attached ? job(this.#api) : this.#start(job, this.#api)
      return await Promise.race([task, lost.promise])
    } finally {
      this.#reject = undefined
    }
  }

  async close() {
    if (!this.#api) return
    try {
      await this.run(api => api.close())
    } finally {
      this.#api = undefined
    }
  }

  [Symbol.asyncDispose]() { return this.close() }
}
