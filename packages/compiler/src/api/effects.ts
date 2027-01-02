import * as ts from "typescript/ast"
import { ungroup } from "../symbols.js"
import type { Bindings } from "./bindings.js"
import { ApiError, check, fail, location } from "./source.js"

const mutations = new Set(["update", "insert", "delete"])
const terminals = new Set(["one", "list", "page", "cursorPage", "takePer"])
const steps = new Set(["from", "where", "wherePresent", "whereExists", "orderBy", "groupBy", "limit"])

// 只跟踪从 SDK 的 db.select 出发的描述。诊断丢弃的分支，不把它并入实际返回链。
function querySource(bindings: Bindings, locals: ReadonlySet<string>, value: ts.Expression) {
  while (ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression)) {
    const method = value.expression
    if (method.name.text === "select") return bindings.sdkExport(method.expression) === "db"
    if (!steps.has(method.name.text)) return false
    value = method.expression
  }
  return locals.size > 0 && ts.isIdentifier(value) && locals.has(bindings.symbol(value))
}

function write(bindings: Bindings, node: ts.Node) {
  if (ts.isPropertyAccessExpression(node) && bindings.sdkExport(node.expression) === "db") {
    return node.name.text
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) &&
    bindings.sdkExport(node.expression) === "db") return node.argumentExpression.text
}

function calledMethod(value: ts.Expression, count?: number) {
  const call = ungroup(value)
  if (!ts.isCallExpression(call) || call.questionDotToken ||
    (count !== undefined && call.arguments.length !== count)) return
  const target = ungroup(call.expression)
  if (ts.isPropertyAccessExpression(target) && !target.questionDotToken) return target
}

function updateStart(bindings: Bindings, step: ts.PropertyAccessExpression) {
  while (step.name.text === "where" || step.name.text === "set") {
    const previous = calledMethod(step.expression)
    if (!previous) return
    step = previous
  }
  if (write(bindings, step) === "update") return step
}

export function checkUpdateEnd(bindings: Bindings, value: ts.Expression) {
  const end = calledMethod(value)
  if (!end || end.name.text === "execute") return
  const start = updateStart(bindings, end)
  if (!start) return
  const suggestion = "请从 db.update 连续写完 set 和 where，并以一次 .execute() 结束。"
  if (start === end) fail(start, "集合更新缺少 .execute()", suggestion)
  throw new ApiError(location(end.name), "集合更新在此停止，缺少 .execute()", suggestion, [
    { code: "NUI1001", severity: "message", span: location(start), message: "集合更新从此处开始", suggestion },
  ])
}

// 只补充已被拒绝的多语句诊断。每条 where 链独立计数，遇到分支或未知调用就停止证明。
export function checkUpdateAliases(bindings: Bindings, block: ts.Block) {
  const aliases = new Map<string, { first?: ts.Node }>()
  for (const step of block.statements) {
    if (ts.isVariableStatement(step) && (step.declarationList.flags & ts.NodeFlags.Const)) {
      for (const declaration of step.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) return
        const value = ungroup(declaration.initializer)
        const key = bindings.symbol(declaration.name)
        if (ts.isIdentifier(value)) {
          const source = aliases.get(bindings.symbol(value))
          if (!source) return
          aliases.set(key, source)
        } else {
          const end = calledMethod(value)
          if (end?.name.text !== "where" || !updateStart(bindings, end)) return
          aliases.set(key, {})
        }
      }
      continue
    }
    if (!ts.isExpressionStatement(step)) return
    const method = calledMethod(step.expression, 0)
    if (method?.name.text !== "execute") return
    const target = ungroup(method.expression)
    if (!ts.isIdentifier(target)) return
    const source = aliases.get(bindings.symbol(target))
    if (!source) return
    if (source.first) {
      throw new ApiError(location(method.name), "同一集合更新在当前路径上重复调用了 .execute()",
        "请保留一条直接执行的更新链。", [
          { code: "NUI1001", severity: "message", span: location(source.first),
            message: "此处首次调用 .execute()", suggestion: "核对两处引用的同一条更新链。" },
        ])
    }
    source.first = method.name
  }
}

