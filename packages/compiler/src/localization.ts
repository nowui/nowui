import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import * as ts from "typescript/ast"
import type { Project } from "typescript/async"
import { literal } from "./api/syntax.js"
import { ApiError, check, location } from "./api/source.js"
import { declaration, declarations, readCatalog, manifest } from "./catalog.js"
import type { LocalizationFacts, SourceSpan } from "./facts.js"
import { original } from "./pages.js"

export type CatalogEdits = ReadonlyMap<string, string | null>

export function catalogFile(file: string) {
  return file === declaration || file === manifest || /^src\/localization\/[A-Za-z0-9-]+\/messages\.json$/.test(file)
}

async function contents(root: string, file: string, edits?: CatalogEdits) {
  if (edits?.has(file)) return edits.get(file) ?? undefined
  try {
    return new TextDecoder("utf8", { fatal: true }).decode(await readFile(resolve(root, file)))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw new ApiError({ file, start: 0, end: 0 }, "无法读取 UTF-8 消息目录文件")
  }
}

async function checkCall(project: Project, call: ts.CallExpression, source: ts.SourceFile) {
  const [key, params] = call.arguments
  check(!call.questionDotToken && !call.typeArguments && key && ts.isPropertyAccessExpression(key) &&
    !key.questionDotToken && ts.isIdentifier(key.expression) && ts.isIdentifier(key.name),
    key ?? call, "请直接引用本应用消息目录中的键")
  const messages = await original(project, key.expression)
  check(messages && ts.isVariableDeclaration(messages) && messages.getSourceFile() === source,
    key.expression, "消息键必须来自本应用派生的 messages 声明")
  const property = await project.checker.getSymbolAtLocation(key.name)
  const field = await property?.valueDeclaration?.resolve()
  check(field && field.kind === ts.SyntaxKind.PropertySignature && field.getSourceFile() === source, key, "无法定位消息键的原声明")
  const site = { name: key.name.text, span: location(call), calleeSpan: location(call.expression), keySpan: location(key) }
  if (!params) return site
  check(call.arguments.length === 2 && ts.isObjectLiteralExpression(params) && params.properties.length === 1,
    params, "请直接声明消息参数")
  const count = params.properties[0]!
  check((ts.isPropertyAssignment(count) || ts.isShorthandPropertyAssignment(count)) &&
    ts.isIdentifier(count.name) && count.name.text === "count", count, "复数消息须直接提供 count")
  if (ts.isPropertyAssignment(count)) {
    const value = count.initializer
    if (ts.isNumericLiteral(value) || ts.isPrefixUnaryExpression(value) &&
      value.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(value.operand)) literal(value)
  }
  return { ...site, argumentSpan: location(params),
    countSpan: location(ts.isPropertyAssignment(count) ? count.initializer : count.name) }
}

// 目录不属于 TS 程序。保留本次实际读入的原文，在交付来源之前核实其间没有被替换。
export async function checkLocalization(project: Project, root: string, target: "web" | "app",
  calls: readonly ts.CallExpression[], edits?: CatalogEdits) {
  const inputs = new Map<string, string | undefined>()
  async function read(file: string) {
    const text = await contents(root, file, edits)
    inputs.set(file, text)
    return text
  }
  const source = await project.program.getSourceFile(resolve(root, declaration))
  const uses = []
  for (const call of calls) {
    check(source, call, "请使用本应用的消息声明")
    uses.push(await checkCall(project, call, source))
  }
  const loaded = await readCatalog(read, uses)
  let localization: LocalizationFacts | undefined
  if (loaded) {
    const positions = new Map<string, SourceSpan>()
    const expected = declarations(loaded.catalog, target, positions)
    const text = await read(declaration)
    if (text !== expected || (source && source.text !== expected)) {
      throw new ApiError({ file: declaration, start: 0, end: source?.text.length ?? text?.length ?? 0 },
        "消息声明与本版目录不一致", "请从同一份目录重新派生本端声明。")
    }
    const hash = createHash("sha256")
    for (const file of [...inputs.keys()].sort()) hash.update(JSON.stringify([file, inputs.get(file)]))
    const messages = Array.from(positions, ([name, declaration]) => ({
      name, declaration, translations: loaded.translations(name),
    }))
    localization = { ...loaded.sites, digest: hash.digest("hex"), messages, calls: uses }
  } else if (source || calls.length) {
    throw new ApiError({ file: manifest, start: 0, end: 0 }, "缺少本应用的语言目录配置")
  }
  async function verify() {
    try {
      for (const [file, text] of inputs) {
        if (!edits?.has(file) && await contents(root, file) !== text) {
          return new ApiError({ file, start: 0, end: 0 }, "检查期间消息目录已变化", "请按当前目录重新检查。").diagnostic
        }
      }
    } catch (error) {
      if (error instanceof ApiError) return error.diagnostic
      throw error
    }
  }
  return { verify, localization }
}
