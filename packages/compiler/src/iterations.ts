import * as ts from "typescript/ast"
import type { Project, Symbol as Binding } from "typescript/async"
import { isArrayCallback, isArrayMember, memberName, readOnly, ungroup } from "./symbols.js"

const K = ts.SyntaxKind
type Bindings = ReadonlyMap<ts.Node, Binding>
type Loop = ts.ForStatement | ts.WhileStatement | ts.DoStatement

function numeric(node: ts.Expression) {
  const literal = ungroup(node)
  return ts.isNumericLiteral(literal) ? Number(literal.text) : undefined
}

// 步进必须读写同一计数变量。普通赋值的右侧还要核对 TS 绑定。
function unitStep(node: ts.Identifier) {
  const step = node.parent
  if (ts.isPostfixUnaryExpression(step) || ts.isPrefixUnaryExpression(step)) {
    if (step.operator === K.PlusPlusToken || step.operator === K.MinusMinusToken)
      return { read: node, down: step.operator === K.MinusMinusToken }
    return
  }
  if (!ts.isBinaryExpression(step) || step.left !== node) return
  const op = step.operatorToken.kind, rhs = ungroup(step.right)
  if (op === K.PlusEqualsToken || op === K.MinusEqualsToken) {
    if (numeric(rhs) === 1) return { read: node, down: op === K.MinusEqualsToken }
    return
  }
  if (op !== K.EqualsToken || !ts.isBinaryExpression(rhs) || numeric(rhs.right) !== 1) return
  const sign = rhs.operatorToken.kind, read = ungroup(rhs.left)
  if ((sign === K.PlusToken || sign === K.MinusToken) && ts.isIdentifier(read)) return { read, down: sign === K.MinusToken }
}

// 只追溯具名常量和末项下标，不能从字段名或可变的数字猜测数组来源。
async function boundOf(project: Project, names: Bindings, value: ts.Expression): Promise<number | "array" | undefined> {
  let bound = ungroup(value)
  const seen = new Set<ts.Node>()
  let last = false
  while (!seen.has(bound)) {
    seen.add(bound)
    if (ts.isIdentifier(bound)) {
      const variable = await names.get(bound)?.valueDeclaration?.resolve()
      if (!variable || !ts.isVariableDeclaration(variable) || !variable.initializer ||
        !ts.isVariableDeclarationList(variable.parent) || !(variable.parent.flags & ts.NodeFlags.Const)) return
      bound = ungroup(variable.initializer)
    } else if (!last && ts.isBinaryExpression(bound) && bound.operatorToken.kind === K.MinusToken && numeric(bound.right) === 1) {
      last = true
      bound = ungroup(bound.left)
    } else {
      const n = numeric(bound)
      if (n !== undefined && Number.isSafeInteger(n)) return last ? n - 1 : n
      const name = memberName(bound)
      const length = name?.text === "length" && names.get(name)
      if (length && await isArrayMember(project, length)) return "array"
      return
    }
  }
}

function enclosingLoop(step: ts.Node) {
  for (let child = step, loop = child.parent; loop; child = loop, loop = loop.parent) {
    if (ts.isFunctionLike(loop) || ts.isForOfStatement(loop) || ts.isForInStatement(loop)) return
    if (ts.isForStatement(loop)) return loop.initializer === child ? undefined : loop
    if (ts.isWhileStatement(loop) || ts.isDoStatement(loop)) return loop
  }
}

// 只采信循环本身或紧邻前一条语句声明的初值，避免中途改写。
async function initialValue(loop: Loop, symbol: Binding) {
  const initial = await symbol.valueDeclaration?.resolve()
  if (!initial || !ts.isVariableDeclaration(initial) || !ts.isVariableDeclarationList(initial.parent)) return
  const owner = initial.parent
  if (owner.declarations.at(-1) !== initial) return
  if (ts.isForStatement(loop) && loop.initializer) return owner === loop.initializer ? initial.initializer : undefined
  if (ts.isVariableStatement(owner.parent) && owner.parent.end === loop.pos) return initial.initializer
}

// 仅 && 两侧都是必要条件。将比较方向统一到计数变量在左，再核上下界。
function* conditions(condition: ts.Expression): Generator<ts.BinaryExpression> {
  const test = ungroup(condition)
  if (!ts.isBinaryExpression(test)) return
  if (test.operatorToken.kind === K.AmpersandAmpersandToken) {
    yield* conditions(test.left)
    yield* conditions(test.right)
  } else yield test
}

