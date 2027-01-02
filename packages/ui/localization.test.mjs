import assert from "node:assert/strict"
import test from "node:test"
import { windowLanguage } from "./localization.mjs"

const source = {
  locales: ["en", "zh-CN", "ar"],
  fallback: ["en", "zh-CN"],
  catalogs: new Map([
    ["en", { label: "Label", total: { one: "{count} item", other: "{count} items" } }],
    ["zh-CN", { label: "标签", total: { other: "{count} 项" } }],
    ["ar", { total: Object.fromEntries(["zero", "one", "two", "few", "many", "other"]
      .map(name => [name, name + " {count}"])) }]
  ])
}

test("窗口先精确匹配，再按声明顺序匹配语言与文字体系，未匹配用明示首项", () => {
  const first = windowLanguage(source, "zh-SG")
  assert.equal(first.locale, "zh-CN")
  assert.equal(first.direction, "ltr")
  assert.equal(windowLanguage(source, "zh-Hant").locale, "en")
  assert.equal(windowLanguage(source, "de").locale, "en")
  const locales = ["en-US", "en-GB"]
  const catalogs = new Map(locales.map(name => [name, { label: name }]))
  const ordered = { locales, catalogs, fallback: locales }
  assert.equal(windowLanguage(ordered, "en-GB").locale, "en-GB")
  assert.equal(windowLanguage(ordered, "en-AU").locale, "en-US")
  assert.equal(windowLanguage({ ...ordered, fallback: ["en-GB", "en-US"] }, "en-AU").locale, "en-GB")
  const second = windowLanguage(source, "ar")
  assert.equal(second.direction, "rtl")
  assert.throws(() => second.format("label"))
  assert.equal(first.format("label"), "标签")
  assert.equal(first.format("total", { count: 0 }), "0 项")
})

test("按实际类别取完整分支，遗漏时不借用其他分支", () => {
  const english = windowLanguage(source, "en")
  assert.equal(english.format("total", { count: 1 }), "1 item")
  assert.equal(english.format("total", { count: 2 }), "2 items")
  const arabic = windowLanguage(source, "ar")
  assert.deepEqual([0, 1, 2, 3, 11, 100].map(count => arabic.format("total", { count }).split(" ")[0]),
    ["zero", "one", "two", "few", "many", "other"])
  const missing = windowLanguage({ ...source, catalogs: new Map([
    ["en", { total: { other: "{count} items" } }]
  ]) }, "en")
  assert.throws(() => missing.format("total", { count: 1 }))
})

test("只接受已选键和精确实参，拒绝隐式类型转换", () => {
  const { format } = windowLanguage(source, "en")
  for (const key of ["", "constructor", "prototype", "__proto__", "toString"]) {
    assert.throws(() => format(key))
  }
  assert.throws(() => format("label", {}))
  assert.throws(() => format("total"))
  for (const params of [{}, { count: null }, { count: "1" }, { count: 1.5 },
    { count: Number.MAX_SAFE_INTEGER + 1 }, { count: 1, extra: true }]) {
    assert.throws(() => format("total", params))
  }
})

test("无参消息须含有效正文，保留原译文中的空白", () => {
  const translated = label => windowLanguage({
    ...source, catalogs: new Map([["en", { label }]])
  }, "en").format("label")
  for (const label of ["\u0085", "\ufeff\u0085\u3000"]) assert.throws(() => translated(label), TypeError)
  const original = "\u0085Open\ufeff"
  assert.equal(translated(original), original)
})
