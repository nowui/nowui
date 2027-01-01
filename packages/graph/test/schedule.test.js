import assert from "node:assert/strict"
import { test } from "node:test"
import { bindScheduleObservation } from "../dist/index.js"

const window = { fromMicros: "0", untilMicros: "120000001", throughMicros: "120000000",
  triggered: [{ atMicros: "0", task: 0 }, { atMicros: "60000000", task: 1 }] }
const dispatch = { ...window, kind: "dispatch", expectedMicros: null, more: false }
const registered = trigger => ({ trigger, registeredAt: "120000002", firstEffectStartedAt: null })
const history = { ...window, kind: "history", afterMicros: null, triggered: window.triggered.map(registered) }
const tasks = window.triggered.map(({ atMicros, task }) => ({ task, dueMicros: atMicros }))
const confirm = observation => ({ observation, throughMicros: window.throughMicros, tasks })
function host(ticket, data) {
  return { ticket, signal: new AbortController().signal, current: () => true,
    observe: request => ({ ticket: request, trace: JSON.stringify(data) }) }
}
function view(data, options) {
  return bindScheduleObservation(ticket => ({ ...host(ticket, data), ...options }))()
}

test("登记与游标同次确认，独立核权查后续任务，历史页不证明原尝试已提交", () => {
  const result = view(dispatch, { confirm, worker(observation, task) {
    if (task === 0) return
    return { observation, ...tasks[task], bind: ticket => host(ticket, {
      total: 2, through: 1, rejected: 0, generation: 1, cancelled: true, segment: 1, allowReject: false,
    }) }
  } })
  assert.equal(result.transaction, "committed")
  assert.deepEqual(result.triggered[0], { atMicros: "0", registeredAt: null, firstStartedAt: null, firstEffectStartedAt: null, progress: null })
  assert.equal(result.triggered[1].progress.remaining, 1)
  assert.equal(view(dispatch).transaction, "unknown")
  const page = view({ ...history, afterMicros: "0", triggered: [registered({ task: 0, atMicros: "60000000" })] })
  assert.equal(page.transaction, "unknown")
  assert.equal(page.more, null)
  assert.equal(view(history, { confirm }), undefined)
  const empty = view({ ...dispatch, throughMicros: "86399999999", untilMicros: "90000000000", triggered: [], more: true })
  assert.equal(empty.more, true)
  assert.deepEqual(empty.triggered, [])
})

test("拒绝跨修订、游标回退、重复瞬时或任务、串用提交和任务依据", () => {
  const [first, second] = window.triggered
  for (const change of [
    { kind: "preview" }, { untilMicros: second.atMicros }, { fromMicros: "1" }, { throughMicros: null },
    { throughMicros: "01" }, { expectedMicros: "0" }, { more: true }, { triggered: [first, { ...second, task: 0 }] },
    { triggered: [first, { ...second, atMicros: "0" }] }, { triggered: [{ ...first, id: true }] },
    { expectedMicros: "60000000", throughMicros: "1", triggered: [] },
  ]) assert.equal(view({ ...dispatch, ...change }), undefined)
  assert.equal(view({ ...history, afterMicros: "0" }), undefined)
  for (const change of [{ observation: {} }, { throughMicros: "1" }, { tasks: tasks.slice(1) },
    { tasks: tasks.toReversed() }, { tasks: [{ ...tasks[0], dueMicros: "1" }, tasks[1]] }]) {
    assert.equal(view(dispatch, { confirm: sample => ({ ...confirm(sample), ...change }) }), undefined)
  }
  assert.equal(view(history, { worker: observation => ({ observation, ...tasks[1] }) }), undefined)
})

test("调度查阅期间撤权后不再返回旧观察", () => {
  const controller = new AbortController()
  const read = bindScheduleObservation(ticket => ({ ...host(ticket, dispatch), signal: controller.signal,
    confirm(sample) {
      controller.abort()
      return confirm(sample)
    } }))
  assert.equal(read(), undefined)
  assert.equal(read(), undefined)
})

test("读后续任务时首项查阅失效，整页停止交付", () => {
  const controller = new AbortController()
  const result = view(history, { worker(observation, task) {
    if (task) controller.abort()
    return { observation, ...tasks[task], bind(ticket) {
      const source = host(ticket, { total: 1, through: 0, rejected: 0, generation: 0,
        cancelled: false, segment: 1, allowReject: false })
      if (!task) source.signal = controller.signal
      return source
    } }
  } })
  assert.equal(result, undefined)
})

test("历史页独立核登记及首段效果语句时间，不授予任务查阅权，不从领取推断开始", () => {
  const [first, second] = history.triggered
  const page = view({ ...history, triggered: [{ ...first, firstEffectStartedAt: "120000007" }, second] })
  assert.deepEqual(page.triggered[0], { atMicros: "0", registeredAt: "120000002",
    firstStartedAt: null, firstEffectStartedAt: "120000007", progress: null })
  assert.equal(page.transaction, "unknown")
  const claimed = view(history, { worker: (observation, task) => ({
    observation, ...tasks[task], bind: ticket => host(ticket, { total: 1, segment: 1, through: 0,
      rejected: 0, generation: 1, cancelled: false, allowReject: false }),
  }) })
  assert.equal(claimed.triggered[0].progress.generation, 1)
  assert.equal(claimed.triggered[0].firstEffectStartedAt, null)
  for (const change of [{ registeredAt: undefined }, { registeredAt: 1 }, { firstEffectStartedAt: "01" },
    { firstEffectStartedAt: undefined }, { holder: true }]) {
    assert.equal(view({ ...history, triggered: [{ ...first, ...change }] }), undefined)
  }
  assert.equal(view({ ...history, triggered: window.triggered }), undefined)
  assert.equal(view({ ...dispatch, triggered: history.triggered }), undefined)
})

test("首次开始与首段已提交效果独立取证，不以领取或效果反推开始", () => {
  const [first, second] = history.triggered
  const page = view({ ...history, triggered: [
    { ...first, firstStartedAt: "120000003" },
    { ...second, firstStartedAt: "120000004", firstEffectStartedAt: "120000009" },
  ] })
  assert.deepEqual(page.triggered.map(t => [t.firstStartedAt, t.firstEffectStartedAt]),
    [["120000003", null], ["120000004", "120000009"]])
  for (const firstStartedAt of ["01", -1, "9223372036854775808", false]) {
    assert.equal(view({ ...history, triggered: [{ ...first, firstStartedAt }] }), undefined)
  }
  assert.equal(view({ ...dispatch, triggered: [{ ...window.triggered[0], firstStartedAt: "0" }] }), undefined)
})
