import * as ts from "typescript/ast"
import type { Project, Symbol as Binding } from "typescript/async"
import { ApiError, location, paths } from "./api/source.js"
import type { RequestSite, SourceSpan } from "./facts.js"
import { original, outer } from "./pages.js"
import { memberName, ungroup, wrapped } from "./symbols.js"

type Origin = RequestSite["origins"][number]
export type EventHandler = ts.Node | { event: SourceSpan, references: SourceSpan[], argument: ts.Identifier, target: Binding }
type Roots = Record<Exclude<Origin["kind"], "event">, Iterable<ts.Node>> & {
  event: Iterable<EventHandler>
  aggregates?: ReadonlySet<ts.CallExpression>
  navigationWaits?: ReadonlyMap<ts.CallExpression, ts.AwaitExpression>
} | { consumer: Iterable<ts.Node> }
type Step = { call: ts.CallExpression, target: ts.Expression, row?: ts.Node }
type Callbacks = ReadonlyMap<ts.Node, ts.ParameterDeclaration>
type Lost = ts.CallExpression | ts.AwaitExpression
type Edge = { call: ts.CallExpression, from?: Edge, argument?: ts.Expression, lost: Lost | undefined }
type Work = { node: ts.Node, from?: Edge, row?: ts.Node }

// 定义函数和传递引用都不会运行函数体。只追实际调用、直接返回的 render 及其可定位的绑定。
async function body(project: Project, node: ts.Node, references?: SourceSpan[]) {
  const seen = new Set<ts.Node>()
  while (!seen.has(node) && paths.has(node.getSourceFile())) {
    seen.add(node)
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) ||
      ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node.asteriskToken ? undefined : node.body
    if (ts.isPropertyAssignment(node)) node = node.initializer
    else if (ts.isShorthandPropertyAssignment(node)) node = node.name
    else if (wrapped(node)) node = node.expression
    else if (ts.isVariableDeclaration(node) && node.initializer &&
      ts.isVariableDeclarationList(node.parent) && node.parent.flags & ts.NodeFlags.Const) node = node.initializer
    else {
      const name = ts.isPropertyAccessExpression(node) ? node.name : node
      if (!ts.isIdentifier(name)) break
      const declaration = await original(project, name)
      if (!declaration) break
      references?.push(location(name))
      node = declaration
    }
  }
}

function trace(edge?: Edge) {
  const via: Edge[] = []
  for (; edge; edge = edge.from) via.push(edge)
  return via.reverse()
}

function unused(parent: ts.Node) {
  return ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)
}

