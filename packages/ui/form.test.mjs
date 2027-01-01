import assert from "node:assert/strict"
import test from "node:test"
import { formDraft } from "./form.mjs"

function setup(overrides = {}) {
  const edits = [], calls = []
  const draft = formDraft({ text: "", enabled: false }, {
    signal: new AbortController().signal,
    current: () => true,
    confirm: () => true,
    validate: () => true,
    changed: (name, value) => edits.push([name, value]),
    dispatch: (values, finish) => calls.push({ values, finish }),
    ...overrides
  })
  return { draft, edits, calls }
}

test("组字期间不提交，确认只交一次用户变更，回填不冒充用户输入", async () => {
  const { draft, edits, calls } = setup()
  const end = draft.compose("text")
  const prior = draft.watch(["text"])
  assert(!prior.fill("text", "旧"))
  assert(!await draft.submit())
  assert(end(" 新 "))
  assert(!end("迟到"))
  assert(!prior.current())
  const cancel = draft.compose("text")
  const during = draft.watch(["text"])
  assert(cancel())
  assert(!during.current())
  assert(draft.watch(["enabled"]).fill("enabled", true))
  assert.deepEqual(edits, [["text", " 新 "]])
  assert(await draft.submit())
  assert.deepEqual(calls[0].values, { text: " 新 ", enabled: true })
})

test("从确认编辑器开始互斥，等待期间改回原值也拒收旧校验", async () => {
  const entered = Promise.withResolvers(), checked = Promise.withResolvers()
  const { draft, calls } = setup({
    validate() { entered.resolve(); return checked.promise }
  })
  const text = draft.watch(["text"])
  const both = draft.watch(["text", "enabled"])
  const first = draft.submit()
  assert(!await draft.submit())
  await entered.promise
  draft.edit("enabled", true)
  draft.edit("enabled", false)
  checked.resolve(true)
  assert(!await first)
  assert(text.current() && !both.current())
  assert(!both.fill("enabled", true))
  assert.equal(calls.length, 0)
  assert(await draft.submit())
  assert.deepEqual(calls[0].values, { text: "", enabled: false })
})

test("已交宿主后须按原意图明确结算，原快照和后改值互不覆盖", async () => {
  const { draft, calls } = setup()
  assert(await draft.submit())
  const first = calls[0]
  assert(Object.isFrozen(first.values))
  draft.edit("text", "1.")
  assert.equal(first.values.text, "")
  assert(!first.finish("unknown"))
  assert(!await draft.submit())
  assert(first.finish("settled"))
  assert(await draft.submit())
  assert.equal(calls[1].values.text, "1.")
  assert(!first.finish("settled"))
  assert(!await draft.submit())
  assert(calls[1].finish("notSent"))
})

test("结束旧实例立即结算校验等待，独立实例不受影响", async () => {
  const entered = Promise.withResolvers(), checked = Promise.withResolvers()
  const { draft, calls } = setup({
    validate() { entered.resolve(); return checked.promise }
  })
  const pending = draft.submit()
  await entered.promise
  draft.close()
  assert(!await pending)
  assert(await setup().draft.submit())
  checked.resolve(true)
  assert(!draft.edit("text", "迟到"))
  assert.equal(calls.length, 0)
})

test("原代失效后不交付迟到结果，已发意图仍可独立结算", async () => {
  const owner = new AbortController()
  const delivery = Promise.withResolvers(), started = Promise.withResolvers()
  const { draft } = setup({
    signal: owner.signal,
    dispatch(values, finish) { started.resolve(finish); return delivery.promise }
  })
  const pending = draft.submit()
  const finish = await started.promise
  owner.abort()
  assert(!await pending)
  delivery.resolve()
  assert(finish("settled"))
  assert(!await draft.submit())
})
