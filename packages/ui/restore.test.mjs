import assert from "node:assert/strict"
import test from "node:test"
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
