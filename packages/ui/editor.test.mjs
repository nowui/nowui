import assert from "node:assert/strict"
import test from "node:test"
import { formDraft } from "./form.mjs"
import { pageWindow } from "./pages.mjs"

const caret = { unit: "utf16", anchor: 0, focus: 0, composition: "confirmed" }

test("核组字资格时选区已移动，旧事件不能占用组字或替换新快照", () => {
  const display = new AbortController().signal
  let check = 0
  const draft = formDraft({ text: "1." }, {
    signal: display, changed: assert.fail,
    current() {
      if (check && --check === 0) assert(input.update(start, moved))
      return true
    }
  })
  const input = draft.editor("text", display, caret)
  const start = input.current()
  const moved = { ...start, anchor: 2, focus: 2 }
  const mark = { ...caret, text: "n1.", composition: "composing" }
  check = 2
  assert(!input.update(start, mark))
  assert.deepEqual(input.current(), moved)
  assert(input.canReparent())
  assert(input.update(input.current(), mark))
  draft.close()
})

test("核原编辑器或读取首次选区期间已重绑，旧调用不覆盖新实例", () => {
  for (const checking of [true, false]) {
    const old = new AbortController()
    const display = new AbortController().signal
    let check = 0, latest
    const draft = formDraft({ text: "1." }, {
      signal: display, changed: assert.fail,
      current() {
        if (check && --check === 0) replace()
        return true
      }
    })
    function replace() {
      if (checking) old.abort()
      latest = draft.editor("text", display, { ...caret, anchor: 2, focus: 2 })
    }
    if (checking) {
      assert(draft.editor("text", old.signal, caret))
      check = 2
    }
    const initial = checking ? caret : { ...caret, get focus() { replace(); return 0 } }
    assert.equal(draft.editor("text", old.signal, initial), undefined)
    assert.equal(latest.current().focus, 2)
    draft.close()
  }
})

function setup(confirm = () => true) {
  const window = pageWindow(assert.fail)
  const page = window.mount({})
  window.show(window.current(), page)
  const edits = [], calls = []
  const draft = formDraft({ text: "", flag: false }, {
    signal: page, current: () => true, confirm, validate: () => true,
    changed: (_, text) => edits.push(text),
    dispatch: ({ text }, finish) => { calls.push(text); finish("settled") }
  })
  const bind = () => draft.editor("text", window.current().display, caret)
  return { window, page, draft, bind, edits, calls }
}

test("读取事件期间回填同一字段，旧文字和选区都不能覆盖新修订", () => {
  const { draft, bind, edits } = setup()
  const input = bind(), before = input.current()
  const pending = draft.watch(["text"])
  const event = {
    ...caret,
    get text() {
      assert(pending.fill("text", "新"))
      return "旧"
    }
  }
  assert.equal(input.update(before, event), false)
  assert.equal(input.current(), undefined)
  assert.deepEqual(bind().current(), { ...caret, text: "新" })
  assert.deepEqual(edits, [])
})

test("保留定向选区和原文，独立选区与同值回声不产生变更", () => {
  const { draft, bind, edits } = setup()
  const editor = bind()
  const text = "中e\u0301😀文אב😀ت"
  const first = editor.current()
  assert(editor.update(first, { ...caret, text, anchor: 10, focus: 1 }))
  const selected = editor.current()
  assert.deepEqual([selected.anchor, selected.focus], [10, 1])
  assert(!editor.update(first, { ...caret, text: "旧" }))
  for (const anchor of [-1, 4, 9, 12, 1.5]) assert(!editor.update(selected, { ...selected, anchor }))
  assert(!editor.update(selected, { ...selected, unit: "bytes" }))
  assert(!editor.update(selected, { ...selected, focus: 4 }))
  assert(!editor.update(selected, { ...caret, text: "\ud800" }))
  const watched = draft.watch(["text"])
  assert(editor.update(selected, { ...selected, focus: 3 }))
  const moved = editor.current()
  assert(watched.fill("text", text))
  assert.equal(editor.current(), moved)
  assert.deepEqual(edits, [text])
  assert(watched.fill("text", "1."))
  assert(!editor.update(moved, selected))
  const decimal = bind()
  assert(decimal.canReparent())
  assert.equal(decimal.current().text, "1.")
})

