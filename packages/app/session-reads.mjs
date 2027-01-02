import { sessionHost, sessionScope } from "../ui/session-reads.mjs"

// 微信只接当前任职的单值展示。物理写入的原票仍由 withDrain 持有。
export function sessionReads(lifetime, session, currentSession) {
  const { appointment } = sessionScope(lifetime, session, currentSession, readers)
  return Object.freeze({ appointment })
}

function readers(scope) {
  function showHost(build, query, host) {
    if (!query || Object.hasOwn(query, "list")) throw new TypeError("需要单值展示查询")
    return sessionHost(scope, build, query, host)
  }
  return Object.freeze({ showHost })
}
