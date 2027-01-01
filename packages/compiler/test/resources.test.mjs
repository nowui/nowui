import assert from "node:assert/strict"
import test from "node:test"
import { resourceDirectory } from "../dist/resources.js"

const item = { kind: "image", file: "a.svg", sha256: "0".repeat(64), width: 1, height: 1, directional: false }

test("按种类与名称派生本端资源声明，同时保留清单中的原键位置", () => {
  const raw = JSON.stringify({ a: item, b: { ...item, kind: "icon", file: "b.svg" } })
  for (const target of ["web", "app"]) {
    const { entries, expected } = resourceDirectory(raw, target)
    assert.deepEqual([...entries.keys()], ["b", "a"])
    assert.ok(expected.startsWith(`import type { Resource } from "@nowui/${target}"`))
    for (const { entry: { name, span, declaration } } of entries.values()) {
      assert.equal(raw.slice(span.start, span.end), JSON.stringify(name))
      assert.equal(expected.slice(declaration.start, declaration.end), name)
    }
  }
})

test("在读取原件之前拒绝越界路径、缺损摘要和无效尺寸", () => {
  for (const change of [{ file: "../a.svg" }, { file: "/a.svg" }, { file: "a\\b.svg" },
    { sha256: "0" }, { width: 0 }, { height: -1 }]) {
    assert.throws(() => resourceDirectory(JSON.stringify({ a: { ...item, ...change } }), "web"),
      error => error.diagnostic?.span.file === "src/resources/catalog.json")
  }
})

test("同摘要成员分别保留固有尺寸、方向与原值区间", () => {
  const raw = JSON.stringify({
    a: { ...item, width: 16, height: 16, directional: true },
    b: { ...item, width: 16, height: 8 },
  }, null, 2).replace('"width": 16', '"\\u0077idth": 1.6e1')
  const { entries } = resourceDirectory(raw, "app")
  const source = span => raw.slice(span.start, span.end)
  const { entry: a } = entries.get("a")
  const { entry: b } = entries.get("b")
  assert.deepEqual([a.width, a.height, a.directional], [16, 16, true])
  assert.deepEqual([b.width, b.height, b.directional], [16, 8, false])
  assert.deepEqual([a.widthSpan, a.heightSpan, a.directionalSpan].map(source), ["1.6e1", "16", "true"])
  assert.deepEqual([b.widthSpan, b.heightSpan, b.directionalSpan].map(source), ["16", "8", "false"])
  assert.ok(a.directionalSpan.end < b.span.start && b.span.end < b.widthSpan.start)
})
