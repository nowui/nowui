import * as ts from "typescript/ast"
import { IndexKind, isUnionType, TypeFlags, SymbolFlags, type Project, type Symbol as Binding } from "typescript/async"
import { ApiError, check, fail, location, paths } from "./api/source.js"
import type { ComponentProperty, ComponentSite, ComponentSpread, SourceSpan } from "./facts.js"
import { unwrap, wrapped } from "./literals.js"

export type Element = ts.JsxElement | ts.JsxSelfClosingElement
type Mark = { overriddenBy?: SourceSpan, uncertain?: true }
type Key = NonNullable<ComponentSite["key"]>

export function controlEntry(name: string) {
  if (name === "DatePicker" || name === "TimePicker") return "time"
  if (name === "InputNumber") return "number"
}

export type ControlFiles = ReadonlyMap<string, { file: string }>

export function componentFile(name: string, sdk: string, entries?: ControlFiles) {
  const entry = controlEntry(name)
  return entry ? entries?.get(entry)?.file : sdk
}

export function isInput(name: string) {
  return name === "Input" || name === "InputNumber"
}

export function isChoiceGroup(name: string) {
  return name === "RadioGroup" || name === "CheckboxGroup"
}

export function isChoice(name: string) {
  return isChoiceGroup(name) || controlEntry(name) === "time"
}

export function isControl(name: string) {
  return name === "Form" || name === "FormItem" || isInput(name) || name === "Switch" ||
    name === "List" || name === "Table" || name === "Tree" ||
    name === "IndexList" || name === "IndexSection" || name === "Dialog" || isChoice(name)
}

// Unicode 空白及 ECMAScript 的空白字符 BOM 均不能单独作为名称。
export function hasLabel(text: string) {
  return /[^\s\u0085]/u.test(text)
}

// 只检查直接字面量，不改变原表达式的位置，也不求值动态名称或翻译。
export function checkLiteralLabel(value: ts.Node, message = "辅助名称须为有效的非空白文字") {
  while (wrapped(value)) value = value.expression
  if (ts.isStringLiteralLikeNode(value) || ts.isJsxText(value)) {
    if (!value.text.isWellFormed() || !hasLabel(value.text)) {
      throw new ApiError(ts.isJsxText(value) ? childSite(value).span : location(value), message)
    }
    return value
  }
}

// JSX 属性中的实体和换行可能经过转换，不能把源码拼写当作实际字符串。
export function verbatimString(node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral) {
  return !ts.isJsxAttribute(node.parent) || !/[&\r\n]/.test(node.text)
}

// 编写时可保留动态名称。静态生成只接收能原样还原的字符串字面量。
export function staticLabel(label: ts.JsxAttribute | undefined, element: Element, message = "须明确非空静态辅助名称") {
  const init = label?.initializer
  const value = init && ts.isJsxExpression(init) ? init.expression : init
  check(label && value && ts.isStringLiteral(value) && value.text.isWellFormed() && hasLabel(value.text) &&
    verbatimString(value), value ?? label ?? element, message)
  return { value: value.text, span: location(label), valueSpan: location(value) }
}

export function checkControlUse(node: ts.Node) {
  let use = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node
  while (ts.isParenthesizedExpression(use.parent)) use = use.parent
  const owner = use.parent
  if (ts.isVariableDeclaration(owner) && ts.isIdentifier(owner.name) && owner.initializer === use &&
    ts.isVariableDeclarationList(owner.parent) && owner.parent.flags & ts.NodeFlags.Const) return owner.name
  check((ts.isJsxOpeningElement(owner) || ts.isJsxSelfClosingElement(owner) ||
    ts.isJsxClosingElement(owner)) && owner.tagName === use, use, "请用 JSX 直接声明此组件")
}

export async function checkSpread(project: Project, node: ts.Node, slots: string[], message: string) {
  const type = await project.checker.getTypeAtLocation(node)
  for (const part of isUnionType(type) ? await type.getTypes() : [type]) {
    check(!(part.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.TypeParameter)) &&
      !await project.checker.getIndexInfoOfType(part, IndexKind.String) &&
      !(await project.checker.getPropertiesOfType(part)).some(p => slots.includes(p.name)), node, message)
  }
}

