import { copyFileSync, mkdirSync } from "node:fs"

mkdirSync("dist", { recursive: true })
for (const name of ["index.d.ts", "jsx-runtime.d.ts"]) {
  copyFileSync(new URL(`./types/${name}`, import.meta.url), `dist/${name}`)
}
