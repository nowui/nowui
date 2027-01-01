import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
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
    selectPhoto(ticket, finish) {
      requests.push({ ticket, finish })
      return true
    },
    release: value => releases.push(value)
  }
  const select = photoPicker(installed, pages.current(), host)
  return { pages, grant, requests, releases, host, select }
}

test("拒绝无需终态即可重开，旧票迟到的引用只归还一次", async () => {
  const { host, select, releases } = setup()
  let late
  host.selectPhoto = (ticket, finish) => {
    late = value => finish(ticket, "selected", value)
    return false
  }
  const first = select(library, assert.fail)
  await first.drained
  const value = ref()
  host.selectPhoto = () => {
    late(value)
    late(value)
    return false
  }
  await select(library, assert.fail).drained
  assert.equal(releases.length, 1)
  assert.equal(releases[0], value)
})

test("同步终态不能越过拒绝、异常或非布尔受理", async () => {
  for (const reply of [() => false, () => 1, () => { throw Error() }, async () => { throw Error() }]) {
    const { host, select, releases } = setup()
    const value = ref()
    let reentered
    host.selectPhoto = (ticket, finish) => {
      finish(ticket, "selected", value)
      reentered = select(library, assert.fail)
      return reply()
    }
    const task = select(library, assert.fail)
    await task.done
    assert.equal(reentered, undefined)
    assert.equal(releases.length, 1)
    assert.equal(releases[0], value)
  }
})

test("先到的照片等明确受理才交付，取消先归还暂存引用", async () => {
  for (const decision of [true, false, "cancel"]) {
    const { host, select, releases } = setup()
    const ack = Promise.withResolvers()
    host.selectPhoto = (ticket, finish) => {
      finish(ticket, "selected", ref())
      return ack.promise
    }
    let delivered = 0
    const task = select(library, () => { delivered++ })
    await turn()
    assert.equal(delivered, 0)
    if (decision === "cancel") {
      task.cancel()
      assert.equal(await task.done, "cancelled")
      assert.equal(releases.length, 1)
      assert(!select(library, assert.fail))
    }
    ack.resolve(decision !== false)
    await task.drained
    assert.equal(delivered, decision === true ? 1 : 0)
    assert.equal(releases.length, 1)
  }
})

test("终态到达时已失效的来源不能在交付前恢复", async () => {
  const { select, host, requests, releases } = setup()
  let count = 0
  const task = select(library, () => { count++ })
  const { ticket, finish } = requests[0]
  host.installation = Object.freeze({ ...installed })
  finish(ticket, "selected", ref())
  host.installation = installed
  await task.done
  assert.equal(count, 0)
  assert.equal(releases.length, 1)
})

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

test("旧窗口迟到或另一任务重复交接同一引用，只有原读者能归还", async () => {
  const old = setup(), owner = setup()
  const prior = old.select(library, assert.fail)
  const { ticket, finish } = old.requests[0]
  prior.cancel()
  assert(finish(ticket, "cancelled"))
  await prior.drained

  const value = ref()
  let reader
  const task = owner.select(library, borrow => { reader = borrow() })
  const active = owner.requests[0]
  assert(active.finish(active.ticket, "selected", value))
  await task.drained
  assert(!finish(ticket, "selected", value))
  assert.equal(old.releases.length, 0)
  const next = old.select(library, () => assert.fail("已交接的引用不能再次出借"))
  const repeated = old.requests[1]
  assert(repeated.finish(repeated.ticket, "selected", value))
  await next.done
  await next.drained
  assert.equal(old.releases.length, 0)
  assert.equal(owner.releases.length, 0)
  assert(reader.release())
  assert.equal(owner.releases.length, 1)
  assert.equal(owner.releases[0], value)
})

test("读者在核权中归还，外层取用不再交付", async () => {
  const { select, host, requests, releases } = setup()
  const task = select(library, borrow => {
    const reader = borrow()
    host.current = () => reader.release()
    assert.equal(reader.current(), undefined)
    assert.equal(reader.release(), false)
  })
  const { ticket, finish } = requests[0]
  finish(ticket, "selected", ref())
  await task.done
  assert.equal(releases.length, 1)
})

test("嵌套核权失效后，外层成功不能恢复出借", async () => {
  const { select, host, requests, releases } = setup()
  const task = select(library, borrow => {
    const a = borrow(), b = borrow()
    let inner
    host.current = () => {
      host.current = () => false
      inner = b.current()
      host.current = () => true
      return true
    }
    assert.equal(a.current(), undefined)
    assert.equal(inner, undefined)
    assert.equal(a.current(), undefined)
    assert.equal(borrow(), undefined)
    a.release()
    b.release()
  })
  const { ticket, finish } = requests[0]
  finish(ticket, "selected", ref())
  await task.done
  assert.equal(releases.length, 1)
})
