import assert from "node:assert/strict"
import test from "node:test"
import { deriveClientDeclarations } from "../dist/index.js"

const languages = "src/localization/catalog.json"
const first = "src/localization/en/messages.json"
const second = "src/localization/zh/messages.json"
const resources = "src/resources/catalog.json"
const item = { kind: "icon", file: "a.svg", sha256: "0".repeat(64), width: 1, height: 1, directional: false }
const texts = {
  [languages]: '{"locales":["en","zh"],"fallback":["en"]}',
  [first]: '{"a":"A"}',
  [second]: '{"a":"甲"}',
  [resources]: JSON.stringify({ a: item }),
}

test("按明确目标从同一目录快照派生两份声明，只读取清单和选用的语言", async () => {
  for (const target of ["web", "app"]) {
    const reads = []
    const files = await deriveClientDeclarations(target, async path => {
      reads.push(path)
      return texts[path]
    })
    assert.deepEqual(reads, [languages, first, second, resources])
    assert.deepEqual(files.map(x => x.file), ["src/localization/messages.d.ts", "src/resources/index.d.ts"])
    for (const file of files) assert.ok(file.text.includes(`from "@nowui/${target}"`))
    assert.match(files[0].text, /readonly a: Message<"a", void>/)
    assert.match(files[1].text, /readonly a: Resource<"icon", "a">/)
  }
  assert.deepEqual(await deriveClientDeclarations("app", async () => undefined), [])
  await assert.rejects(deriveClientDeclarations("other", async () => assert.fail()), TypeError)
})

test("首语言缺键、重复键和未知资源属性保留原位置，读取异常不视作未配置", async () => {
  for (const [path, value, key] of [
    [first, "{}", "{}"],
    [languages, '{"locales":[],"locales":[]}', '"locales"'],
    [resources, '{"a":{},"a":{}}', '"a"'],
    [resources, JSON.stringify({ a: { ...item, extra: true } }), '"extra"'],
  ]) {
    await assert.rejects(deriveClientDeclarations("web", async file => file === path ? value : texts[file]), error => {
      const { span } = error.diagnostic
      assert.equal(span.file, path)
      assert.equal(span.start, value.lastIndexOf(key))
      assert.equal(value.slice(span.start, span.end), key)
      return true
    })
  }
  const seen = []
  await assert.rejects(deriveClientDeclarations("app", async file => {
    seen.push(file)
    return '{"locales":["../a"],"fallback":["../a"]}'
  }), /语言标签/)
  assert.deepEqual(seen, [languages])
  const failure = new Error()
  await assert.rejects(deriveClientDeclarations("web", async () => { throw failure }), error => error === failure)
})