// 先沿实际调用和具名回调找写入点。只有后续的完整语法和语义核对才能放行查询。
export function checkReadOnly(bindings: Bindings, body: ts.Block) {
  // 同一函数可能先单独调用，后又在循环内调用。两种路径分别只检查一次。
  const visited = new Set<ts.FunctionDeclaration>()
  const repeated = new Set<ts.FunctionDeclaration>()
  let perItem: ApiError | undefined
  const path: ts.Node[] = []
  const queries = new Set<string>()
  const unused = new Map<string, ts.Expression>()
  let dropped: ts.Expression | undefined

  function follow(node: ts.Node, loop?: ts.Node) {
    if (!ts.isIdentifier(node)) return
    const fn = bindings.declaration(node)?.parent
    const seen = loop ? repeated : visited
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body || seen.has(fn)) return
    check(path.length < 32, node, "查询调用链超过 32 层，无法核实全部效果")
    seen.add(fn)
    path.push(node)
    visit(fn.body, loop)
    path.pop()
  }

  function visit(node: ts.Node, loop?: ts.Node) {
    const name = write(bindings, node)
    if (name && mutations.has(name)) {
      throw new ApiError(location(node), `查询不能直接或间接使用 db.${name}`,
        "移除写入或移至单独授权的命令。", path.map(site => ({
          code: "NUI1001", severity: "message", span: location(site),
          message: `查询经过 ${site.getText()}`, suggestion: "核对调用方及被调函数的实际用途。",
        })))
    }
    let callback: ts.Expression | undefined
    if (ts.isCallExpression(node)) {
      const method = ungroup(node.expression)
      if (loop && !perItem && ts.isPropertyAccessExpression(method) &&
        terminals.has(method.name.text) && querySource(bindings, queries, method.expression)) {
        // 继续检查剩余调用，查询夹写的诊断优先。
        perItem = new ApiError(location(method.name), "遍历中逐项执行数据库查询会产生 N+1 访问",
          "请先收集键并在遍历外一次查询，再按键在内存中对齐结果。",
          [loop, ...path].map(site => ({
            code: "NUI1001", severity: "message", span: location(site),
            message: site === loop ? "此处触发逐项遍历" : `查询经过 ${site.getText()}`,
            suggestion: "核对每次遍历触发的查询。",
          })))
      }
      follow(method, loop)
      if (bindings.isArrayCallback(method)) callback = node.arguments[0]
      for (const argument of node.arguments) {
        follow(ungroup(argument), argument === callback ? method : undefined)
      }
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
      ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) &&
      querySource(bindings, queries, node.initializer)) {
      const key = bindings.symbol(node.name)
      queries.add(key)
      unused.set(key, node.initializer)
    }
    if (unused.size && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      unused.delete(bindings.symbol(node.expression))
    }
    if (!dropped && ts.isExpressionStatement(node)) {
      let value = node.expression
      while (ts.isVoidExpression(value) || ts.isParenthesizedExpression(value)) value = value.expression
      if (ts.isCallExpression(value) && querySource(bindings, queries, value)) dropped = value
    }
    // 集合表达式自身只求值一次，只有循环体按项执行。
    const iteration = ts.isForOfStatement(node) || ts.isForInStatement(node) ||
      ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)
    for (const child of node.childrenIter()) {
      if (iteration && child === node.statement) visit(child, node)
      else if (callback && child === callback && ts.isCallExpression(node)) {
        const value = ungroup(callback)
        // 直接传入的函数体按项执行；求出回调的表达式本身只求值一次。
        visit(value, ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? ungroup(node.expression) : loop)
      } else if (ts.isFunctionLike(child)) visit(child)
      else visit(child, loop)
    }
  }

  visit(body)
  if (perItem) throw perItem
  const lost = dropped ?? unused.values().next().value
  if (lost) fail(lost, "此查询步骤返回了新描述，丢弃结果会丢失该步骤",
    "请从 db.select 连续写到查询终点，保留每个条件和排序的返回值。")
}
