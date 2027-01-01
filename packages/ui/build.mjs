import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { algorithm } from "./theme.mjs"

const { name } = JSON.parse(readFileSync("package.json", "utf8"))
if (name !== "@nowui/web" && name !== "@nowui/app") throw new Error("未知端包")

mkdirSync("dist", { recursive: true })
for (const file of ["index.d.ts", "jsx-runtime.d.ts"]) {
  copyFileSync(new URL(`./types/${file}`, import.meta.url), `dist/${file}`)
}

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

const theme = {
  target: name.slice("@nowui/".length),
  algorithm,
  source: digest(new URL("./theme.mjs", import.meta.url)),
  types: digest("dist/index.d.ts")
}
writeFileSync("dist/theme.json", JSON.stringify(theme) + "\n")
