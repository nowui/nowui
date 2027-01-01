import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { extractShow } from "@nowui/compiler"

const tsconfig = fileURLToPath(new URL("../fixtures/tsconfig.json", import.meta.url))

test("首显提取仅接受实际客户端入口，配置与源码诊断均不附带原件", async () => {
  let calls = 0
  for (const [entry, code] of [
    ["missing.tsx", "NUI9002"], ["../src/index.ts", "NUI9002"],
    ["unrelated.ts", "TS2322"], ["main.ts", "NUI1001"],
  ]) {
    const result = await extractShow({ tsconfig, entry }, () => { calls++ })
    assert.equal("source" in result, false)
    const [error] = result.diagnostics
    assert.equal(error.code, code)
    assert.equal(error.span?.file, code === "NUI9002" ? undefined : entry)
  }
  assert.equal(calls, 0)
})