test("组字和状态未知时保留原宿主，选词回车不能跟随确认提交", async () => {
  const { draft, bind, edits, calls } = setup()
  const editor = bind()
  assert.equal(bind(), undefined)
  for (const composition of ["unknown", "composing"]) {
    assert(editor.update(editor.current(), { ...caret, text: "zh", composition }))
    assert(!editor.canReparent())
    assert(!await editor.enter(editor.current(), false))
    assert(!await draft.submit())
  }
  assert.deepEqual(edits, [])
  const selecting = editor.current()
  assert(editor.update(selecting, { ...caret, text: "中" }))
  assert(editor.canReparent())
  assert.deepEqual(edits, ["中"])
  assert(!await editor.enter(selecting, false))
  assert(!await editor.enter(editor.current(), true))
  assert(!await editor.enter(editor.current()))
  assert.deepEqual(calls, [])
  assert(await editor.enter(editor.current(), false))
  assert.deepEqual(calls, ["中"])
})

test("切页取消临时组字和未完成的回车确认，原实例再展示不接受旧事件", async () => {
  const gate = Promise.withResolvers()
  const { window, page, bind, calls } = setup(() => gate.promise)
  const other = window.mount({})
  const showAgain = () => {
    window.show(window.current(), other)
    window.show(window.current(), page)
  }
  const first = bind()
  assert(first.update(first.current(), { ...caret, text: "临时", composition: "composing" }))
  const pending = first.current()
  showAgain()
  assert(!first.update(pending, { ...caret, text: "迟到" }))
  const second = bind()
  assert.equal(second.current().text, "")
  const pendingSubmit = second.enter(second.current(), false)
  showAgain()
  assert(!await pendingSubmit)
  gate.resolve(true)
  assert.deepEqual(calls, [])
  assert.equal(second.current(), undefined)
  window.stop()
})

test("宿主复核资格时同步切页，旧编辑器不能提交或占住新展示的组字", async () => {
  const window = pageWindow(assert.fail)
  const page = window.mount({})
  const other = window.mount({})
  let untilHide = 0, sent = 0
  const draft = formDraft({ text: "" }, {
    signal: page,
    changed: assert.fail,
    current() {
      if (untilHide > 0 && --untilHide === 0) window.show(window.current(), other)
      return true
    },
    confirm: () => true,
    validate() { untilHide = 1; return true },
    dispatch() { sent++ }
  })
  function bind() {
    untilHide = 0
    window.show(window.current(), page)
    return draft.editor("text", window.current().display, caret)
  }
  const first = bind()
  assert(!await first.enter(first.current(), false))
  assert.equal(sent, 0)

  const second = bind()
  const snapshot = second.current()
  untilHide = 1
  assert.equal(second.current(), undefined)
  const third = bind()
  const before = third.current()
  // 旧快照先失效。新事件先核原快照，再核组字资格，后一次切页。
  assert(!second.update(snapshot, before))
  untilHide = 2
  assert(!third.update(before, { ...caret, text: "临时", composition: "composing" }))
  const fourth = bind()
  assert(fourth.update(fourth.current(), { ...caret, text: "临时", composition: "composing" }))
  const selecting = fourth.current()
  untilHide = 2
  assert(!fourth.update(selecting, { ...caret, text: "确认" }))
  assert.equal(bind().current().text, "")
  window.stop()
})

test("核权时同字段回填或重绑，旧事件不能覆盖新值或代它提交", async () => {
  let duringCheck
  const display = new AbortController().signal
  const draft = formDraft({ text: "" }, {
    signal: display,
    current() {
      const run = duringCheck
      duringCheck = undefined
      run?.()
      return true
    },
    changed: assert.fail, confirm: assert.fail
  })
  const bind = () => draft.editor("text", display, caret)
  const first = bind()
  const before = first.current()
  const fill = draft.watch(["text"])
  duringCheck = () => assert(fill.fill("text", "新值"))
  assert(!await first.enter(before, false))
  const second = bind()
  assert.equal(second.current().text, "新值")
  assert(second.update(second.current(), { ...caret, text: "拼", composition: "composing" }))
  const composing = second.current()
  let replacement
  duringCheck = () => { duringCheck = () => { replacement = bind() } }
  assert(!second.update(composing, { ...caret, text: "旧值" }))
  assert.equal(replacement.current().text, "新值")
})

test("变更通知中改回同一文字，保留已发变更并丢弃旧选区", () => {
  const display = new AbortController().signal
  const edits = []
  const draft = formDraft({ text: "" }, {
    signal: display, current: () => true,
    changed(name, value) {
      edits.push(value)
      for (const text of ["", value]) assert(draft.watch([name]).fill(name, text))
    }
  })
  const bind = () => draft.editor("text", display, caret)
  const first = bind()
  assert(!first.update(first.current(), { ...caret, text: "文", anchor: 1, focus: 1 }))
  assert.deepEqual(edits, ["文"])
  assert.equal(first.current(), undefined)
  assert.deepEqual(bind().current(), { ...caret, text: "文" })
})
