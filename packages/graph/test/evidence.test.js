import assert from "node:assert/strict"
import { test } from "node:test"
import { checkReportKeys } from "../dist/evidence.js"

test("报告中的字段身份不能重复，换序、同值和转义均不能消除冲突", () => {
  for (const fields of [
    '"id":"a","id":"b"', '"id":"b","id":"a"', '"id":"a","id":"a"', '"id":"a","\\u0069d" \t: "b"',
  ]) {
    const line = '{"models":[{"fields":{' + fields + '}}]}'
    assert.throws(() => checkReportKeys(line), /核验报告同一对象内有重复键/)
  }
  assert.throws(() => checkReportKeys('{"fields":{},"fields":{}}'), /重复键/)
  assert.throws(() => checkReportKeys('{"collectionVersion":{"modelId":"a","modelId":"b"}}'), /重复键/)
})

test("不同对象独立核对，字符串里的括号与引号不改变字段归属", () => {
  const line = JSON.stringify({
    models: [{ fields: { a: '}"a":{' } }, { fields: { b: "\\" } }],
    collectionVersion: { modelId: "a", save: { operationId: "b" } },
  })
  assert.doesNotThrow(() => checkReportKeys(line))
})
