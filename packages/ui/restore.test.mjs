import assert from "node:assert/strict"
import test from "node:test"
import { sessionReads as app } from "../app/session-reads.mjs"
import { sessionReads as web } from "../web/session-reads.mjs"
import { formDraft } from "./form.mjs"
import { restoreDraft } from "./restore.mjs"

const partition = Object.freeze({
  application: "a", domain: "b", account: "c", appointment: null,
  record: "d", draft: "e", contract: "f", generation: "g"
})
const fields = Object.freeze({ text: "ordinaryText", enabled: "ordinaryBoolean" })
const manifest = Object.freeze({ partition, revision: 3, fields })
const saved = { partition: { ...partition }, revision: 3, values: { text: "", enabled: false } }
const host = {
  manifest, signal: new AbortController().signal,
  current: approval => approval === manifest,
  read: () => saved
}

test("同一已确认修订可独立恢复到两个窗口，保留空串和否值", async () => {
  const a = await restoreDraft(host)
  const b = await restoreDraft(host)
  assert.deepEqual(a, saved.values)
  assert.deepEqual(b, a)
  assert.notEqual(a, b)
  assert.notEqual(a, saved.values)
  assert(Object.isFrozen(a))
})

for (const [target, sessionReads] of Object.entries({ web, app })) {
  test(`${target} 采用已读草稿前复核原资格和修订，采用后仍等用户提交`, async () => {
    for (const change of ["none", "switch", "renew", "revision", "edit", "replace"]) {
      const session = Object.freeze({ signal: new AbortController().signal })
      const permission = new AbortController()
      const origin = Object.freeze({ ...partition, session, signal: new AbortController().signal })
      const reads = sessionReads(new AbortController().signal, session, () => session)
      let active = origin
      const pane = reads.appointment(origin, () => active)
      const submitted = [], edits = []
      const formHost = {
        signal: AbortSignal.any([session.signal, origin.signal, permission.signal]),
        current: () => active === origin, changed: (...args) => edits.push(args),
        confirm: () => true, validate: () => true,
        dispatch(values, done) { submitted.push(values); done("notSent") }
      }
      const base = { text: "原文", enabled: true }
      let form = formDraft(base, formHost)
      const before = form.watch(Object.keys(fields))
      let revision = manifest.revision
      const current = (ref, owner) => before.current() && owner === active &&
        ref === manifest && ref.revision === revision
      const initial = await pane.restoreDraft({ ...host, signal: permission.signal, current })
      assert.deepEqual(initial, saved.values)

      // 读取已完成，采用前仍可能换代，或编辑后又改回原文。
      if (change === "switch") active = Object.freeze({ ...origin, appointment: "other" })
      if (change === "renew") {
        permission.abort()
        const next = await pane.restoreDraft({ ...host, signal: new AbortController().signal })
        assert.deepEqual(next, initial)
        assert.notEqual(next, initial)
      }
      if (change === "revision") revision++
      if (change === "edit") {
        assert(form.edit("text", "新文"))
        assert(form.edit("text", "原文"))
      }
      if (change === "replace") {
        form.close()
        form = formDraft(base, formHost)
      }
      assert.deepEqual(submitted, [])
      if (current(manifest, origin)) {
        assert.equal(change, "none")
        const original = form
        form = formDraft(initial, formHost)
        original.close()
        assert.deepEqual([edits, submitted], [[], []])
        assert(await form.submit())
        assert.deepEqual(submitted, [saved.values])
        assert(Object.isFrozen(submitted[0]))
      } else {
        assert.notEqual(change, "none")
        assert.equal(form.edit("enabled", false), change !== "renew" && change !== "switch")
      }
      form.close()
    }
  })
}

test("分区、草稿代次、修订和获准字段必须整份匹配", async () => {
  const reject = async patch => assert.equal(await restoreDraft({
    ...host, read: () => ({ ...saved, ...patch })
  }), undefined)
  for (const key of Object.keys(partition)) await reject({ partition: { ...partition, [key]: "other" } })
  for (const revision of [2, 4, undefined]) await reject({ revision })
  for (const values of [{ text: "" }, { text: false, enabled: false },
    { ...saved.values, get extra() { assert.fail() } }]) await reject({ values })
  await reject({ getMetadata: true })
})

test("缺独立许可不读草稿，读取期间换代或撤权不交付", async () => {
  for (const missing of ["signal", "manifest", "current", "read"]) {
    assert.equal(await restoreDraft({ ...host, read: assert.fail, [missing]: undefined }), undefined)
  }
  for (const purpose of ["password", "verificationCode", "credential", undefined]) {
    const approval = Object.freeze({ ...manifest, fields: Object.freeze({ ...fields, text: purpose }) })
    assert.equal(await restoreDraft({ ...host, manifest: approval, current: () => true, read: assert.fail }), undefined)
  }
  assert.equal(await restoreDraft({ ...host, current: () => false, read: assert.fail }), undefined)
  for (const abort of [false, true]) {
    const owner = new AbortController()
    let valid = true
    const waiting = restoreDraft({ ...host, signal: owner.signal, current: () => valid })
    if (abort) owner.abort()
    else valid = false
    assert.equal(await waiting, undefined)
  }
})

test("瞬时只从原安装按六位 UTC 恢复，缺类或换代时整份不交", async () => {
  const raw = "2028-02-29T00:00:00.000001Z"
  // 只检验宿主接线。即使解析成功，也须与原型给出的规范文本逐字一致。
  const owner = new AbortController()
  let revoke = false
  class Value {
    static parse(text) {
      return { ok: true, value: new Value() }
    }
    toString() {
      if (revoke) owner.abort()
      return raw
    }
    compare(other) { return other instanceof Value ? 0 : undefined }
  }
  const approval = Object.freeze({ ...manifest, fields: Object.freeze({ ...fields, at: "ordinaryInstant" }) })
  const source = {
    ...host, manifest: approval, Instant: Value, current: value => value === approval,
    read: () => ({ ...saved, values: { ...saved.values, at: raw } })
  }
  const result = await restoreDraft(source)
  assert(result.at instanceof Value)
  assert.equal(result.at.compare(new Value()), 0)
  assert.equal(result.enabled, false)
  for (const Instant of [undefined, Date]) {
    assert.equal(await restoreDraft({ ...source, Instant, read: assert.fail }), undefined)
  }
  for (const at of [null, new Value(), raw.replace("1Z", "2Z"), raw.replace("Z", "+00:00"), raw.replace("000001", "001")]) {
    assert.equal(await restoreDraft({ ...source, read: () => ({ ...saved, values: { ...saved.values, at } }) }), undefined)
  }
  const waiting = restoreDraft(source)
  source.Instant = class extends Value {}
  assert.equal(await waiting, undefined)
  revoke = true
  assert.equal(await restoreDraft({ ...source, Instant: Value, signal: owner.signal }), undefined)
  assert(owner.signal.aborted)
})
