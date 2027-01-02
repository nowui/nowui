// 仅供能追踪真实 setData 写入的微信宿主选装。drained 必须按原物理页、
// 原挂载和写入独立取证。遮蔽、跨挂载占用及授权复核仍由原宿主负责。
const seen = new WeakSet()

export function withDrain(attach, host) {
  const { report, drained } = host
  if (![attach, report, drained].every(fn => typeof fn === "function")) {
    throw new TypeError("缺少展示写入核验")
  }
  return function mount(build, owner, paint) {
    const slot = attach(build, owner, paint)
    if (!slot) return
    let disposed = false, pending

    async function check(ticket, release, failed) {
      try {
        if (disposed || !ticket || typeof ticket !== "object" || !Object.isFrozen(ticket) ||
            Reflect.ownKeys(ticket).length || seen.has(ticket) || typeof release !== "function") return
        seen.add(ticket)
        pending = ticket
        // 报告可同步触发回调或下一笔写入，先让原宿主锁定本笔物理证据。
        let proof
        try {
          proof = drained.call(host, owner, ticket)
        } finally {
          if (failed) {
            try {
              report.call(host, "setData", new Error("展示写入未确认"))
            } catch { /* 报告失败不改变原写状态 */ }
          }
        }
        if (proof !== ticket) proof = await proof
        // 原回调可能已释放旧写并同步发出下一笔。生成端再按 writing 核同原票。
        if (proof === ticket && pending === ticket) {
          pending = undefined
          release(ticket)
        }
      } catch {
        // 缺证时仍只等原终态，绝不补调显示确认。
      }
    }

    return Object.freeze({
      ...slot,
      uncertain: (ticket, release) => check(ticket, release, true),
      handoff: (ticket, release) => check(ticket, release, false),
      dispose() {
        if (disposed) return
        disposed = true
        pending = undefined
        slot.dispose()
      }
    })
  }
}
