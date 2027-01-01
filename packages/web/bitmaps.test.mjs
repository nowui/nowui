import assert from "node:assert/strict"
import { setImmediate as turn } from "node:timers/promises"
import test from "node:test"
import { bitmapCache } from "./bitmaps.mjs"
import { paintBitmap } from "./paint.mjs"

test("着色和镜像须有图标语义，低对比度或错尺寸不触及画布", () => {
  const bitmap = { width: 16, height: 16 }
  const context = { canvas: { ...bitmap }, isContextLost: () => false, reset: assert.fail }
  const icon = { kind: "icon", directional: true, monochrome: true, direction: "rtl",
    foreground: "#000000", background: "#121212" }
  assert.equal(paintBitmap(context, bitmap, icon), false)
  const image = { ...icon, kind: "image", foreground: "#ffffff" }
  assert.equal(paintBitmap(context, bitmap, { ...image, monochrome: false }), false)
  assert.equal(paintBitmap(context, bitmap, { ...image, directional: false }), false)
  assert.equal(paintBitmap(context, { ...bitmap, height: 15 }, { ...icon, monochrome: false }), false)
})

function setup() {
  const variant = Object.freeze({ width: 2, height: 3, cost: 24 })
  const calls = [], closed = []
  const grant = (key = variant) => {
    const stop = new AbortController()
    return { stop, grant: Object.freeze({ signal: stop.signal, variant: key }) }
  }
  const host = {
    authorize: request => request.grant,
    current: ticket => !ticket.signal.aborted,
    draw: () => true,
    decode(key, signal) {
      const wait = Promise.withResolvers()
      const call = { signal, finish: (width = key.width) =>
        wait.resolve({ width, height: key.height, close: () => closed.push(call) }) }
      calls.push(call)
      return wait.promise
    }
  }
  const pool = bitmapCache({ bytes: 24, entries: 2, readers: 2 }, host)
  return { pool, host, grant, variant, calls, closed }
}

test("共享解码仍逐份授权，等待中淘汰不影响交接，归还只结算一次", async () => {
  const { pool, grant, variant, calls, closed } = setup()
  const a = grant(), first = pool.borrow(a), second = pool.borrow(grant())
  assert.equal(pool.borrow(grant()), undefined)
  assert.equal(calls.length, 1)
  pool.forget(variant)
  calls[0].finish()
  a.stop.abort()
  assert.equal(await first.ready, false)
  assert.equal(first.release(), false)
  assert.equal(await second.ready, true)
  assert.equal(second.draw(), true)
  assert.deepEqual(closed, [])
  assert.equal(second.release(), true)
  assert.equal(second.draw(), false)
  assert.deepEqual(closed, calls)
})

test("最后一份取消后仍按实际解码占额，迟到结果和错误尺寸都释放", async () => {
  const { pool, grant, calls, closed } = setup()
  const a = grant(), loan = pool.borrow(a)
  a.stop.abort()
  assert.equal(await loan.ready, false)
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(pool.borrow(grant()), undefined)
  calls[0].finish()
  await turn()
  const next = pool.borrow(grant())
  calls[1].finish(3)
  assert.equal(await next.ready, false)
  assert.deepEqual(closed, calls)
})

test("命中仍要核权，绘制中停借和撤销须等原调用返回", async () => {
  const { pool, host, grant, variant, calls, closed } = setup()
  const first = pool.borrow(grant())
  calls[0].finish()
  assert.equal(await first.ready, true)
  first.release()
  assert.equal(pool.borrow({}), undefined)
  const owner = grant(), second = pool.borrow(owner)
  assert.equal(await second.ready, true)
  assert.equal(calls.length, 1)
  host.draw = () => {
    pool.stop()
    owner.stop.abort()
    assert.equal(second.draw(), false)
    assert.deepEqual(closed, [])
    return true
  }
  assert.equal(second.draw(), false)
  assert.deepEqual(closed, calls)
  assert.equal(pool.borrow(grant(variant)), undefined)
})

test("淘汰时不能重入抢占，撤权后不再开始新解码", async () => {
  for (const reason of ["busy", "abort", "stop"]) {
    const { pool, host, grant, variant } = setup()
    const next = grant(Object.freeze({ ...variant }))
    let calls = 0, nested
    host.decode = key => {
      calls++
      return { ...key, close() {
        nested = pool.borrow(grant())
        if (reason === "abort") next.stop.abort()
        if (reason === "stop") pool.stop()
      } }
    }
    const first = pool.borrow(grant())
    await first.ready
    first.release()
    const other = pool.borrow(next)
    assert.equal(nested, undefined)
    assert.equal(!!other, reason === "busy")
    assert.equal(calls, reason === "busy" ? 2 : 1)
    other?.release()
    pool.stop()
  }
})

test("关停重入不递归，淘汰中撤权不继续移除其他位图", async () => {
  for (const reason of ["stop", "abort"]) {
    const { pool, host, grant } = setup()
    const next = grant(), closed = []
    let closing = false
    host.decode = key => ({ ...key, close() {
      assert(!closing)
      closing = true
      closed.push(key)
      if (reason === "stop") pool.stop()
      else next.stop.abort()
      closing = false
    } })
    for (let i = 0; i < 2; i++) {
      const loan = pool.borrow(grant(Object.freeze({ width: 1, height: 3, cost: 12 })))
      await loan.ready
      loan.release()
    }
    if (reason === "abort") {
      assert.equal(pool.borrow(next), undefined)
      assert.equal(closed.length, 1)
    }
    pool.stop()
    assert.equal(closed.length, 2)
  }
})

test("通知中归还并转借，原等待失效且新借用不重复接收通知", async () => {
  const { pool, host, grant, calls } = setup()
  const owner = grant(), first = pool.borrow(owner)
  let second, checks = 0
  host.current = ticket => {
    if (ticket === owner.grant) {
      second = pool.borrow(grant())
      first.release()
    } else checks++
    return true
  }
  calls[0].finish()
  assert.equal(await first.ready, false)
  assert.equal(await second.ready, true)
  assert.equal(checks, 2) // 新借用仅在取用和交接时各核实一次。
  assert.equal(calls.length, 1)
  second.release()
  pool.stop()
})
