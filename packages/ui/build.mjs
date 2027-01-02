import { createHash } from "node:crypto"
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { algorithm } from "./theme.mjs"

const { name } = JSON.parse(readFileSync("package.json", "utf8"))

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function buildSdk() {
  for (const file of ["index.d.ts", "jsx-runtime.d.ts", "time.d.ts", "number.d.ts"]) {
    copyFileSync(new URL(`./types/${file}`, import.meta.url), `dist/${file}`)
  }
  const local = name === "@nowui/web" ? ["table.d.ts", "tree.d.ts"] : ["index-list.d.ts"]
  for (const file of local) {
    appendFileSync("dist/index.d.ts", "\n" + readFileSync(file, "utf8"))
  }
  const theme = {
    target: name.slice("@nowui/".length),
    algorithm,
    source: digest(new URL("./theme.mjs", import.meta.url)),
    types: digest("dist/index.d.ts")
  }
  writeFileSync("dist/theme.json", JSON.stringify(theme) + "\n")
}

mkdirSync("dist", { recursive: true })
if (name === "@nowui/compiler") {
  copyFileSync(new URL("./theme.mjs", import.meta.url), "dist/theme.mjs")
} else if (name === "@nowui/web" || name === "@nowui/app") {
  buildSdk()
} else {
  throw new Error("未知的组件声明使用方")
}
copyFileSync(new URL("./field-slots.txt", import.meta.url), "dist/field-slots.txt")
