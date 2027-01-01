import * as ts from "typescript/ast"
import type { Project, Symbol as Binding } from "typescript/async"
import { isArrayMember, memberName, ungroup } from "./symbols.js"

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
async function arrayBound(project: Project, names: Bindings, value: ts.Expression) {
  let bound = ungroup(value)
  const seen = new Set<ts.Node>()
  let last = false
  while (!seen.has(bound)) {
    seen.add(bound)
    if (ts.isIdentifier(bound)) {
      const variable = await names.get(bound)?.valueDeclaration?.resolve()
      if (!variable || !ts.isVariableDeclaration(variable) || !variable.initializer ||
        !ts.isVariableDeclarationList(variable.parent) || !(variable.parent.flags & ts.NodeFlags.Const)) return false
      bound = ungroup(variable.initializer)
    } else if (!last && ts.isBinaryExpression(bound) && bound.operatorToken.kind === K.MinusToken && numeric(bound.right) === 1) {
      last = true
      bound = ungroup(bound.left)
    } else {
      const name = memberName(bound)
      if (name?.text !== "length") return false
      const length = names.get(name)
      return !!length && isArrayMember(project, length)
    }
  }
  return false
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

async function traverses(project: Project, names: Bindings, loop: Loop, node: ts.Identifier, counter: Binding, down: boolean) {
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
    const limit = numeric(other)
    if ((op === K.EqualsEqualsEqualsToken || op === K.EqualsEqualsToken) && limit !== undefined) return false
    const less = op === K.LessThanToken || op === K.LessThanEqualsToken
    const greater = op === K.GreaterThanToken || op === K.GreaterThanEqualsToken
    const lowerBound = reversed ? less : greater
    const upperBound = reversed ? greater : less
    if (down) {
      if (lowerBound && limit === 0) bounded = true
      continue
    }
    if (!upperBound) continue
    if (limit !== undefined) {
      // 同时受固定数字限制时，只有允许至少两项才算逐行。
      const initial = await initialValue(loop, counter)
      const start = initial && numeric(initial)
      const strict = op === K.LessThanToken || op === K.GreaterThanToken
      if (start !== undefined && (strict ? start + 1 >= limit : start + 1 > limit)) return false
    } else if (await arrayBound(project, names, other)) bounded = true
  }
  if (!bounded || !down) return bounded
  const initial = await initialValue(loop, counter)
  return !!initial && arrayBound(project, names, initial)
}

export async function collectCountedLoops(project: Project, names: Bindings, iterations: Set<ts.Node>) {
  for (const [node, symbol] of names) {
    if (!ts.isIdentifier(node)) continue
    const step = unitStep(node)
    if (!step || names.get(step.read) !== symbol) continue
    const loop = enclosingLoop(node.parent)
    if (loop && !iterations.has(loop) && await traverses(project, names, loop, node, symbol, step.down))
      iterations.add(loop)
  }
}
