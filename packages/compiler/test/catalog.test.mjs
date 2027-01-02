import assert from "node:assert/strict"
import test from "node:test"
import { declarations, loadCatalog, manifest } from "../dist/catalog.js"

const config = '{"locales":["en","zh-CN"],"fallback":["zh-CN","en"]}'
const english = '{"a":"A","b":{"one":"{count}","other":"{count}"}}'
const chinese = '{"a":"甲","b":{"other":"{count}"}}'

function load(en = english, zh = chinese) {
  return loadCatalog(async file => file === manifest ? config : file.includes("/en/") ? en : zh)
}

test("每种语言独立核实基数复数规则，按原目录派生对应端的消息声明", async () => {
  const catalog = await load()
  assert.deepEqual(catalog.locales, ["en", "zh-CN"])
  assert.deepEqual(catalog.fallback, ["zh-CN", "en"])
  for (const target of ["app", "web"]) {
    assert.equal(declarations(catalog, target), `import type { Message } from "@nowui/${target}"
export declare const messages: {
  readonly a: Message<"a", void>
  readonly b: Message<"b", Readonly<{ count: number }>>
}
`)
  }
  await assert.rejects(load(english.replace('"one":"{count}",', "")), /复数分支/)
  await assert.rejects(load(english, chinese.replace("{count}", "{n}")), /count/)
  await assert.rejects(load(english, chinese.replace('"a":"甲",', "")), /缺少消息/)
  await assert.rejects(load(english, chinese.replace("甲", " ")), /译文/)
})

test("无参译文与复数分支在原键拒绝纯空白，有正文时保留原值", async () => {
  for (const [value, key] of [["甲", "a"], ["{count}", "other"]]) {
    const blank = chinese.replace(value, "\\u0085")
    await assert.rejects(load(english, blank), error => {
      const { span, message } = error.diagnostic
      assert.match(message, /译文不能为空/)
      assert.equal(blank.slice(span.start, span.end), JSON.stringify(key))
      return true
    })
  }
  const mixed = chinese.replace("甲", "\\u0085界").replace("{count}", "{count}\\u0085")
  const table = (await load(english, mixed)).catalogs.get("zh-CN")
  assert.equal(table.a, "\u0085界")
  assert.equal(table.b.other, "{count}\u0085")
})

test("同一对象转义前后同名的键定位到两处 UTF-16 原文", async () => {
  const text = String.raw`{"a":"😀","b":{"other":"{count}","\u006fther":"{count}"}}`
  await assert.rejects(load(english, text), error => {
    const { span, related } = error.diagnostic
    assert.equal(span.file, "src/localization/zh-CN/messages.json")
    assert.equal(text.slice(span.start, span.end), String.raw`"\u006fther"`)
    assert.equal(text.slice(related[0].span.start, related[0].span.end), '"other"')
    return true
  })
})
