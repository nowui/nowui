import assert from "node:assert/strict"
import { test } from "node:test"
import { bindScheduleObservation } from "../dist/index.js"

const window = { fromMicros: "0", untilMicros: "120000001", throughMicros: "120000000",
  triggered: [{ atMicros: "0", task: 0 }, { atMicros: "60000000", task: 1 }] }
const dispatch = { ...window, kind: "dispatch", expectedMicros: null, more: false }
const history = { ...window, kind: "history", afterMicros: null }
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
  assert.deepEqual(result.triggered[0], { atMicros: "0", progress: null })
  assert.equal(result.triggered[1].progress.remaining, 1)
  assert.equal(view(dispatch).transaction, "unknown")
  const page = view({ ...history, afterMicros: "0", triggered: [{ task: 0, atMicros: "60000000" }] })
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
