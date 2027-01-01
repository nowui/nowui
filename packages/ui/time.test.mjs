import assert from "node:assert/strict"
import test from "node:test"
import * as core from "../core/dist/index.js"
import { dialogWindow } from "./dialog.mjs"
import { openTimePicker, timeDraft } from "./time.mjs"

function fixture(value) {
  const source = Object.freeze({ value })
  const writes = []
  const host = {
    source,
    current: () => Object.freeze({ source: host.source, offer: host.offer }),
    commit(original, next, offer) {
      assert.equal(original, host.source)
      assert.equal(offer, host.offer)
      writes.push(next)
      return true
    }
  }
  return { host, writes, draft: timeDraft(core, source, host) }
}

test("选择器按已挂载的字段修订打开，改绑和独立回填都阻断旧事件", async () => {
  const trigger = {}
  const win = dialogWindow({ current: target => target === trigger })
  const value = core.DateOnly.parse("2028-02-28").value
  const first = Object.freeze({ kind: "DatePicker", value })
  let source = first
  const host = {
    current: target => target === trigger && Object.freeze({ source }),
    commit: assert.fail
  }
  const open = revision => openTimePicker(core, win, trigger, revision, host)
  for (const kind of ["TimePicker", "Other"]) {
    source = Object.freeze({ kind, value })
    assert.equal(open(source), undefined)
  }
  source = first
  const picker = open(first)
  assert(picker.edit("2028-02-29"))
  source = Object.freeze({ ...first })
  assert(!picker.confirm())
  assert(picker.cancel())
  await picker.closed()
  assert.equal(open(first), undefined)
  assert.equal(open(Object.freeze({ ...source })), undefined)
  const next = open(source)
  assert(!picker.confirm())
  assert(next.edit("2028-02-29"))
  assert(next.cancel())
  assert(!next.confirm())
})

test("按时分或毫秒编辑保留未改的秒和微秒，同值不发，重入不重复决定", async () => {
  const trigger = {}
  const win = dialogWindow({ current: target => target === trigger })
  const value = core.TimeOnly.parse("01:30:59.123456").value
  const source = Object.freeze({ kind: "TimePicker", value })
  const writes = []
  const host = {
    current: () => Object.freeze({ source }),
    commit(target, before, next) {
      assert.equal(target, trigger)
      assert.equal(before, source)
      assert(!picker.confirm())
      assert(!picker.cancel())
      writes.push(next)
      return true
    }
  }
  const open = () => openTimePicker(core, win, trigger, source, host)
  let picker = open()
  assert(picker.edit("01:30"))
  assert(picker.edit("01:30:59.123"))
  assert(picker.confirm())
  assert.deepEqual(writes, [])
  await picker.closed()
  picker = open()
  assert(picker.edit("01:30:58.123457"))
  assert(!picker.edit("24:00"))
  assert(!picker.confirm())
  assert(picker.edit("02:30"))
  assert(picker.confirm())
  assert(!picker.confirm())
  assert.equal(writes.length, 1)
  assert(writes[0] instanceof core.TimeOnly)
  assert.equal(writes[0].toString(), "02:30:58.123457")
})

test("开窗核权中换修订，或决定后核字段时原窗关停，均不交付", () => {
  const value = core.DateOnly.parse("2028-02-28").value
  const source = Object.freeze({ kind: "DatePicker", value })
  let current = source, stop = false, confirming = false
  const win = dialogWindow({
    current() {
      if (current === source) current = Object.freeze({ ...source })
      if (confirming) stop = true
      return true
    }
  })
  const host = {
    current() {
      if (stop) win.stop()
      return Object.freeze({ source: current })
    },
    commit: assert.fail
  }
  assert.equal(openTimePicker(core, win, {}, source, host), undefined)
  const picker = openTimePicker(core, win, {}, current, host)
  assert(picker.edit("2028-02-29"))
  confirming = true
  assert(!picker.confirm())
})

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
  host.source = Object.freeze({ value })
  assert(!draft.confirm())
  assert.deepEqual(writes, [])
})

test("地区空缺不顺延，重叠只认本次选项，换区、换版后不能交旧值", () => {
  const local = core.LocalDateTime.parse("2026-11-01T01:30:00.123457").value
  const { draft, host, writes } = fixture(core.Instant.parse("2026-01-01T00:00:00Z").value)
  const options = Object.freeze([Object.freeze({ offset: "-04:00" }), Object.freeze({ offset: "-05:00" })])
  const fold = Object.freeze({ local, zone: "America/New_York", rules: "2026f", options })
  assert.equal(draft.resolve(local), undefined)
  assert(!draft.ready())
  const gap = core.LocalDateTime.parse("2026-03-08T02:30").value
  host.offer = Object.freeze({ ...fold, local: gap, options: Object.freeze([]) })
  assert.deepEqual(draft.resolve(gap), [])
  assert(!draft.confirm())
  for (const change of [{ rules: "other" }, { zone: "other" }]) {
    host.offer = fold
    assert.equal(draft.resolve(local), options)
    assert(!draft.ready())
    assert(!draft.choose({ ...options[1] }))
    assert(draft.choose(options[1]))
    host.offer = Object.freeze({ ...fold, ...change })
    assert(!draft.confirm())
    host.offer = fold
    assert(!draft.ready())
  }
  assert.deepEqual(writes, [])
  draft.resolve(local)
  assert(draft.choose(options[1]))
  assert(draft.confirm())
  assert.equal(writes[0].toString(), "2026-11-01T06:30:00.123457Z")

  // 即使确认的是原值，也必须同时核实本次字段修订和候选身份。
  const again = fixture(writes[0])
  again.host.offer = fold
  again.draft.resolve(local)
  assert(again.draft.choose(options[1]))
  assert(again.draft.confirm())
  again.host.offer = Object.freeze({ ...fold })
  assert(!again.draft.confirm())
  assert.deepEqual(again.writes, [])
})
