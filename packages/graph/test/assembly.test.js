import assert from "node:assert/strict"
import { test } from "node:test"
import { assembly } from "../dist/assembly.js"

test("应用直接选用公开入口，集合直接导入成员，两端均可经同包重导出", () => {
  const pkg = (id, manifest) => ({ id, name: id, manifest, version: "1" })
  const span = (file, start, end = start + 1) => ({ file, start, end })
  const entry = "src/main.ts"
  const file = name => "../module/" + name + ".ts"
  const edge = (from, to, reexport) => ({
    consumerId: "module", providerId: "module", span: span(file(from), 0),
    target: file(to), specifier: "./" + to + ".js", reexport,
  })
  const data = {
    project: pkg("project", "package.json"), modules: [pkg("module", "../module/package.json")],
    application: { id: "app", span: span(entry, 5, 20) }, sdkVersion: "1", sdkAbi: "1",
    imports: [
      { consumerId: "project", providerId: "module", span: span(entry, 0),
        target: file("exports"), specifier: "module/api", reexport: false },
      edge("exports", "group", true), edge("group", "members", false), edge("members", "root", true),
    ],
    groups: [{ moduleId: "module", name: "ops", span: span(file("group"), 2), selectedAt: span(entry, 8),
      members: [{ id: "id", name: "op", span: span(file("group"), 4), declaration: span(file("root"), 2) }] }],
  }
  const read = d => assembly(d, () => {})
  assert.equal(read(data).members.size, 1)
  for (const change of [
    rows => rows[0].specifier = "module/service",
    rows => rows[0].reexport = true,
    rows => rows.push({ ...rows[0], specifier: "module/service" }),
    rows => rows[1].reexport = false,
    rows => rows[2].reexport = true,
    rows => rows[2].specifier = "./other.js",
    rows => rows[2].span = span(file("group"), 5),
    rows => rows.pop(),
  ]) {
    const copy = structuredClone(data)
    change(copy.imports)
    assert.throws(() => read(copy), /导入/)
    copy.groups[0].selectedAt = null
    assert.equal(read(copy).members.size, 1)
  }
})
