import { createHash } from "node:crypto"
import { readFile, realpath } from "node:fs/promises"
import { normalize } from "node:path"
import * as ts from "typescript/ast"
import type { API, Project } from "typescript/async"
import { lowerImage } from "./lower-image.js"
import { index, type ImageInput } from "./resources.js"
import { lowerList } from "./lower-list.js"
import { lowerIndexList } from "./lower-index-list.js"
import { lowerTable } from "./lower-table.js"
import { lowerTree } from "./lower-tree.js"
import { lowerFinish, lowerWait } from "./lower-result.js"
import { lowerDialog } from "./lower-dialog.js"
import { lowerPicker } from "./lower-picker.js"
import { lowerChoice } from "./lower-choice.js"
import { lowerNumberInput, lowerState, lowerSwitch } from "./lower-state.js"
import { children, lowerClick, lowerReference } from "./lower-navigation.js"
import { ApiError, check, location } from "./api/source.js"
import { safeTypeDiagnostics } from "./api/diagnostic-context.js"
import { readDiagnostics } from "./diagnostics.js"
import { checkClient, type ClientSource } from "./client.js"
import { controlEntry, hasLabel, isChoiceGroup } from "./components.js"
import { apiPackage, corePackage } from "./consumer.js"
import { lowerShow, lowerShowList, showSource } from "./lower-show.js"
import type { ShowProjection } from "./show.js"
import type { SourceSpan } from "./facts.js"
import { projectFiles } from "./symbols.js"

function same(a: SourceSpan, b: SourceSpan) {
  return a.file === b.file && a.start === b.start && a.end === b.end
}

