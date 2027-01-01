import { isDeepStrictEqual } from "node:util"
import { authorizeCall, type Context, type Ticket } from "./authorization.js"
import * as creation from "./creation.js"
import { receiptCheck, validHistory, type Installation, type ReceiptType, type ServiceHistory } from "./receipt.js"

type Reader = Parameters<typeof receiptCheck>[1]
type Archive = Readonly<{ from: Context, to: Context, operationId: string, generation: string, service: ServiceHistory }>
type ArchiveHost = Pick<Reader, "authorizeCheck" | "history" | "restore"> & {
  context: Context, generation: string, signal: AbortSignal, current: (generation: string) => boolean
  // 独立核准有向构建对、两份实际安装及服务端 ArchivedLookup 的连续历史。
  approveArchive: (archive: Archive, current: Ticket) => Archive
  // 同次核对的整批父键必须由一条完整路径覆盖。引用绑定当前票据，不进入登记或结果。
  canReadArchived?: (archive: Archive, current: Ticket,
    ...args: Parameters<NonNullable<Reader["canReadAll"]>>) => Readonly<{ ticket: Ticket }> | undefined
  lookupArchived: (archive: Archive, current: Ticket, ...args: Parameters<Reader["lookup"]>) => ReturnType<Reader["lookup"]>
}

// 仅由可信装配传入两份已核准的安装。旧包不重新激活，也不取得提交资格。
export function archivedReceiptCheck(original: Installation, installed: Installation, host: ArchiveHost) {
  const { context: from, command } = original
  const { context: to } = installed
  const { generation, signal } = host
  const creating = command.input.kind === "batchCreate" && command.output.kind === "list"
  const updating = command.input.kind === "batchUpdate" && command.output.kind === "void"
  if (!Object.isFrozen(from) || !Object.isFrozen(to) || from.buildId === to.buildId ||
      from.candidateId === to.candidateId || from.providerApplicationId !== to.providerApplicationId ||
      from.consumerProjectId !== to.consumerProjectId || from.target !== to.target ||
      command.kind !== "command" || command.recovery !== "receipt" || !command.operationId ||
      !(creating || updating) ||
      !isDeepStrictEqual(command, installed.command) || !validHistory(original.service, command) ||
      !isDeepStrictEqual(original.service, installed.service)) throw new TypeError("跨版回执合同不一致")
  if (host.context !== to || typeof generation !== "string" || !generation || !(signal instanceof AbortSignal) ||
      [host.current, host.approveArchive, host.authorizeCheck, host.history, host.restore, host.lookupArchived]
        .some(method => typeof method !== "function")) throw new TypeError("缺少跨版核对装配")

  const read = creating ? host.canReadArchived : undefined
  if (creating && typeof read !== "function") throw new TypeError("缺少跨版创建结果核对")
  const type: ReceiptType = Object.freeze({ providerApplicationId: to.providerApplicationId, operationId: command.operationId })
  const service = Object.freeze({ ...original.service, capability: Object.freeze({ ...original.service.capability }) })
  const archive = Object.freeze({ from, to, operationId: command.operationId, generation, service })
  let live = true
  function active() {
    try {
      live = live && !signal.aborted && host.context === to && host.signal === signal &&
        host.generation === generation && host.current(generation) === true && !signal.aborted &&
        isDeepStrictEqual(service, installed.service) && isDeepStrictEqual(service, original.service)
    } catch {
      live = false
    }
    return live
  }

  return async () => {
    if (!active()) return "denied"
    const current = authorizeCall(to, type.operationId, ticket => host.authorizeCheck(type, ticket))
    if (!current) return "denied"
    const permitted = () => active() && current.active() &&
      host.approveArchive(archive, current.ticket) === archive && current.active() && active()
    try {
      if (!permitted()) return "denied"
      let stillAuthorized = () => false
      let deliver = () => false
      const canReadAll: Reader["canReadAll"] = (...args) => {
        if (!read || !stillAuthorized() || host.canReadArchived !== read) return false
        const path = read.call(host, archive, current.ticket, ...args)
        if (!path || !Object.isFrozen(path) ||
            Object.getOwnPropertyDescriptor(path, "ticket")?.value !== current.ticket) return false
        deliver = () => {
          try {
            return host.canReadArchived === read && read.call(host, archive, current.ticket, ...args) === path
          } catch {
            return false
          }
        }
        return stillAuthorized()
      }
      const check = receiptCheck(original, {
        ...(creating && { canReadAll }),
        authorizeCheck(root, ticket) {
          if (!permitted()) throw new Error()
          const prior = host.authorizeCheck(root, ticket)
          if (prior.ticket !== ticket || !(prior.signal instanceof AbortSignal)) throw new Error()
          const lifetime = AbortSignal.any([signal, current.signal, prior.signal])
          const initial = Object.freeze({ ...host.history(current.ticket), capability: service.capability })
          stillAuthorized = () => !lifetime.aborted && permitted() && prior.current() === true &&
            isDeepStrictEqual(initial, host.history(current.ticket)) &&
            isDeepStrictEqual(initial, host.history(ticket)) && !lifetime.aborted && active()
          return { ticket: prior.ticket, signal: lifetime, current: stillAuthorized }
        },
        history: ticket => host.history(ticket),
        restore: ticket => host.restore(ticket),
        lookup(ticket, record) {
          if (!permitted()) throw new Error()
          return host.lookupArchived(archive, current.ticket, ticket, record)
        }
      }, creating ? creation : undefined)
      const state = await check()
      if (typeof state === "object" && "result" in state) {
        if (!stillAuthorized()) return "denied"
        if (!deliver()) return stillAuthorized() ? { state: "committed" as const } : "denied"
      }
      return stillAuthorized() ? state : "denied"
    } catch {
      return "denied"
    }
  }
}
