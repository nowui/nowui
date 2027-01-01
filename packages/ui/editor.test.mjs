import assert from "node:assert/strict"
import test from "node:test"
import { formDraft } from "./form.mjs"
import { pageWindow } from "./pages.mjs"

const caret = { unit: "utf16", anchor: 0, focus: 0, composition: "confirmed" }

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
