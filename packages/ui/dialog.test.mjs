import assert from "node:assert/strict"
import test from "node:test"
import { dialogWindow } from "./dialog.mjs"

function fixture() {
  const targets = new Map()
  function install(key) {
    const target = { key, allowed: true, location: "mounted" }
    targets.set(key, target)
    return target
  }
  const source = install("source")
  const entry = install("entry")
  const focused = []
  const host = {
    current: target => targets.get(target.key) === target && target.allowed,
    location: target => target.location,
    entry: () => entry,
    focus(target, signal, ready) {
      if (signal.aborted || !ready()) return false
      focused.push(target)
      return true
    }
  }
  return { install, source, entry, host, focused, window: dialogWindow(host) }
}

test("同一窗口重复开闭，先取得决定权，回调重入和旧事件均不重复交付", async () => {
  const { window, source, focused } = fixture()
  const decisions = []
  assert.equal(window.open(source, {}), undefined)
  const first = window.open(source, {
    onConfirm() {
      decisions.push("confirm")
      assert(!first.cancel())
    },
    onCancel() { decisions.push("cancel") }
  })
  assert(first.confirm())
  assert(!first.confirm())
  assert.equal(window.open(source, { onCancel() {} }), undefined)
  assert.deepEqual(focused, [])
  assert.equal(await first.closed(), "trigger")
  const second = window.open(source, { onCancel() { decisions.push("cancel") } })
  assert.equal(await first.closed(), "stale")
  assert(!second.confirm())
  assert(second.cancel())
  assert(!second.cancel())
  assert.equal(await second.closed(), "trigger")
  assert.deepEqual(decisions, ["confirm", "cancel"])
  assert.deepEqual(focused, [source, source])
})

test("窗口关停和同键重建不转交旧决定，另一个窗口独立", async () => {
  const a = fixture()
  const b = fixture()
  const first = a.window.open(a.source, { onCancel: assert.fail })
  const other = b.window.open(b.source, { onCancel() {} })
  const next = a.install("source")
  assert(!first.cancel())
  assert.equal(await first.closed(), "stale")
  const reopened = a.window.open(next, { onConfirm: assert.fail })
  a.window.stop()
  assert(!reopened.confirm())
  assert.equal(await reopened.closed(), "stale")
  assert.equal(a.window.open(next, { onCancel() {} }), undefined)
  assert(other.cancel())
  assert.equal(await other.closed(), "trigger")
  assert.deepEqual(a.focused, [])
})

test("核权中重入不能重复打开或决定，关窗后不再交付", () => {
  for (const phase of ["open", "decide", "stopOpen", "stopDecide"]) {
    const { window, source, host } = fixture()
    const actions = []
    const open = () => window.open(source, {
      onConfirm: () => actions.push("confirm"), onCancel: () => actions.push("cancel")
    })
    let during
    host.current = () => {
      const run = during
      during = undefined
      run?.()
      return true
    }
    if (phase === "open") during = () => assert(!open())
    if (phase === "stopOpen") during = window.stop
    const dialog = open()
    if (phase === "stopOpen") {
      assert.equal(dialog, undefined)
      continue
    }
    if (phase === "decide") during = () => assert(!dialog.cancel())
    if (phase === "stopDecide") during = window.stop
    assert.equal(dialog.confirm(), phase !== "stopDecide")
    assert.deepEqual(actions, phase === "stopDecide" ? [] : ["confirm"])
  }
})

test("定位或复核时焦点已转移，不再挂载、聚焦或确认原请求", async () => {
  for (const phase of ["mount", "focus", "after"]) {
    const { window, source, host } = fixture()
    const dialog = window.open(source, { onCancel: assert.fail })
    const calls = []
    host.mount = () => { calls.push("mount"); return false }
    host.location = () => {
      if (phase !== "after") window.focusChanged()
      return phase === "mount" ? "offscreen" : "mounted"
    }
    host.focus = () => {
      calls.push("focus")
      host.current = () => { window.focusChanged(); return true }
      return true
    }
    assert.equal(await dialog.closed(), "stale")
    assert.deepEqual(calls, phase === "after" ? ["focus"] : [])
  }
})

