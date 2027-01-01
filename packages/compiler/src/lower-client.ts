import { createHash } from "node:crypto"
import * as ts from "typescript/ast"
import { ApiError, check, location } from "./api/source.js"
import type { ClientSource } from "./client.js"
import type { SourceSpan } from "./facts.js"
import type { projectFiles } from "./symbols.js"

function same(a: SourceSpan, b: SourceSpan) {
  return a.file === b.file && a.start === b.start && a.end === b.end
}

function returned(property: ts.ObjectLiteralElementLike) {
  const fn = ts.isPropertyAssignment(property) ? property.initializer : property
  check((ts.isArrowFunction(fn) || ts.isMethodDeclaration(fn)) && !fn.modifiers?.length &&
    !fn.asteriskToken && fn.body && !fn.parameters.length, fn, "静态页需要直接声明无参同步函数")
  let value = fn.body
  if (ts.isBlock(value)) {
    const [first, extra] = value.statements
    check(first && ts.isReturnStatement(first) && first.expression, first ?? value, "静态页只支持直接返回")
    check(!extra, extra ?? value, "静态页不能包含其他语句")
    value = first.expression
  }
  while (ts.isParenthesizedExpression(value)) value = value.expression
  return value
}

function named(item: ts.ObjectLiteralElementLike, name: string) {
  return "name" in item && item.name && ts.isIdentifier(item.name) && item.name.text === name
}

function renderPage(call: ts.CallExpression) {
  const options = call.arguments[0]
  check(options && ts.isObjectLiteralExpression(options), call, "需要直接页面声明")
  const setup = options.properties.find(p => named(p, "setup"))
  check(setup, options, "页面缺少 setup")
  const result = returned(setup)
  check(ts.isObjectLiteralExpression(result), result, "setup 须直接返回对象")
  const [render, extra] = result.properties
  check(render && named(render, "render"), render ?? result, "静态页只支持直接声明 render")
  check(!extra, extra ?? result, "静态页暂不支持生命周期或额外属性")
  const root = returned(render)
  check(ts.isJsxElement(root), root, "render 须直接返回 Page")
  const route = options.properties.find(p => named(p, "route"))
  check(route && ts.isPropertyAssignment(route) && ts.isObjectLiteralExpression(route.initializer), options,
    "初始页面须有直接路由")
  const [path] = route.initializer.properties
  check(path && ts.isPropertyAssignment(path) && ts.isStringLiteral(path.initializer) &&
    path.initializer.text.isWellFormed(), route, "需要无参静态路径")
  return { root, path: path.initializer.text, renderSpan: location(render) }
}

// 仅在生成端产物时使用。沿同一 Project 的已核绑定读取原表达式，不执行页面代码。
export function lowerClient(client: ClientSource, files: Awaited<ReturnType<typeof projectFiles>>) {
  const { target, application, entry, sdk, theme } = client
  const [initialRoute, other] = client.routes
  if (other || initialRoute?.name !== "initialRoute") {
    throw new ApiError(client.routes.find(r => r.name === "loginRoute")?.span ?? entry, "静态页只支持初始路由")
  }
  const page = client.pages.find(p => same(p.declaration, initialRoute.declaration))
  if (!page?.route) throw new ApiError(initialRoute.span, "需要直接初始页面")
  const { declaration, span, setupSpan, route: { pathSpan } } = page
  const sources = []
  let foundEntry = false
  let call: ts.CallExpression | undefined
  for (const { source, file } of files.values()) {
    check(client.packages.length === 1 && (file === declaration.file || file === entry.file),
      source, "静态页仅支持入口与本地页面文件")
    sources.push({ file, sha256: createHash("sha256").update(source.text).digest("hex"), length: source.text.length })
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const path = statement.moduleSpecifier
        check(statement.importClause && !statement.attributes && ts.isStringLiteral(path) &&
          (path.text === sdk.name || (file === entry.file && path.text.startsWith("."))),
          statement, "静态页只支持本端 SDK 和本地页面导入")
        continue
      }
      if (ts.isExportAssignment(statement) && same(location(statement.expression), entry)) {
        foundEntry = true
        continue
      }
      check(ts.isVariableStatement(statement), statement, "静态页不能跳过其他顶层语句")
      const [variable, extra] = statement.declarationList.declarations
      check(!extra, extra ?? statement, "静态页不支持附加声明")
      check(variable?.initializer && ts.isCallExpression(variable.initializer) &&
        same(location(variable.name), declaration) && same(location(variable.initializer), span),
        statement, "静态页仅支持初始页面声明")
      call = variable.initializer
    }
  }
  if (!foundEntry) throw new ApiError(entry, "找不到当前入口")
  if (!call) throw new ApiError(declaration, "找不到当前初始页面")
  sources.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  const { root, path, renderSpan } = renderPage(call)
  const tags = new Map(client.components.map(site => [site.span.start, site]))
  function tag(element: ts.JsxElement, name: string) {
    const at = location(element)
    const site = tags.get(at.start)
    check(site?.name === name && site.origin.kind === "sdk" && same(site.span, at),
      element.openingElement, "静态页须使用本端 " + name)
    const attribute = element.openingElement.attributes.properties[0]
    check(!attribute, attribute ?? element, "静态页暂不支持标签属性")
    return { span: at, tagSpan: site.tagSpan, importSpan: site.origin.importSpan }
  }
  const container = tag(root, "Page")
  // 标签间的换行缩进不产生正文。行内空格仍需要明确放在 Text 内。
  const texts = root.children.filter(child => !ts.isJsxText(child) ||
    !/^[ \t\r\n]*[\r\n][ \t\r\n]*$/.test(child.text)).map(child => {
    if (ts.isJsxText(child)) {
      throw new ApiError({ ...location(child), start: child.pos }, "Page 的文本和空白须放在 Text 内")
    }
    check(ts.isJsxElement(child), child, "Page 只支持直接 Text 子项")
    const label = tag(child, "Text")
    const [text, extra] = child.children
    check(!extra, extra ?? child, "Text 只支持一段静态正文")
    check(text && ts.isJsxText(text), text ?? child, "Text 须直接声明静态正文")
    // JSX 正文的前导空格也属于原值，getStart 会跳过它们。
    const value = text.getSourceFile().text.slice(text.pos, text.end)
    const valueSpan = { ...location(text), start: text.pos }
    if (!value.trim() || /[&\r\n\u2028\u2029]/.test(value) || !value.isWellFormed()) {
      throw new ApiError(valueSpan, "仅支持不含实体的非空单行正文")
    }
    return { ...label, value, valueSpan }
  })
  check(texts.length, root, "静态页需要正文")
  return { kind: "client", sources, target, application: { ...application }, entry, sdk, theme, initialRoute,
    page: { declaration, span, setupSpan, renderSpan, path, pathSpan, root: { ...container, texts } } } as const
}