export function directChildren(element: ts.JsxElement) {
  return element.children.filter(child => !(ts.isJsxText(child) && !child.text.trim()) &&
    !(ts.isJsxExpression(child) && !child.expression))
}

export function onlyChild(element: Element) {
  check(ts.isJsxElement(element), element, "需要一个直接子项")
  const children = directChildren(element)
  check(children.length === 1, children[1] ?? element, "只能声明一个直接子项")
  return children[0]!
}

function moduleSite(node: ts.Node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) {
      return parent.moduleSpecifier && location(parent.moduleSpecifier)
    }
  }
}

// 只追具名导入、重导出或直接 const 别名，不执行组件及其初始化代码。
async function component(project: Project, sdk: string, tag: ts.JsxTagNameExpression,
  functions: Map<ts.Node, SourceSpan>, entries?: ControlFiles) {
  const { checker } = project
  const name = ts.isPropertyAccessExpression(tag) ? tag.name : tag
  let symbol = await checker.getSymbolAtLocation(name)
  let imported: SourceSpan | undefined
  let sdkImport: SourceSpan | undefined
  const references: SourceSpan[] = []
  if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression)) {
    const namespace = await checker.getSymbolAtLocation(tag.expression)
    const decl = await namespace?.declarations[0]?.resolve()
    if (decl && ts.isNamespaceImport(decl)) {
      imported = moduleSite(decl)
      references.push(location(tag.expression), location(tag.name))
    }
  }
  const direct = ts.isIdentifier(tag) || !!imported
  const seen = new Set<Binding>()
  while (symbol && !seen.has(symbol)) {
    seen.add(symbol)
    if (symbol.flags & SymbolFlags.Alias) {
      const alias = await symbol.declarations[0]?.resolve()
      const span = alias && moduleSite(alias)
      if (span) {
        imported ??= span
        sdkImport = span
      }
      symbol = await checker.getImmediateAliasedSymbol(symbol)
      continue
    }
    const declaration = await symbol.valueDeclaration?.resolve()
    if (!declaration) break
    if (ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) &&
      declaration.parent.flags & ts.NodeFlags.Const && declaration.initializer) {
      let value = declaration.initializer
      while (ts.isParenthesizedExpression(value)) value = value.expression
      if (ts.isIdentifier(value)) {
        if (paths.has(value.getSourceFile())) references.push(location(value))
        symbol = await checker.getSymbolAtLocation(value)
        continue
      }
      if (ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression)) {
        const namespace = await checker.getSymbolAtLocation(value.expression)
        const decl = await namespace?.declarations[0]?.resolve()
        if (decl && ts.isNamespaceImport(decl)) {
          imported ??= moduleSite(decl)
          if (paths.has(value.getSourceFile())) references.push(location(value.expression), location(value.name))
          symbol = await checker.getSymbolAtLocation(value.name)
          continue
        }
      }
    }
    if (declaration.getSourceFile().fileName === componentFile(symbol.name, sdk, entries)) {
      const importSpan = sdkImport ?? imported
      check(importSpan, tag, "无法定位本端组件的公开导入")
      return { name: symbol.name, origin: { kind: "sdk", importSpan }, instance: undefined } as const
    }
    const id = ts.getNameOfDeclaration(declaration)
    if (!id || !paths.has(declaration.getSourceFile())) break
    const span = location(id)
    const fn = ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration
    let instance
    if (fn && (ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
      functions.set(fn, span)
      if (direct && fn.parameters[0] && ts.isObjectBindingPattern(fn.parameters[0].name) &&
        (!ts.isVariableDeclaration(declaration) || ts.isVariableDeclarationList(declaration.parent) &&
          declaration.parent.flags & ts.NodeFlags.Const)) instance = fn
    }
    return { instance, name: symbol.name, origin: {
      kind: "source", declaration: span, ...(imported && { importSpan: imported }),
      ...(references.length && { references }),
    } } as const
  }
  fail(tag, "无法核实组件的原始声明")
}

