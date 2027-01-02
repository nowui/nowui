import { createDraft } from "./draft.mjs"
import { bindNumber } from "./number.mjs"

export function formDraft(initial, host) {
  return createDraft(initial, host, bindNumber)
}
