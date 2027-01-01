import { declaration, declarations, loadCatalog } from "./catalog.js"
import { catalog, index, resourceDirectory } from "./resources.js"

type Output = { readonly file: typeof declaration | typeof index, readonly text: string }

/** 从同一应用快照派生声明。read 只在文件不存在时返回 undefined，调用方负责保存结果。 */
export async function deriveClientDeclarations(target: "web" | "app",
  read: (file: string) => Promise<string | undefined>): Promise<readonly Output[]> {
  if (target !== "web" && target !== "app") throw new TypeError("请明确指定 web 或 app")
  const files: Output[] = []
  const messages = await loadCatalog(read)
  if (messages) files.push({ file: declaration, text: declarations(messages, target) })
  const resources = await read(catalog)
  if (resources !== undefined) files.push({ file: index, text: resourceDirectory(resources, target).expected })
  return files
}