// 两支都直接列出属性时，只能覆盖其中出现的键。变量的结构类型不能证明没有其他自有属性。
function conditionalKeys(value: ts.Expression) {
  const choice = unwrap(value)
  if (!ts.isConditionalExpression(choice)) return
  const keys = new Set<string>()
  for (const branch of [choice.whenTrue, choice.whenFalse]) {
    const object = unwrap(branch)
    if (!ts.isObjectLiteralExpression(object)) return
    for (const field of object.properties) {
      if (!(ts.isPropertyAssignment(field) || ts.isShorthandPropertyAssignment(field)) ||
        !(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) return
      keys.add(field.name.text)
    }
  }
  return keys
}

function properties(element: ts.JsxOpeningElement | ts.JsxSelfClosingElement, objects: Map<ts.Node, ts.ObjectLiteralExpression>,
  values?: Map<ComponentProperty | ComponentSpread, ts.Node>) {
  const attributes: (ComponentProperty | ComponentSpread)[] = []
  const keys: Key[] = []
  const last = new Map<string, Mark>()
  function unknown(possible?: ReadonlySet<string>) {
    for (const [name, previous] of last) if (!possible || possible.has(name)) previous.uncertain = true
  }
  function property(index: number, node: ts.Node, name: ts.Identifier | ts.StringLiteral, value?: ts.Node) {
    const site = { span: location(node), nameSpan: location(name), valueSpan: location(value ?? name) }
    const previous = last.get(name.text)
    if (previous) {
      previous.overriddenBy = site.nameSpan
      delete previous.uncertain
    }
    if (name.text === "key") {
      const key: Key = { ...site, index }
      last.set(name.text, key)
      keys.push(key)
      return
    }
    const item: ComponentProperty = {
      kind: "property", name: name.text, ...site,
      value: !value || value.kind === ts.SyntaxKind.TrueKeyword ? true :
        value.kind === ts.SyntaxKind.FalseKeyword ? false : "dynamic",
    }
    values?.set(item, value ?? name)
    last.set(name.text, item)
    return item
  }
  for (const [index, attr] of element.attributes.properties.entries()) {
    if (ts.isJsxAttribute(attr)) {
      check(ts.isIdentifier(attr.name), attr, "需要具名组件属性")
      const init = attr.initializer
      const item = property(index, attr, attr.name, init && ts.isJsxExpression(init) ? init.expression : init)
      if (item) attributes.push(item)
      continue
    }
    const value = attr.expression
    const object = ts.isObjectLiteralExpression(value) ? value : objects.get(value)
    const possible = object ? undefined : conditionalKeys(value)
    const items: ComponentProperty[] = []
    let dynamic = !object
    if (!object) unknown(possible)
    for (const field of object?.properties ?? []) {
      if (!("name" in field) || !field.name || !(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) {
        dynamic = true
        unknown()
        continue
      }
      if (ts.isGetAccessorDeclaration(field)) dynamic = true
      const item = property(index, field, field.name, ts.isPropertyAssignment(field) ? field.initializer : field)
      if (item) items.push(item)
    }
    // 条件展开仍是动态的。属性列表为空表示没有可单独交付的确定赋值，省略列表才表示覆盖范围未知。
    const spread: ComponentSpread = { kind: "spread", span: location(attr), valueSpan: location(value), dynamic,
      ...(object || possible ? { properties: items } : {}) }
    values?.set(spread, value)
    attributes.push(spread)
  }
  const key = keys.pop()
  return { attributes, ...(key && { key: keys.length ? { ...key, previous: keys } : key }) }
}

function childSite(node: ts.JsxChild): ComponentSite["children"][number] {
  const kind = ts.isJsxText(node) ? "text" : ts.isJsxExpression(node) ? "expression" :
    ts.isJsxFragment(node) ? "fragment" : "element"
  const span = location(node)
  // JSX 文本的前导空白也属于原文。getStart 会跳过它，纯空白节点会丢失位置。
  return { kind, span: kind === "text" ? { ...span, start: node.getFullStart() } : span }
}

export async function componentSites(project: Project, sdk: string, files: ts.SourceFile[], escaped: Set<Binding>, entries?: ControlFiles) {
  const elements: Element[] = []
  const objects = new Map<ts.Node, ts.ObjectLiteralExpression>()
  function visit(node: ts.Node) {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) elements.push(node)
    for (const child of node.childrenIter()) visit(child)
  }
  for (const file of files) visit(file)
  const components: ComponentSite[] = []
  const functions = new Map<ts.Node, SourceSpan>()
  const instances = new Map<ts.Node, { attributes: ComponentSite["attributes"], references: readonly SourceSpan[] }[]>()
  const controls = new Map<Element, ComponentSite>()
  const pageRoots = new Set<ts.Node>()
  const nonFlexParents = new Set<ts.Node>()
  const dialogs = new Map<Element, { site: ComponentSite, buttons: ComponentSite[] }>()
  const lists: Element[] = []
  const indexes = new Map<Element, "IndexList" | "IndexSection">()
  const tables: Element[] = []
  const trees: Element[] = []
  const values = new Map<ComponentProperty | ComponentSpread, ts.Node>()
  for (const element of elements) {
    const open = ts.isJsxElement(element) ? element.openingElement : element
    for (const attr of open.attributes.properties) {
      if (!ts.isJsxSpreadAttribute(attr) || !ts.isIdentifier(attr.expression)) continue
      const binding = await project.checker.getSymbolAtLocation(attr.expression)
      if (!binding || escaped.has(binding)) continue
      const decl = await binding.valueDeclaration?.resolve()
      if (decl && ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) &&
        decl.parent.flags & ts.NodeFlags.Const && decl.initializer && ts.isObjectLiteralExpression(decl.initializer) &&
        ts.isVariableStatement(decl.parent.parent) && !decl.parent.parent.modifiers) {
        objects.set(attr.expression, decl.initializer)
      }
    }
    const children = ts.isJsxElement(element) ? element.children.map(childSite) : []
    const { instance, ...binding } = await component(project, sdk, open.tagName, functions, entries)
    if (binding.origin.kind === "sdk") {
      if (binding.name === "Page") pageRoots.add(element)
      if (binding.name === "Wrap" || binding.name === "Stack") nonFlexParents.add(element)
      if (binding.name === "Expanded") {
        check(!nonFlexParents.has(element.parent), open.tagName, "Expanded 必须直接属于 Row 或 Column")
      }
    }
    const display = binding.origin.kind === "sdk" && ["Icon", "Image", "Button"].includes(binding.name)
    if (display && binding.name === "Button" && ts.isJsxElement(element) && element.children.length === 1) {
      const child = element.children[0]!
      const text = ts.isJsxExpression(child) ? child.expression : child
      if (text) checkLiteralLabel(text, "按钮正文须为有效的非空白文字")
    }
    const track = instance || display || binding.origin.kind === "sdk" && isControl(binding.name)
    const site = { span: location(element), tagSpan: location(open.tagName),
      ...binding, ...properties(open, objects, track ? values : undefined), children }
    components.push(site)
    if (instance && binding.origin.kind === "source") {
      const refs = binding.origin.references ?? []
      const uses = instances.get(instance) ?? []
      uses.push({ attributes: site.attributes, references: ts.isIdentifier(open.tagName) ? [site.tagSpan, ...refs] : refs })
      instances.set(instance, uses)
    }
    if (binding.origin.kind === "sdk" && (binding.name === "Column" || binding.name === "Button")) {
      controls.set(element, site)
    }
    // 仅跟随本层正文。另一弹窗的按钮、属性表达式和回调里的 JSX 不归属外层决定。
    if (display && binding.name === "Button" && dialogs.size) {
      for (let node = element.parent; ts.isJsxElement(node) || ts.isJsxFragment(node) || ts.isJsxExpression(node); node = node.parent) {
        if (!ts.isJsxElement(node)) continue
        const dialog = dialogs.get(node)
        if (dialog) {
          dialog.buttons.push(site)
          break
        }
      }
    }
    if (binding.origin.kind === "sdk" && isControl(binding.name)) {
      if (binding.name === "List") lists.push(element)
      else if (binding.name === "Dialog") dialogs.set(element, { site, buttons: [] })
      else if (binding.name === "IndexList" || binding.name === "IndexSection") indexes.set(element, binding.name)
      else if (binding.name === "Table") tables.push(element)
      else if (binding.name === "Tree") trees.push(element)
      else if (!isChoice(binding.name)) controls.set(element, site)
    }
  }
  return { components, values, controls, dialogs, lists, indexes, tables, trees, functions, instances, pageRoots }
}
