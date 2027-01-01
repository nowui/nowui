import assert from "node:assert/strict"
import test from "node:test"
import * as core from "../core/dist/index.js"
import { dialogWindow } from "./dialog.mjs"
import { timeDraft } from "./time.mjs"

function fixture(value) {
  const source = Object.freeze({ value })
  const writes = []
  const host = {
    current: () => source,
    commit(original, next) {
      assert.equal(original, host.current())
      writes.push(next)
      return true
    }
  }
  return { host, writes, draft: timeDraft(core, source, host) }
}

test("无编辑或同值保留原值，非法输入先纠正，由原弹窗确认一次", () => {
  const initial = core.TimeOnly.parse("01:30:00.123456").value
  const win = dialogWindow({ current: () => true })
  const { draft, writes } = fixture(initial)
  const ticket = win.open({}, { onConfirm: draft.confirm, onCancel: assert.fail })
  assert(draft.edit("01:30:00.123457"))
  assert(!draft.edit("24:00"))
  assert(!draft.ready())
  assert(!draft.confirm())
  assert(draft.edit("01:30:00.123457"))
  assert(ticket.confirm())
  assert(!ticket.confirm())
  assert.equal(writes.length, 1)
  assert(writes[0] instanceof core.TimeOnly)
  assert.equal(writes[0].toString(), "01:30:00.123457")

  const untouched = fixture(initial)
  assert(untouched.draft.confirm())
  assert(untouched.draft.edit(initial.toString()))
  assert(untouched.draft.confirm())
  assert.deepEqual(untouched.writes, [])
})

test("取消不取草稿，原字段即使同值回填也不能沿用旧修订", () => {
  const value = core.DateOnly.parse("2028-02-28").value
  const { draft, host, writes } = fixture(value)
  const win = dialogWindow({ current: () => true })
  const ticket = win.open({}, { onConfirm: draft.confirm, onCancel() {} })
  assert(draft.edit("2028-02-29"))
  assert(ticket.cancel())
  assert(!ticket.confirm())
  host.current = () => Object.freeze({ value })
  assert(!draft.confirm())
  assert.deepEqual(writes, [])
})

test("地区空缺不顺延，重叠只认本次选项，换区、换版后不能交旧值", () => {
  const local = core.LocalDateTime.parse("2026-11-01T01:30:00.123457").value
  const { draft, host, writes } = fixture(core.Instant.parse("2026-01-01T00:00:00Z").value)
  const options = Object.freeze([Object.freeze({ offset: "-04:00" }), Object.freeze({ offset: "-05:00" })])
  const fold = Object.freeze({ local, zone: "America/New_York", rules: "2026f", options })
  let offer
  host.candidates = () => offer
  assert.equal(draft.resolve(local), undefined)
  assert(!draft.ready())
  const gap = core.LocalDateTime.parse("2026-03-08T02:30").value
  offer = Object.freeze({ ...fold, local: gap, options: Object.freeze([]) })
  assert.deepEqual(draft.resolve(gap), [])
  assert(!draft.confirm())
  for (const change of [{ rules: "other" }, { zone: "other" }]) {
    offer = fold
    assert.equal(draft.resolve(local), options)
    assert(!draft.ready())
    assert(!draft.choose({ ...options[1] }))
    assert(draft.choose(options[1]))
    offer = Object.freeze({ ...fold, ...change })
    assert(!draft.confirm())
    offer = fold
    assert(!draft.ready())
  }
  assert.deepEqual(writes, [])
  offer = fold
  draft.resolve(local)
  assert(draft.choose(options[1]))
  assert(draft.confirm())
  assert.equal(writes[0].toString(), "2026-11-01T06:30:00.123457Z")

  const later = fixture(writes[0])
  later.host.candidates = () => fold
  later.draft.resolve(local)
  assert(later.draft.choose(options[0]))
  later.host.candidates = () => {
    later.host.current = () => undefined
    return fold
  }
  assert(!later.draft.confirm())
  assert.deepEqual(later.writes, [])
})