async function traverses(project: Project, names: Bindings, loop: Loop, node: ts.Identifier,
  counter: Binding, down: boolean, singleStep: boolean) {
  const condition = ts.isForStatement(loop) ? loop.condition : loop.expression
  if (!condition) return false
  let bounded = false
  const matches = (value: ts.Expression) => value === node.parent || names.get(value) === counter
  for (const test of conditions(condition)) {
    const left = ungroup(test.left), right = ungroup(test.right)
    const reversed = !matches(left)
    if (reversed && !matches(right)) continue
    const other = reversed ? left : right
    const op = test.operatorToken.kind
    const limit = await boundOf(project, names, other)
    if (limit === undefined) continue
    // 缓存的长度/末项是固定数字，循环中直接读取的数组长度仍可能改变。
    if (singleStep && (op === K.EqualsEqualsEqualsToken || op === K.EqualsEqualsToken) &&
      (typeof limit === "number" || ts.isIdentifier(other))) return false
    const less = op === K.LessThanToken || op === K.LessThanEqualsToken
    const greater = op === K.GreaterThanToken || op === K.GreaterThanEqualsToken
    const lowerBound = reversed ? less : greater
    const upperBound = reversed ? greater : less
    if (down) {
      if (lowerBound && limit === 0) bounded = true
      continue
    }
    if (!upperBound) continue
    if (limit === "array") bounded = true
    else if (singleStep) {
      const initial = await initialValue(loop, counter)
      const start = initial && await boundOf(project, names, initial)
      const strict = op === K.LessThanToken || op === K.GreaterThanToken
      if (typeof start === "number" && (strict ? start + 1 >= limit : start + 1 > limit)) return false
    }
  }
  if (!bounded || !down) return bounded
  const initial = await initialValue(loop, counter)
  return !!initial && await boundOf(project, names, initial) === "array"
}

// 回调身份只沿原形参及具名常量传播。判空和读取不改绑；有写入的形参不能靠初值推断。
function collectCallbacks(names: Bindings, callbacks: Map<ts.Node, ts.ParameterDeclaration>) {
  const params = new Map<Binding, ts.ParameterDeclaration>()
  for (const [name, symbol] of names) {
    const owner = name.parent
    if (ts.isParameterDeclaration(owner) && owner.name === name && !owner.dotDotDotToken) {
      params.set(symbol, owner)
    } else if (params.has(symbol) && !readOnly(name)) params.delete(symbol)
  }
  for (const [name, symbol] of names) {
    const param = params.get(symbol)
    if (!param) continue
    let value = name
    while (ts.isParenthesizedExpression(value.parent)) value = value.parent
    const alias = value.parent
    if (ts.isCallExpression(alias)) {
      callbacks.set(param.name, param)
      callbacks.set(name, param)
    } else if (ts.isVariableDeclaration(alias) && alias.initializer === value && ts.isIdentifier(alias.name) &&
      ts.isVariableDeclarationList(alias.parent) && alias.parent.flags & ts.NodeFlags.Const) {
      const binding = names.get(alias.name)
      if (binding) params.set(binding, param)
    }
  }
}

// 局部对象也可标注为标准构造器。接收者和静态方法须同时来自标准库。
export async function standardStatic(project: Project, names: Bindings, member: ts.Node, method: Binding,
  name: "Array" | "Promise") {
  if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) return false
  const receiver = names.get(ungroup(member.expression))
  if (receiver?.name !== name) return false
  const declaration = await receiver.valueDeclaration?.resolve()
  if (!declaration || !await project.program.isSourceFileDefaultLibrary(declaration.getSourceFile())) return false
  const owner = (await method.valueDeclaration?.resolve())?.parent
  return !!owner && ts.isInterfaceDeclaration(owner) && owner.name.text === name + "Constructor" &&
    project.program.isSourceFileDefaultLibrary(owner.getSourceFile())
}

export async function collectIterations(project: Project, names: Bindings, iterations: Set<ts.Node>,
  callbacks: Map<ts.Node, ts.ParameterDeclaration>) {
  collectCallbacks(names, callbacks)
  const writes = new Map<Binding, ts.Node | undefined>()
  for (const [node, symbol] of names) {
    const member = node.parent
    if (memberName(member) === node) {
      const repeated = symbol.name === "from" ? await standardStatic(project, names, member, symbol, "Array") :
        await isArrayCallback(project, symbol)
      if (repeated) iterations.add(member)
    }
    if (!readOnly(node)) writes.set(symbol, writes.has(symbol) ? undefined : node)
  }
  for (const [node, symbol] of names) {
    if (!ts.isIdentifier(node)) continue
    const step = unitStep(node)
    if (!step || names.get(step.read) !== symbol) continue
    const loop = enclosingLoop(node.parent)
    if (!loop || iterations.has(loop)) continue
    const singleStep = writes.get(symbol) === node && !ts.isDoStatement(loop)
    if (await traverses(project, names, loop, node, symbol, step.down, singleStep)) iterations.add(loop)
  }
}