function returned(property: ts.ObjectLiteralElementLike, params = 0, prefix?: ts.Statement[]) {
  const fn = ts.isPropertyAssignment(property) ? property.initializer : property
  check((ts.isArrowFunction(fn) || ts.isMethodDeclaration(fn)) && !fn.modifiers?.length &&
    !fn.asteriskToken && fn.body && fn.parameters.length === params, fn, "需要直接同步函数并匹配路由参数")
  let value = fn.body
  if (ts.isBlock(value)) {
    const statements = value.statements
    const start = prefix ? Math.max(0, statements.length - 1) : 0
    if (prefix) for (let i = 0; i < start; i++) prefix.push(statements[i]!)
    const first = statements[start]
    const extra = statements[start + 1]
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

function renderPage(call: ts.CallExpression, destination = false, prefix?: ts.Statement[], show = false) {
  const options = call.arguments[0]
  check(options && ts.isObjectLiteralExpression(options), call, "需要直接页面声明")
  const setup = options.properties.find(p => named(p, "setup"))
  check(setup, options, "页面缺少 setup")
  const result = returned(setup, destination ? 1 : 0, prefix)
  const fn = ts.isPropertyAssignment(setup) ? setup.initializer : setup
  const binding = (ts.isArrowFunction(fn) || ts.isMethodDeclaration(fn)) ? fn.parameters[0] : undefined
  if (binding) check((ts.isIdentifier(binding.name) || ts.isObjectBindingPattern(binding.name)) &&
    !binding.initializer && !binding.dotDotDotToken && !binding.questionToken, binding, "目标页须直接接收单个路由对象")
  check(ts.isObjectLiteralExpression(result), result, "setup 须直接返回对象")
  const hook = show ? result.properties.find(p => named(p, "onShow")) : undefined
  if (show) check(hook, result, "需要初始页直接声明 onShow")
  const [render, extra] = hook ? result.properties.filter(p => p !== hook) : result.properties
  check(render && named(render, "render"), render ?? result, "静态页只支持直接声明 render")
  check(!extra, extra ?? result, "静态页暂不支持生命周期或额外属性")
  const root = returned(render)
  check(ts.isJsxElement(root), root, "render 须直接返回 Page")
  const route = options.properties.find(p => named(p, "route"))
  check(route && ts.isPropertyAssignment(route) && ts.isObjectLiteralExpression(route.initializer), options,
    "初始页面须有直接路由")
  const path = route.initializer.properties.find(p => named(p, "path"))
  check(path && ts.isPropertyAssignment(path) && ts.isStringLiteral(path.initializer) &&
    path.initializer.text.isWellFormed(), route, "需要静态路径")
  return { root, hook, binding, path: path.initializer.text, renderSpan: location(render) }
}

function literal(child: ts.JsxElement) {
  const [text, extra] = child.children
  check(!extra, extra ?? child, "只支持一段静态正文")
  check(text && ts.isJsxText(text), text ?? child, "须直接声明静态正文")
  // JSX 正文的前导空格也属于原值，getStart 会跳过它们。
  const value = text.getSourceFile().text.slice(text.pos, text.end)
  const valueSpan = { ...location(text), start: text.pos }
  if (!hasLabel(value) || /[&\r\n\u2028\u2029]/.test(value) || !value.isWellFormed()) {
    throw new ApiError(valueSpan, "仅支持不含实体的非空单行正文")
  }
  return { value, valueSpan }
}

// 仅在生成端产物时使用。沿同一 Project 的已核绑定读取原表达式，不执行页面代码。
export async function lowerClient(project: Project, client: ClientSource, files: Awaited<ReturnType<typeof projectFiles>>,
  image?: ImageInput) {
  return lowerPage(project, client, files, undefined, image)
}

// 单独核对同一 Project 的展示读取。调用方不能传入上一修订的调用列表或已降低的结果。
export async function extractShow(api: API, project: Project, root: string, entry: string,
  current: () => ShowProjection | undefined) {
  const errors = (await readDiagnostics(root, project.program)).filter(d => d.severity === "error")
  if (errors.length) return { diagnostics: await safeTypeDiagnostics(project, root, entry, errors) }
  const files = await projectFiles(root, project)
  const checked = await checkClient(api, "show", project, root, entry, files)
  if (!checked.client) return { diagnostics: checked.diagnostics }
  const { client, installation, sources, verify } = checked
  if (!sources?.consumer?.installation?.files || sources.consumer.status !== "checked") {
    const missing = await verify()
    if (missing) return { diagnostics: [missing] }
  }
  try {
    const source = () => {
      let approved
      try {
        approved = current()
      } catch {
        throw new ApiError(client.requests?.[0]?.span ?? client.entry, "无法取得当前展示查询的投影依据")
      }
      return showSource(client, installation, sources?.consumer, approved)
    }
    const input = await lowerPage(project, client, files, source())
    const after = await verify()
    if (after) return { diagnostics: [after] }
    source()
    return { diagnostics: [], input }
  } catch (error) {
    if (error instanceof ApiError) return { diagnostics: [error.diagnostic] }
    throw error
  }
}

async function lowerPage(project: Project, client: ClientSource, files: Awaited<ReturnType<typeof projectFiles>>,
  show?: ReturnType<typeof showSource>, image?: ImageInput) {
  const { target, application, entry, sdk, theme } = client
  const [control, otherControl] = client.components.filter(site => site.origin.kind === "sdk" &&
    (controlEntry(site.name) || isChoiceGroup(site.name) || site.name === "Switch" && !client.forms))
  const choice = control && isChoiceGroup(control.name) ? control.name : undefined
  const picker = control?.name === "DatePicker" || control?.name === "TimePicker" ? control.name : undefined
  const withCore = control && controlEntry(control.name) ? control : undefined
  const kind = picker ? "选择器" : choice ? "选择组" : withCore ? "数值输入" : "开关"
  if (otherControl) throw new ApiError(otherControl.tagSpan, "只支持一个独立" + kind)
  if (control && (show || image || client.navigations || client.requests || client.forms || client.pages.length !== 1)) {
    throw new ApiError(control.tagSpan, kind + "只支持独立初始页")
  }
  const [indexList, anotherIndex] = client.indexLists ?? []
  if (anotherIndex) throw new ApiError(anotherIndex.span, "只支持一个独立索引列表")
  if (indexList && (target !== "app" || show || image || client.navigations || client.states || client.forms || client.tables || client.trees)) {
    throw new ApiError(indexList.span, "索引列表只支持独立的 App 只读页面")
  }
  const [initialRoute, other] = client.routes
  if (other || initialRoute?.name !== "initialRoute") {
    throw new ApiError(client.routes.find(r => r.name === "loginRoute")?.span ?? entry, "静态页只支持初始路由")
  }
  const page = client.pages.find(p => same(p.declaration, initialRoute.declaration))
  if (!page?.route) throw new ApiError(initialRoute.span, "需要直接初始页面")
  const { declaration, span, setupSpan, route: { pathSpan } } = page
  const sources = []
  let foundEntry = false
  const [nav, extraNav] = client.navigations ?? []
  if (extraNav) throw new ApiError(extraNav.span, "仅支持一个导航动作")
  const resultAt = client.finishes?.[0]?.span ??
    client.pages.find(p => p.route?.result)?.route?.result?.[0]?.span
  if (resultAt && !nav?.awaitSpan) throw new ApiError(resultAt, "需要由初始页直接等待目标页交付结果")
  const [state, secondState, moreState] = client.states ?? []
  const [dialog, extraDialog] = client.components.filter(c => c.name === "Dialog" && c.origin.kind === "sdk")
  if (extraDialog) throw new ApiError(extraDialog.tagSpan, "只支持一个静态受控弹窗")
  if (dialog && (!state || !secondState || moreState || control || nav || show || image || client.requests ||
      client.forms || client.pages.length !== 1 || !same(secondState.owner, declaration))) {
    throw new ApiError(moreState?.span ?? dialog.tagSpan, "只支持同页的展示与结果两个状态")
  }
  const stateKind = picker ? "选择器" : choice ? "选择" : withCore ? "数值" : "布尔"
  if (control && !state) throw new ApiError(control.tagSpan, kind + "须直接绑定本页的" + stateKind + "状态")
  if (secondState && !dialog) throw new ApiError(secondState.span, control ? "仅支持一个" + stateKind + "状态" :
    show?.list ? "仅支持一个列表状态" : "仅支持一个字符串状态")
  if (state && (!same(state.owner, declaration) || nav && !nav.awaitSpan)) {
    throw new ApiError(state.span, "只支持初始单页 setup 的状态")
  }
  const dest = nav && client.pages.find(p => same(p.declaration, nav.target))
  if (nav && (!nav.source || !same(nav.source, declaration) || !dest?.route || dest === page ||
    dest.route.params.length !== 1)) throw new ApiError(nav.span, "需要独立目标页和单个字符串参数")
  let call: ts.CallExpression | undefined
  let rowType: ts.TypeAliasDeclaration | undefined
  let targetCall: ts.CallExpression | undefined
  for (const { source, file } of files.values()) {
    check(client.packages.length === 1 && (file === declaration.file || file === entry.file ||
      file === dest?.declaration.file || image && file === index),
      source, "静态页仅支持入口与本地页面文件")
    sources.push({ file, sha256: createHash("sha256").update(source.text).digest("hex"), length: source.text.length })
    if (image && file === index) {
      check(source.isDeclarationFile && source.text === image.source.declaration, source, "资源须来自同版派生声明")
      continue
    }
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const path = statement.moduleSpecifier
        check(statement.importClause && !statement.attributes && ts.isStringLiteral(path) &&
          (path.text === sdk.name || (show && file === declaration.file && path.text === apiPackage) ||
            (withCore && file === declaration.file && (path.text === corePackage ||
              (withCore.origin.kind === "sdk" && same(withCore.origin.importSpan, location(path))))) ||
            (image && file === declaration.file && client.imports.some(i =>
              !i.reexport && i.consumerId === application.id && i.providerId === application.id &&
              i.target === index && same(i.span, location(path)))) ||
            ((file === entry.file || nav && file === declaration.file) && path.text.startsWith(".") &&
              (!image || client.imports.some(i => i.target === declaration.file && same(i.span, location(path)))))),
          statement, "静态页只支持本端 SDK 和本地页面导入")
        continue
      }
      if (ts.isExportAssignment(statement) && same(location(statement.expression), entry)) {
        foundEntry = true
        continue
      }
      if (indexList && file === declaration.file && ts.isTypeAliasDeclaration(statement)) continue
      if (show?.list && file === declaration.file && ts.isTypeAliasDeclaration(statement) && !rowType) {
        rowType = statement
        continue
      }
      check(ts.isVariableStatement(statement), statement, "静态页不能跳过其他顶层语句")
      const [variable, extra] = statement.declarationList.declarations
      check(!extra, extra ?? statement, "静态页不支持附加声明")
      check(variable?.initializer && ts.isCallExpression(variable.initializer), statement, "只支持直接页面声明")
      if (dest && same(location(variable.name), dest.declaration) && same(location(variable.initializer), dest.span)) {
        targetCall = variable.initializer
      } else {
        check(same(location(variable.name), declaration) && same(location(variable.initializer), span),
          statement, "不能跳过额外声明")
        call = variable.initializer
      }
    }
  }
  if (!foundEntry) throw new ApiError(entry, "找不到当前入口")
  if (!call) throw new ApiError(declaration, "找不到当前初始页面")
  sources.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  const [listSite, extraList] = client.lists ?? []
  if (extraList && !indexList) throw new ApiError(extraList.span, "只支持一个固定列表")
  if (listSite && !show?.list && (nav || state || show)) throw new ApiError(listSite.span, "列表只支持独立的只读页面")
  const [tableSite, extraTable] = client.tables ?? []
  if (extraTable) throw new ApiError(extraTable.span, "只支持一个固定表格")
  if (tableSite && (target !== "web" || nav || state || show || image || listSite)) {
    throw new ApiError(tableSite.span, "表格只支持独立的 Web 只读页面")
  }
  const [treeSite, extraTree] = client.trees ?? []
  if (extraTree) throw new ApiError(extraTree.span, "只支持一棵固定树")
  if (treeSite && (target !== "web" || nav || state || show || image || listSite || tableSite)) {
    throw new ApiError(treeSite.span, "树只支持独立的 Web 只读页面")
  }
  const prefix: ts.Statement[] = []
  const { root, hook, path, renderSpan } = renderPage(call, false, nav || state || listSite || tableSite || treeSite ? prefix : undefined, !!show)
  const tags = new Map(client.components.map(site => [site.span.file + ":" + site.span.start, site]))
  function component(element: ts.JsxElement | ts.JsxSelfClosingElement) {
    const at = location(element)
    return tags.get(at.file + ":" + at.start)
  }
  function tag(element: ts.JsxElement | ts.JsxSelfClosingElement, name: string) {
    const opening = ts.isJsxElement(element) ? element.openingElement : element
    const at = location(element)
    const site = component(element)
    check(site?.name === name && site.origin.kind === "sdk" && same(site.span, at),
      opening, "静态页须使用本端 " + name)
    const attribute = opening.attributes.properties[0]
    check(name === "Dialog" || name === "Button" || name === "List" || name === "IndexSection" || name === "Table" || name === "Tree" ||
      name === "Input" || controlEntry(name) || name === "Switch" || isChoiceGroup(name) ||
      name === "Form" || name === "FormItem" || !attribute,
      attribute ?? element, "静态页暂不支持标签属性")
    return { span: at, tagSpan: site.tagSpan, importSpan: site.origin.importSpan }
  }
  let textBytes = 0
  function layoutText(element: ts.JsxElement) {
    const text = { ...tag(element, "Text"), ...literal(element) }
    textBytes += Buffer.byteLength(text.value)
    check(textBytes <= 49_152, element, "布局正文合计超过 49152 个 UTF-8 字节")
    return text
  }
  const container = tag(root, "Page")
  const result = { kind: "client", sources, target, application: { ...application }, entry, sdk, theme, initialRoute } as const
  const home = { declaration, span, setupSpan, renderSpan, path, pathSpan }
  if (dialog && state && secondState) {
    const action = await lowerDialog(project, root, prefix, [state, secondState], sdk.name)
    const body = { open: action.open, result: action.result,
      button: { ...tag(action.button, "Button"), ...literal(action.button), ...action.trigger },
      text: { ...tag(action.text, "Text"), expressionSpan: action.expressionSpan },
      panel: { ...tag(action.panel, "Dialog"), ...action.fields, text: { ...tag(action.body, "Text"), ...literal(action.body) } } }
    return { ...result, page: { ...home, root: { ...container, texts: [], dialog: body } } }
  }
  if (choice && state) {
    const { init, input, fields } = await lowerChoice(project, root, prefix, state, sdk.name, choice)
    const choiceInput = { ...init, input: { ...tag(input, choice), ...fields } }
    return { ...result, page: { ...home, root: { ...container, texts: [], choiceInput } } }
  }
  if (control?.name === "Switch" && state) {
    const { init, input, fields } = await lowerSwitch(project, root, prefix, state, sdk.name)
    const switchInput = { ...init, input: { ...tag(input, "Switch"), ...fields } }
    return { ...result, page: { ...home, root: { ...container, texts: [], switchInput } } }
  }
  if (picker && state) {
    const { init, input, fields } = await lowerPicker(project, root, prefix, state, client, picker)
    const pickerInput = { ...init, input: { ...tag(input, picker), ...fields } }
    return { ...result, page: { ...home, root: { ...container, texts: [], pickerInput } } }
  }
  if (control?.name === "InputNumber" && state) {
    const { init, input, fields } = await lowerNumberInput(project, root, prefix, state, sdk.name)
    const numberInput = { ...init, input: { ...tag(input, "InputNumber"), ...fields } }
    return { ...result, page: { ...home, root: { ...container, texts: [], numberInput } } }
  }
  if (indexList) {
    const body = await lowerIndexList(project, root, prefix, indexList, client.lists ?? [], tag)
    return { ...result, page: { ...home, root: { ...container, texts: [], indexList: body } } }
  }
  if (treeSite) {
    const { tree, text, access, ...data } = await lowerTree(project, root, prefix, treeSite)
    check(same(location(tree), treeSite.span), tree, "未能定位原树")
    const body = { ...tag(tree, "Tree"), ...data, text: { ...tag(text, "Text"), ...access } }
    return { ...result, page: { ...home, root: { ...container, texts: [], tree: body } } }
  }
  if (tableSite) {
    const { table, ...data } = await lowerTable(project, root, prefix, tableSite)
    check(same(location(table), tableSite.span), table, "未能定位原表格")
    const body = { ...tag(table, "Table"), ...data }
    return { ...result, page: { ...home, root: { ...container, texts: [], table: body } } }
  }
  if (image) {
    check(sources.some(s => s.file === index) && path === "/" && !nav && !state && !listSite && !show &&
      !client.requests && !client.forms && !client.localization && client.pages.length === 1, root, "图片或图标只支持独立静态根页")
    const [child, extra] = children(root)
    check(!extra, extra ?? root, "图片页只允许单个根组件")
    const stack = child && ts.isJsxElement(child) && component(child)?.name === "Stack" ? child : undefined
    const [picture, caption, more] = stack ? children(stack) : [child]
    check(picture && ts.isJsxSelfClosingElement(picture), picture ?? stack ?? root,
      stack ? "Stack 首项须为直接装饰图" : "只支持直接声明单个 Image 或 Icon")
    const selected = lowerImage(client, picture, image)
    let overlay
    if (stack) {
      const site = tag(stack, "Stack")
      check(selected.kind === "image" && "decorative" in selected.body, picture, "Stack 首项须为固定宽高的装饰性 Image")
      check(caption && ts.isJsxElement(caption), caption ?? stack, "Stack 第二项须为静态 Text")
      check(!more, more ?? stack, "Stack 只支持一幅装饰图和一份静态正文")
      overlay = { ...site, image: selected.body, text: layoutText(caption) }
    }
    check(client.components.length === (stack ? 4 : 2), root, "图片页不能包含其他组件")
    const { kind, body } = overlay ? { kind: "stack", body: overlay } : selected
    // 同值的尺寸或同内容的成员仍有不同使用位置。绑定本次 TS 展示事实和实际选用文件。
    const binding = createHash("sha256").update(JSON.stringify([application.id, sdk.abi, sources, body])).digest("hex")
    // 仅 CLI 降级使用磁盘文件，不能拿编辑草稿或已经换掉的页面配现有目录。
    for (const { file, source } of files.values()) {
      if (file === index) continue
      const path = normalize(source.fileName)
      const current = await realpath(path).catch(() => undefined)
      const bytes = current === path && await readFile(path).catch(() => undefined)
      if (!bytes || !bytes.equals(Buffer.from(source.text))) {
        throw new ApiError({ file, start: 0, end: source.text.length }, "图片页源码已变化，请重新编译")
      }
    }
    return { ...result, imageSource: { ...image.source, binding },
      page: { ...home, root: { ...container, texts: [], [kind]: body } } }
  }
  if (show?.list) {
    check(state && hook && listSite && !nav && path === "/" && !client.forms && !client.resources &&
      !client.localization, root, "查询列表仅支持独立初始页")
    const { list, text, access, data, ...read } = await lowerShowList(project, root, prefix, state, client, hook, show, rowType)
    const body = { ...tag(list, "List"), ...data, text: { ...tag(text, "Text"), ...access } }
    return { ...result, page: { ...home, root: { ...container, texts: [], showList: { ...read, list: body } } } }
  }
  if (listSite) {
    const { list, text, access, ...data } = await lowerList(project, root, prefix, listSite)
    check(same(location(list), listSite.span), list, "未能定位原列表")
    const body = { ...tag(list, "List"), ...data, text: { ...tag(text, "Text"), ...access } }
    return { ...result, page: { ...home, root: { ...container, texts: [], list: body } } }
  }
  if (show) {
    if (!state || !hook) throw new ApiError(show.hook.span, "展示查询须更新初始页的单个字符串状态")
    const { text, expressionSpan, ...read } = await lowerShow(project, root, prefix, state, sdk.name, hook, show)
    const body = { ...read, text: { ...tag(text, "Text"), expressionSpan } }
    return { ...result, page: { ...home, root: { ...container, texts: [], show: body } } }
  }
  if (nav) {
    if (!dest?.route || !targetCall) throw new ApiError(nav.span, "未能定位导航目标")
    const param = dest.route.params[0]!
    const statements: ts.Statement[] = []
    const detail = renderPage(targetCall, true, nav.awaitSpan ? statements : undefined)
    check(detail.binding, targetCall, "目标页须接收路由参数")
    const { text, bindingSite, ...access } = await lowerReference(project, detail.root, detail.binding, param)
    const destination = {
      declaration: dest.declaration, span: dest.span, setupSpan: dest.setupSpan, renderSpan: detail.renderSpan,
      path: detail.path, pathSpan: dest.route.pathSpan, parameter: { name: param.name, span: param.span, ...bindingSite },
    }
    const targetRoot = { ...tag(detail.root, "Page"), texts: [] }
    if (nav.awaitSpan) {
      const [field, other] = dest.route.result ?? []
      const [finish, more] = client.finishes ?? []
      if (!state || !field || other || !finish || more || !same(finish.source, dest.declaration) ||
        client.pages.length !== 2 || client.forms || client.requests) {
        throw new ApiError(other?.span ?? more?.span ?? nav.awaitSpan, "仅支持一次结果导航和目标页的单字段交付")
      }
      const wait = await lowerWait(project, sdk.name, root, prefix, state, nav, param.name, field)
      const output = await lowerFinish(project, sdk.name, text, statements, finish, field)
      const button = { ...tag(wait.button, "Button"), ...literal(wait.button), ...wait.click }
      const body = { ...wait.init, text: { ...tag(wait.text, "Text"), expressionSpan: wait.expressionSpan },
        routeAction: { ...wait.action, button } }
      const delivery = { ...tag(text, "Button"), ...output, label: access }
      return { ...result, page: { ...home, root: { ...container, texts: [], state: body },
        destination: { ...destination, result: field, root: { ...targetRoot, finish: delivery } } } }
    }
    const { button, ...click } = await lowerClick(project, root, client, nav, param.name, prefix)
    const action = { ...tag(button, "Button"), ...literal(button), ...click }
    const reference = { ...tag(text, "Text"), ...access }
    return { ...result, page: { ...home, root: { ...container, texts: [], button: action },
      destination: { ...destination, root: { ...targetRoot, reference } } } }
  }
  if (state) {
    const [form, extra] = client.forms ?? []
    if (extra) throw new ApiError(extra.span, "只支持一个表单实例")
    const action = await lowerState(project, root, prefix, state, sdk.name, form)
    const text = { ...tag(action.text, "Text"), expressionSpan: action.expressionSpan }
    const control = "form" in action ? { form: {
      ...tag(action.form, "Form"), ...action.fields,
      item: { ...tag(action.item, "FormItem"), ...action.itemFields,
        ...(action.toggle ? { switch: tag(action.editor, "Switch") } : { input: tag(action.editor, "Input") }) },
      ...(action.submitter && { submitter: {
        column: tag(action.submitter.column, "Column"),
        button: { ...tag(action.submitter.button, "Button"), typeSpan: action.submitter.typeSpan,
          ...literal(action.submitter.button) },
      } }),
    } } : action.input
      ? { input: { ...tag(action.input, "Input"), ...action.fields } }
      : { button: { ...tag(action.button, "Button"), ...literal(action.button), ...action.fields } }
    const body = { ...action.init, text, ...control }
    return { ...result, page: { ...home, root: { ...container, texts: [], state: body } } }
  }
  const top = children(root)
  const first = top[0]
  if (first && ts.isJsxElement(first) && component(first)?.name !== "Text") {
    check(!top[1], top[1] ?? first, "Page 只允许单个布局根")
    // 页身份和 Page 已各占一个节点，布局根深度从 2 起。
    let nodes = 2
    function layout(element: ts.JsxChild, depth: number, parent?: string): object {
      check(depth <= 16, element, "布局深度超过 16")
      check(++nodes <= 512, element, "布局节点总数超过 512")
      check(ts.isJsxElement(element), element, "需要直接静态布局子项")
      const name = component(element)?.name
      if (name === "Text") return { kind: "text", ...layoutText(element) }
      check(name !== "Stack", element.openingElement, "静态 Stack 须为唯一根，依次放置装饰性 Image 和 Text")
      check(parent !== "Wrap", element.openingElement, "静态 Wrap 只支持直接 Text 子项")
      check(name === "Row" || name === "Column" || name === "Expanded" || name === "Wrap",
        element.openingElement, "只支持静态行列、Wrap 与正文")
      const site = tag(element, name)
      const items = children(element)
      if (name === "Wrap") check(depth === 2, element.openingElement, "静态 Wrap 必须是 Page 的唯一布局根")
      if (name === "Expanded") {
        check(parent === "Row" || parent === "Column", element.openingElement, "Expanded 必须直接属于 Row 或 Column")
        check(items.length === 1, items[1] ?? element, "Expanded 仅可包含一个直接子项")
      }
      check(items.length, element.openingElement, "布局不能为空")
      return { kind: name.toLowerCase(), ...site, children: items.map(item => layout(item, depth + 1, name)) }
    }
    return { ...result, page: { ...home, root: { ...container, texts: [], layout: layout(first, 2) } } }
  }
  const texts = top.map(child => {
    if (ts.isJsxText(child)) {
      throw new ApiError({ ...location(child), start: child.pos }, "Page 的文本和空白须放在 Text 内")
    }
    check(ts.isJsxElement(child), child, "Page 只支持直接 Text 子项")
    const label = tag(child, "Text")
    return { ...label, ...literal(child) }
  })
  check(texts.length, root, "静态页需要正文")
  return { ...result, page: { ...home, root: { ...container, texts } } }
}
