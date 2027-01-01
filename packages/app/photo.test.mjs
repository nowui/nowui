import assert from "node:assert/strict"
import test from "node:test"
import { pageWindow } from "../ui/pages.mjs"
import { photoPicker } from "./photo.mjs"

const library = { source: "library" }
const installed = Object.freeze({ target: "app", method: "selectPhoto", version: 1 })
const ref = () => Object.freeze({})

function setup() {
  const pages = pageWindow(assert.fail)
  pages.show(pages.current(), pages.mount({}))
  const grant = new AbortController()
  const requests = [], releases = []
  const host = {
    installation: installed, signal: grant.signal,
    current: ticket => pages.current() === ticket.scope,
    selectPhoto: (ticket, finish) => requests.push({ ticket, finish }),
    release: value => releases.push(value)
  }
  const select = photoPicker(installed, pages.current(), host)
  return { pages, grant, requests, releases, host, select }
}

test("先核安装与来源，展示和系统许可不等于选中", async () => {
  const { pages, requests, host, select } = setup()
  assert(!photoPicker(undefined, pages.current(), host))
  host.installation = Object.freeze({ ...installed, version: 2 })
  await select(library, assert.fail).drained
  assert.equal(requests.length, 0)
  host.installation = installed
  const other = setup()
  const wrong = other.select(library, assert.fail)
  const task = select(library, assert.fail)
  const { ticket, finish } = requests[0]
  assert(!finish(other.requests[0].ticket, "selected", ref()))
  assert(!finish(ticket, "shown"))
  assert(!finish(ticket, "permission"))
  assert(finish(ticket, "denied"))
  assert(!finish(ticket, "selected", ref()))
  other.requests[0].finish(other.requests[0].ticket, "cancelled")
  await Promise.all([task.drained, wrong.drained])
})

test("取消先结束等待，迟到照片只归还一次，就绪后撤权也不交付", async () => {
  const { select, requests, releases, grant } = setup()
  const task = select(library, assert.fail)
  const { ticket, finish } = requests[0]
  task.cancel()
  assert.equal(await task.done, "cancelled")
  assert(!finish(ticket, "cancelAck"))
  assert(!select(library, assert.fail))
  const late = ref()
  finish(ticket, "selected", late)
  finish(ticket, "selected", late)
  await task.drained
  assert.equal(releases.length, 1)
  assert.equal(releases[0], late)

  const next = select(library, assert.fail)
  const ready = ref()
  requests[1].finish(requests[1].ticket, "selected", ready)
  grant.abort()
  await next.drained
  assert.equal(releases.length, 2)
  assert.equal(releases[1], ready)
})

test("交接后换代，旧引用交还原分配方，不能启动后续调用", async () => {
  const { select, requests, releases, host } = setup()
  const task = select(library, assert.fail)
  const value = ref()
  requests[0].finish(requests[0].ticket, "selected", value)
  host.installation = Object.freeze({ ...installed })
  host.release = assert.fail
  await task.done
  assert.equal(releases.length, 1)
  assert.equal(releases[0], value)
})

test("两个读者独立归还，关窗不替迟到调用释放原件", async () => {
  const { select, requests, releases, pages } = setup()
  const value = ref()
  const entered = Promise.withResolvers(), later = Promise.withResolvers()
  const task = select(library, async (borrow, { wait, publish }) => {
    const a = borrow(), b = borrow()
    assert.equal(a.current(), value)
    assert(a.release())
    assert(!a.release())
    assert(!a.current())
    assert.equal(b.current(), value)
    await wait(() => {
      entered.resolve()
      return later.promise.finally(b.release)
    })
    publish(assert.fail)
  })
  requests[0].finish(requests[0].ticket, "selected", value)
  await entered.promise
  pages.stop()
  assert.equal(await task.done, "cancelled")
  assert.equal(releases.length, 0)
  later.resolve()
  await task.drained
  assert.equal(releases.length, 1)
  assert.equal(releases[0], value)
})

test("只交受信空标识，任务结束后仍等独立读者归还", async () => {
  const { select, requests, releases } = setup()
  assert(!select({ ...library, extra: true }, assert.fail))
  const bad = select(library, assert.fail)
  requests[0].finish(requests[0].ticket, "selected", Object.freeze({ extra: true }))
  await bad.drained
  let reader
  const task = select(library, borrow => { reader = borrow() })
  const value = ref()
  requests[1].finish(requests[1].ticket, "selected", value)
  await task.drained
  assert.equal(releases.length, 1)
  assert(!reader.current())
  assert(reader.release())
  assert.equal(releases[1], value)
})
