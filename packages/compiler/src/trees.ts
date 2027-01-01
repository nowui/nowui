import * as ts from "typescript/ast"
import { IndexKind, TypeFlags, type Project, type Symbol as Binding } from "typescript/async"
import { check, location } from "./api/source.js"
import type { Element } from "./components.js"
import type { SourceSpan, TreeSite } from "./facts.js"
import { checkRowParameter, collectionSource, listInput, literalKey } from "./lists.js"
import { isArrayMember, memberName, ungroup } from "./symbols.js"

interface Uses {
  references: ReadonlyMap<Binding, readonly ts.Node[]>
  iterations: ReadonlySet<ts.Node>
}
const writes = new Set(["copyWithin", "fill", "pop", "push", "reverse", "shift", "sort", "splice", "unshift"])
type Pending = Map<ts.Identifier, "array" | "item">

// 括号和类型标注不改变原接收者，数组方法仍按内层成员核实。
function wrapped(node: ts.Node) {
  return ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isAssertionExpression(node)
}

// 只进入已在标准库核实的数组回调。reduce 的首参是累积值，行和原数组各后移一位。
function followCallback(pending: Pending, method: string, argument: ts.Expression) {
  const fn = ungroup(argument)
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return
  const index = method === "reduce" || method === "reduceRight" ? 1 : 0
  const row = fn.parameters[index]?.name
  const rows = fn.parameters[index + 2]?.name
  if (row && ts.isIdentifier(row)) pending.set(row, "item")
  if (rows && ts.isIdentifier(rows)) pending.set(rows, "array")
}

// const 只固定绑定。沿同一数组、直接下标和选中的子数组检查原位改写，忽略其他字段。
async function checkFixed(project: Project, { references, iterations }: Uses, source: ts.Expression,
  parameter: ts.Identifier, key: string, children: string) {
  const pending: Pending = new Map([[parameter, "item"]])
  if (ts.isIdentifier(source)) pending.set(source, "array")
  for (const [binding, origin] of pending) {
    const symbol = await project.checker.getSymbolAtLocation(binding)
    check(symbol, binding, "无法核实树节点绑定")
    uses: for (const use of references.get(symbol) ?? []) {
      let role: "array" | "item" | "value" = origin
      let member = false
      for (let node = use; ; node = node.parent) {
        const parent = node.parent
        if (wrapped(parent)) continue
        const write = ts.isBinaryExpression(parent) && parent.left === node && ts.isAssignmentOperator(parent.operatorToken.kind) ||
          ts.isDeleteExpression(parent) || ts.isPostfixUnaryExpression(parent) || ts.isPrefixUnaryExpression(parent) &&
          (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)
        // 重绑局部变量没有改动原数组，不能再沿新值认定它属于本树。
        if (write && !member) break uses
        check(!write, parent, "固定树的行键和层级不能改写")
        if (role === "value") break
        if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(parent.name))
          pending.set(parent.name, role)
        if (role === "array" && ts.isForOfStatement(parent) && parent.expression === node &&
          ts.isVariableDeclarationList(parent.initializer)) {
          const row = parent.initializer.declarations[0]?.name
          if (row && ts.isIdentifier(row)) pending.set(row, "item")
        }
        if (!(ts.isElementAccessExpression(parent) || ts.isPropertyAccessExpression(parent)) || parent.expression !== node) break
        member = true
        const name = memberName(parent)
        let method: ts.Node = parent
        while (wrapped(method.parent)) method = method.parent
        const call = method.parent
        if (role === "array" && name && ts.isCallExpression(call) && call.expression === method) {
          if (writes.has(name.text)) {
            const symbol = await project.checker.getSymbolAtLocation(name)
            check(!symbol || !await isArrayMember(project, symbol), call, "固定树的原数组不能改写")
          } else if (iterations.has(parent) && call.arguments[0]) {
            followCallback(pending, name.text, call.arguments[0])
          }
          break
        }
        if (role === "array") role = name?.text === "length" ? "value" : "item"
        else if (name?.text === children) role = "array"
        else if (name?.text === key) role = "value"
        else break
      }
    }
  }
}