test("定位中撤权或同键重建，执行前不聚焦，执行后不冒认恢复", async () => {
  for (const viaEntry of [false, true]) {
    for (const after of [false, true]) {
      const { window, host, source, entry, install, focused } = fixture()
      if (viaEntry) source.location = "unloaded"
      const focus = host.focus
      host.focus = (target, signal, ready) => {
        function change() {
          if (viaEntry) host.entry = () => { install(entry.key); return entry }
          else host.location = () => { source.allowed = false; return "mounted" }
        }
        if (!after) change()
        const result = focus(target, signal, ready)
        if (after) change()
        return result
      }
      const dialog = window.open(source, { onCancel: assert.fail })
      assert.equal(await dialog.closed(), "stale")
      assert.equal(focused.length, Number(after))
    }
  }
})

test("定位离屏入口时原触发者失效，不再派发挂载", async () => {
  const { window, host, source, entry } = fixture()
  source.location = "unloaded"
  entry.location = "offscreen"
  host.location = target => {
    if (target === entry) source.allowed = false
    return target.location
  }
  let mounts = 0
  host.mount = () => { mounts++; return false }
  assert.equal(await window.open(source, { onConfirm: assert.fail }).closed(), "stale")
  assert.equal(mounts, 0)
})

test("先挂载再聚焦，等待中重新核授权、触发者和焦点请求", async () => {
  for (const reason of ["mounted", "changed", "revoked", "replaced", "another", "stopped"]) {
    const { window, host, source, install, focused } = fixture()
    source.location = "offscreen"
    const gate = Promise.withResolvers()
    host.mount = async target => {
      await gate.promise
      target.location = "mounted"
      return true
    }
    const result = window.open(source, { onCancel: assert.fail }).closed()
    assert.deepEqual(focused, [])
    if (reason === "changed") window.focusChanged()
    if (reason === "revoked") source.allowed = false
    if (reason === "replaced") install(source.key)
    if (reason === "another") window.open(source, { onCancel() {} })
    if (reason === "stopped") window.stop()
    gate.resolve()
    assert.equal(await result, reason === "mounted" ? "trigger" : "stale")
    assert.equal(focused.length, Number(reason === "mounted"))
  }
})

test("未加载回集合入口，平台未确认不可报告成功", async () => {
  const { window, host, source, entry, focused } = fixture()
  source.location = "unloaded"
  const actions = { onCancel: assert.fail }
  assert.equal(await window.open(source, actions).closed(), "entry")
  assert.deepEqual(focused, [entry])
  host.focus = () => false
  assert.equal(await window.open(source, actions).closed(), "unavailable")
  const gate = Promise.withResolvers()
  host.focus = async (target, signal, ready) => {
    await gate.promise
    assert(!ready())
    return true
  }
  const dialog = window.open(source, actions)
  const result = dialog.closed()
  assert.equal(await dialog.closed(), "stale")
  window.focusChanged()
  gate.resolve()
  assert.equal(await result, "stale")
  const next = window.open(source, { onConfirm: window.focusChanged })
  assert(next.confirm())
  assert.equal(await next.closed(), "stale")
})

test("平台未完成时关停立即失效，旧适配器不能恢复焦点", async () => {
  const { window, host, source } = fixture()
  const gate = Promise.withResolvers()
  let pending
  host.focus = (target, signal, ready) => {
    pending = { signal, ready }
    return gate.promise
  }
  const result = window.open(source, { onCancel: assert.fail }).closed()
  window.stop()
  assert(pending.signal.aborted)
  assert(!pending.ready())
  assert.equal(await result, "stale")
  gate.resolve(true)
})
