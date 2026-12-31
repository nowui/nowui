import { readFileSync } from "node:fs"

const metadata = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
if (metadata.name !== "@nowui/compiler" || typeof metadata.version !== "string") {
  throw new Error("编译器安装清单无效")
}
export const compilerVersion: string = metadata.version