// 仅进入 childrenKey 选中的原数组。各层共享行键，直接父项由进入的数组确定。
export function* treeItems(array: ts.ArrayLiteralExpression, key: string, children: string) {
  const keys = new Map<string, SourceSpan>()
  const stack: { array: ts.ArrayLiteralExpression; next: number; parentKeySpan?: SourceSpan }[] = [{ array, next: 0 }]
  while (stack.length) {
    const frame = stack[stack.length - 1]!
    const item = frame.array.elements[frame.next++]
    if (!item) {
      stack.pop()
      continue
    }
    check(ts.isObjectLiteralExpression(item), item, "固定树须直接声明节点")
    let id: ts.PropertyAssignment | undefined
    let branch: ts.PropertyAssignment | undefined
    for (const prop of item.properties) {
      check(!ts.isSpreadAssignment(prop) && !ts.isComputedPropertyName(prop.name), prop, "无法核实展开或计算属性中的树节点")
      if (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) continue
      const name = prop.name.text
      if (name !== key && name !== children) continue
      check(ts.isPropertyAssignment(prop), prop, "请直接声明树节点的行键和子数组")
      if (name === key) id = prop
      else branch = prop
    }
    check(id, item, "树节点缺少行键")
    check(ts.isStringLiteral(id.initializer) && id.initializer.text.isWellFormed(),
      id.initializer, "固定树行键须为有效的字符串字面量")
    const keySpan = literalKey(id.initializer, keys)
    check(branch, item, "树节点缺少子数组")
    const nested = branch.initializer
    check(ts.isArrayLiteralExpression(nested), nested, "固定树须直接声明子数组")
    const { parentKeySpan } = frame
    const site = { span: location(item), keyFieldSpan: location(id.name), keySpan,
      childrenFieldSpan: location(branch.name), childrenSpan: location(nested), ...(parentKeySpan && { parentKeySpan }) }
    yield { item, id, value: id.initializer, branch, site }
    if (nested.elements.length) stack.push({ array: nested, next: 0, parentKeySpan: keySpan })
  }
}

export async function checkTrees(project: Project, target: "web" | "app", elements: readonly Element[], uses: Uses) {
  const trees: TreeSite[] = []
  for (const element of elements) {
    check(target === "web", element, "Tree 仅支持 Web")
    const { items, key, open, fn, parameter } = listInput(element)
    const attr = open.attributes.properties.find(a => ts.isJsxAttribute(a) && ts.isIdentifier(a.name) && a.name.text === "childrenKey")
    const children = attr && ts.isJsxAttribute(attr) && attr.initializer
    check(children && ts.isStringLiteral(children) && children.text && children.text !== "__proto__",
      attr ?? open, "childrenKey 须直接写出子数组字段名")
    check(key.text !== "__proto__" && key.text !== children.text, key, "行键与子数组须来自不同的原字段")
    const { array, source, site, row, fieldOf, stringField } = await collectionSource(project, items, key)
    check(array, items, "固定树需要直接数组或其常量绑定")
    const id = await stringField(key)
    const branch = await fieldOf(children)
    const child = await project.checker.getIndexTypeOfType(branch.value, IndexKind.Number)
    check(child && !(child.flags & (TypeFlags.Any | TypeFlags.Unknown)) &&
      await project.checker.isArrayType(branch.value) && await project.checker.isTypeAssignableTo(child, row),
      children, "子数组须包含本集合的同类行")
    await checkRowParameter(project, parameter, [[key, id], [children, branch.declaration]])
    const nodes = Array.from(treeItems(array, key.text, children.text), item => item.site)
    await checkFixed(project, uses, source, parameter, key.text, children.text)
    const declarations = ts.isPropertySignatureDeclaration(id) ? [location(id.name)] :
      nodes.filter(n => !n.parentKeySpan).map(n => n.keyFieldSpan)
    check(declarations.length, key, "无法核实树节点的行键声明")
    trees.push({ span: location(element), ...site, declarations, callbackSpan: location(fn), rowSpan: location(parameter),
      childrenKey: children.text, childrenKeySpan: location(children), arraySpan: location(array), nodes })
  }
  return trees
}