// 先记下丢弃点，只有沿真实调用抵达已核请求或结果导航才报错。同步函数只有直接返回原值才能传递这项依据。
function discarded(block: ts.Node, call: ts.CallExpression, from: Edge | undefined,
  aggregates?: ReadonlySet<ts.CallExpression>): Lost | undefined {
  let value = outer(call)
  if (ts.isArrayLiteralExpression(value.parent)) {
    const use = outer(value.parent).parent
    // await 数组仍得到数组。若还要交给其他调用或保存，不能断言元素未被等待。
    if (ts.isAwaitExpression(use) && unused(outer(use).parent)) return use
    if (ts.isCallExpression(use) && aggregates?.has(use)) {
      call = use
      value = outer(call)
    }
  }
  const parent = value.parent
  if (unused(parent)) return call
  if (!from?.lost) return
  const owner = block.parent
  if (ts.isReturnStatement(parent) || value === block && ts.isArrowFunction(owner) ||
    ts.isFunctionLikeDeclaration(owner) && owner.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return from.lost
}

function missingWait(root: ts.Node, path: Edge[], operation: ts.CallExpression | ts.AwaitExpression, lost: Lost) {
  const related = [new ApiError(location(root), "此处注册了动作").diagnostic]
  for (const step of path) if (step.call !== lost)
    related.push(new ApiError(location(step.call), "经此处触发调用").diagnostic)
  if (ts.isAwaitExpression(operation)) {
    related.push(new ApiError(location(operation), "此处等待目标页返回结果").diagnostic)
    return new ApiError(location(lost), ts.isAwaitExpression(lost)
      ? "直接 await 数组不会等待其中的导航动作完成" : "动作丢弃了等待导航结果的异步调用",
      "请用 await 等待导航动作完成，或将 Promise 返回给上层动作。", related).diagnostic
  }
  if (lost !== operation) related.push(new ApiError(location(operation), "此处发起请求").diagnostic)
  if (ts.isAwaitExpression(lost)) return new ApiError(location(lost), "直接 await 数组不会等待其中的异步请求完成",
    "请分别等待每次请求，或用 await Promise.all(...) 等待相互独立的操作。", related).diagnostic
  return new ApiError(location(lost), "动作丢弃了异步请求的返回结果",
    "请用 await 等待完成，或将 Promise 返回给上层动作。", related).diagnostic
}

// 只用已经沿 TS 绑定走过的调用和转交实参。括号和接收者都不能代替被调标识符。
function reference(expression: ts.Expression) {
  while (wrapped(expression)) expression = expression.expression
  const name = ts.isPropertyAccessExpression(expression) ? expression.name : expression
  if (ts.isIdentifier(name)) return location(name)
}

function callSite({ call, argument }: Edge, aliases: ReadonlyMap<ts.Node, readonly SourceSpan[]>) {
  const span = location(call)
  const calleeReferences = aliases.get(call.expression)
  const argumentReferences = argument && aliases.get(argument)
  const callee = calleeReferences?.[0] ?? reference(call.expression)
  const argumentSpan = argumentReferences?.[0] ?? (argument && reference(argument))
  return { ...span, ...(callee && callee.start !== span.start && { calleeSpan: callee }),
    ...(calleeReferences && { calleeReferences }),
    ...(argumentSpan && { argumentSpan }), ...(argumentReferences && { argumentReferences }) }
}

function steps(block: ts.Node, iterations: Set<ts.Node>) {
  const calls: Step[] = []
  function visit(node: ts.Node, row?: ts.Node) {
    if (ts.isFunctionLike(node) || ts.isTypeNode(node)) return
    if (ts.isCallExpression(node)) {
      const method = ungroup(node.expression)
      const first = node.arguments[0]
      // 已核的 Array.from 在第二个实参接收映射函数。展开参数无法确定位置。
      const callback = iterations.has(method) && first && !ts.isSpreadElement(first) &&
        (memberName(method)?.text === "from" ? node.arguments[1] : first)
      if (callback) calls.push({ call: node, target: callback, row: method })
      else calls.push({ call: node, target: node.expression, ...(row && { row }) })
    }
    const iteration = ts.isForOfStatement(node) || ts.isForInStatement(node) ||
      ((ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) && iterations.has(node))
    for (const child of node.childrenIter()) {
      const repeated = iteration && (node.statement === child || (ts.isForStatement(node) && node.incrementor === child))
      visit(child, repeated ? node : row)
    }
  }
  visit(block)
  return calls
}

// 数组方法触发的是行回调，不把 map 自己的参数错当成行实参。
function* argumentPairs(call: ts.CallExpression, block: ts.Node, callbacks: Callbacks) {
  const owner = block.parent
  if (!ts.isFunctionLikeDeclaration(owner)) return
  const first = owner.parameters[0]?.name
  const offset = first && ts.isIdentifier(first) && first.text === "this" ? 1 : 0
  for (const [index, argument] of call.arguments.entries()) {
    if (ts.isSpreadElement(argument)) break
    const parameter = owner.parameters[index + offset]
    if (parameter && callbacks.has(parameter.name)) yield { parameter, argument }
  }
}

export async function checkEvaluation(project: Project, navigations: Set<ts.Node>, iterations: Set<ts.Node>,
  callbacks: Callbacks, requests: Map<ts.CallExpression, SourceSpan>, roots: Roots,
  setters?: ReadonlySet<ts.Node>) {
  const sites = new Map([...requests].map(([call, span]) => [call, { span, origins: [] as Origin[] }]))
  const bodies = new Map<ts.Node, ts.Node | undefined>()
  const graph = new Map<ts.Node, Step[]>()
  const eager = new Set<ts.Node>()
  const repeated = new Set<ts.Node>()
  // 同一次解析分别保留被调函数与回调实参的转交引用，不为每个下游请求重复查符号。
  const handlers = new Map<ts.Node, { event?: SourceSpan, references: SourceSpan[], target?: Binding }>()
  const aliases = new Map<ts.Node, SourceSpan[]>()
  const waits = "event" in roots ? roots.navigationWaits : undefined
  const track = (sites.size > 0 || !!waits?.size) && "event" in roots
  const aggregates = track ? roots.aggregates : undefined
  let unhandled: ApiError["diagnostic"] | undefined
  let navigationError: ApiError["diagnostic"] | undefined
  if (track) for (const root of roots.event) {
    if ("event" in root) handlers.set(root.argument, {
      event: root.event, references: [...root.references, location(root.argument)], target: root.target,
    })
    else handlers.set(root, { references: [] })
  }

  async function resolve(node: ts.Node) {
    if (!bodies.has(node)) {
      const handler = handlers.get(node)
      const refs = track && ts.isCallExpression(node.parent) ? [] : handler?.references
      const start = handler?.target ? await handler.target.valueDeclaration?.resolve() : node
      bodies.set(node, start && await body(project, start, refs))
      if (refs && refs.length > 1) aliases.set(node, refs)
    }
    return bodies.get(node)
  }

  function calls(block: ts.Node) {
    let edges = graph.get(block)
    if (!edges) {
      edges = steps(block, iterations)
      graph.set(block, edges)
    }
    return edges
  }

  // 一次只跟随一个实际回调。闭包沿词法归属，转交沿同一实参位置。
  // 同一函数体只区分普通、丢弃和逐项三种情形，递归互传不会展开所有调用链。
  async function forward(pending: Work[], block: ts.Node, parameter: ts.ParameterDeclaration,
    value: ts.Expression, from: Edge, row?: ts.Node) {
    const first: Edge = { ...from, argument: value }
    const queue = [{ block, parameter, from: first, row }]
    const ordinary = new Map<ts.ParameterDeclaration, Set<ts.Node>>()
    const dropped = new Map<ts.ParameterDeclaration, Set<ts.Node>>()
    const perRow = new Map<ts.ParameterDeclaration, Set<ts.Node>>()
    for (const item of queue) {
      const reached = item.row ? perRow : item.from.lost ? dropped : ordinary
      const seen = reached.get(item.parameter) ?? new Set<ts.Node>()
      if (seen.has(item.block)) continue
      seen.add(item.block)
      reached.set(item.parameter, seen)
      for (const step of calls(item.block)) {
        const owner = item.parameter.parent
        const target = ungroup(step.target)
        const edge = { call: step.call, from: item.from,
          lost: track ? discarded(item.block, step.call, item.from, aggregates) : undefined }
        const loop = item.row ?? step.row
        if (callbacks.get(target) === item.parameter) {
          pending.push({ node: value, from: edge, ...(loop && { row: loop }) })
          continue
        }
        const inner = await resolve(step.target)
        if (!inner) continue
        if (owner !== inner.parent && owner.getSourceFile() === inner.getSourceFile() &&
          owner.pos < inner.pos && inner.end <= owner.end)
          queue.push({ block: inner, parameter: item.parameter, from: edge, row: loop })
        if (step.target !== step.call.expression) continue
        for (const pair of argumentPairs(step.call, inner, callbacks)) {
          if (callbacks.get(ungroup(pair.argument)) === item.parameter)
            queue.push({ block: inner, parameter: pair.parameter, from: { ...edge, argument: pair.argument }, row: loop })
        }
      }
    }
  }

  function reject(call: ts.CallExpression, from: Edge | undefined, reason: string, origin?: ts.Node, perRow = false) {
    const via = trace(from).map(step => location(step.call))
    if (origin) via.unshift(location(origin))
    const hint = perRow ? "请先汇集同一批输入，再发起一次请求。" :
      "请将操作放入事件或生命周期回调，不要在求值时立即调用。"
    throw new ApiError(location(call), reason, hint, via.map(span =>
      new ApiError(span, "经此处触发调用").diagnostic))
  }

  async function walk(kind: Origin["kind"] | "consumer", root: ts.Node) {
    const triggered = kind === "event" || kind === "lifecycle"
    const evaluating = !triggered && kind !== "consumer"
    const visited = triggered ? new Set<ts.Node>() : eager
    const dropped = new Set<ts.Node>()
    const reported = new Set<ts.CallExpression>()
    const pending: Work[] = [{ node: root }]
    for (const { node, from, row } of pending) {
      // 传递更新函数不算写入。只有真正调用它的路径才会把它加入队列。
      if (evaluating && from && setters?.has(node))
        reject(from.call, from.from, "页面或组件求值时不能更新状态")
      const block = ts.isSourceFile(node) ? node : await resolve(node)
      if (!block) continue
      const seen = row ? repeated : triggered && from?.lost ? dropped : visited
      if (from && from.call.expression === node && !seen.has(node)) {
        seen.add(node)
        for (const { parameter, argument } of argumentPairs(from.call, block, callbacks)) {
          if (callbacks.has(ungroup(argument))) continue
          if ((evaluating && setters?.has(argument)) || await resolve(argument))
            await forward(pending, block, parameter, argument, from, row)
        }
      }
      if (seen.has(block)) continue
      seen.add(block)
      for (const step of calls(block)) {
        const call = step.call
        const loop = row ?? step.row
        const site = sites.get(call)
        const edge = { call, ...(from && { from }), lost: triggered ? discarded(block, call, from, aggregates) : undefined }
        if (navigations.has(call)) {
          if (evaluating) reject(call, from, "页面或组件求值时不能导航")
          const wait = waits?.get(call)
          if (wait && edge.lost) navigationError ??= missingWait(root, trace(from), wait, edge.lost)
          continue
        }
        if (site) {
          if (loop || kind === "row") reject(call, from, "不能按行分别发起请求", loop ?? root, true)
          if (evaluating) reject(call, from, "页面或组件求值时不能发起请求", root)
          if (kind === "consumer") continue
          const handler = kind === "event" ? handlers.get(root) : undefined
          const refs = handler?.references
          const path = trace(from)
          if (edge.lost) unhandled ??= missingWait(root, path, call, edge.lost)
          // 同一触发点的第二次调用也须核等待，但每处请求仍只交一条可达路径。
          if (reported.has(call)) continue
          reported.add(call)
          const via = path.map(step => callSite(step, aliases))
          const origin = { kind, span: handler?.event ?? location(root), via }
          site.origins.push(refs && refs.length && (refs.length > 1 || refs[0]!.end !== root.end)
            ? { ...origin, handlerReferences: refs } : origin)
          continue
        }
        pending.push({ node: step.target, from: edge, ...(loop && { row: loop }) })
      }
    }
  }
  if ("consumer" in roots) {
    for (const root of roots.consumer) await walk("consumer", root)
  } else for (const kind of ["row", "setup", "render", "lifecycle", "event"] as const) {
    if (!track && (kind === "event" || kind === "lifecycle")) continue
    for (const root of kind === "event" ? handlers.keys() : roots[kind]) await walk(kind, root)
  }
  return { requests: [...sites.values()], unhandled, navigationError }
}
