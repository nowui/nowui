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
