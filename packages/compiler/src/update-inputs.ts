import * as ts from "typescript/ast"
import type { ConsumerInstallation } from "./consumer.js"
import type { ConsumerCall, ConsumerFacts, SourceSpan } from "./facts.js"
import { location } from "./api/source.js"
import { wrapped } from "./symbols.js"

type Assignment = NonNullable<ConsumerCall["assignments"]>[number]
type Local = { value: ts.Expression, remaining: number }
type Batch = { name: string, min: number, max: number, paths: Map<string, string> }

function segment(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && !name.includes(".")
}

// 仅核已安装的直接批量更新。两项守卫加至多 32 个更新字段，路径须与映射逐一相符。
function batches({ projection }: ConsumerInstallation) {
  const selected = new Map<string, Batch>()
  if (!projection) return selected
  for (const [index, operation] of projection.operations.entries()) {
    const map = projection.map.operations[index]
    if (map?.kind !== "command" || operation.input?.kind !== "batchUpdate") continue
    const { name, minItems: min, maxItems: max, fields } = operation.input
    if (!segment(name) || !min || !max || !Number.isInteger(min) || !Number.isInteger(max) || min < 1 || min > max || max > 100 ||
      !Array.isArray(fields) || fields.length < 3 || fields.length > 34 || !Array.isArray(map.input) ||
      fields.length !== map.input.length) continue
    const paths = new Map<string, string>()
    for (const field of fields) if (segment(field?.name)) paths.set(field.name, name + "." + field.name)
    const expected = new Set(map.input)
    if (paths.size === fields.length && expected.size === paths.size && [...paths.values()].every(path => expected.has(path)))
      selected.set(map.operationId, { name, min, max, paths })
  }
  return selected
}

function unwrap(node: ts.Expression) {
  while (wrapped(node)) node = node.expression
  return node
}

// const 只固定变量本身。从已选调用反向收齐结构中的使用，所有使用均可归属才进入初始化式。
// 改写、传给其他函数或被额外别名持有时，停在该绑定，不影响其余独立项。
function fixed(roots: Iterable<ts.Expression>, uses: Map<ts.Node, Local>) {
  const pending = new Set(roots)
  for (const item of pending) {
    const node = unwrap(item)
    const local = uses.get(node)
    if (local) {
      if (--local.remaining === 0) pending.add(local.value)
    } else if (ts.isArrayLiteralExpression(node) && node.elements.length <= 100) {
      for (const element of node.elements) pending.add(element)
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const p of node.properties) {
        if (ts.isSpreadAssignment(p)) pending.add(p.expression)
        else if (ts.isPropertyAssignment(p)) pending.add(p.initializer)
        else if (ts.isShorthandPropertyAssignment(p) && ts.isIdentifier(p.name)) pending.add(p.name)
      }
    }
  }
  return (expr: ts.Expression) => {
    let node = unwrap(expr)
    const chain: Local[] = []
    while (ts.isIdentifier(node)) {
      const local = uses.get(node)
      if (!local || local.remaining) break
      chain.push(local)
      node = unwrap(local.value)
    }
    for (const local of chain) local.value = node
    return node
  }
}

// 从后往前只取生效的具名属性。遇未知展开或动态键时，较早的属性可能已被覆盖。
function properties(expr: ts.Expression, resolve: ReturnType<typeof fixed>, names: ReadonlySet<string>) {
  const result = new Map<string, { name: ts.Node, value: ts.Expression }>()
  const seen = new Set<ts.ObjectLiteralExpression>()
  const stack: (ts.Expression | ts.ObjectLiteralElementLike)[] = [expr]
  while (stack.length && result.size < names.size) {
    const p = stack.pop()!
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
      if (!(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) break
      if (names.has(p.name.text) && !result.has(p.name.text))
        result.set(p.name.text, { name: p.name, value: ts.isPropertyAssignment(p) ? p.initializer : p.name })
    } else {
      if (!ts.isSpreadAssignment(p) && !ts.isExpression(p)) break
      const source = resolve(ts.isSpreadAssignment(p) ? p.expression : p)
      if (!ts.isObjectLiteralExpression(source)) break
      if (seen.has(source)) continue
      seen.add(source)
      for (const prop of source.properties) stack.push(prop)
    }
  }
  return result
}

function assignments(input: ts.Expression, batch: Batch, resolve: ReturnType<typeof fixed>) {
  const field = properties(input, resolve, new Set([batch.name])).get(batch.name)
  const array = field && resolve(field.value)
  if (!array || !ts.isArrayLiteralExpression(array) || array.elements.length < batch.min ||
    array.elements.length > batch.max || array.elements.some(ts.isSpreadElement)) return
  const names = new Set(batch.paths.keys())
  const rows = new Map<ts.Expression, ReturnType<typeof properties>>()
  const result: Assignment[] = []
  for (const [inputIndex, item] of array.elements.entries()) {
    const itemSpan = location(item)
    const row = resolve(item)
    let props = rows.get(row)
    if (!props) {
      props = properties(row, resolve, names)
      rows.set(row, props)
    }
    for (const [key, { name, value }] of [...props].reverse()) {
      // 声明保留原文。先按 TS 解析出的键判覆盖，再略过拼写不能与声明直接对照的标识符。
      if (ts.isIdentifier(name) && name.getText() !== key) continue
      result.push({ inputIndex, fieldPath: batch.paths.get(key)!, itemSpan, nameSpan: location(name), valueSpan: location(value) })
    }
  }
  return result.length ? result : undefined
}

export function updateInputs(client: ConsumerInstallation) {
  const selected = batches(client)
  const pages = client.projection && client.pages
  if (!selected.size && !pages) return
  const locals = new Map<string, Local>()
  const uses = new Map<ts.Node, Local>()
  return {
    declare(id: string, node: ts.VariableDeclaration) {
      if (ts.isIdentifier(node.name) && node.initializer && ts.isVariableDeclarationList(node.parent) &&
        node.parent.flags & ts.NodeFlags.Const && ts.isVariableStatement(node.parent.parent) &&
        !node.parent.parent.modifiers && !locals.has(id))
        locals.set(id, { value: node.initializer, remaining: 0 })
    },
    use(id: string, node: ts.Node) {
      const local = locals.get(id)
      if (!local) return
      local.remaining++
      if (node.getSourceFile() === local.value.getSourceFile() && node.getStart() >= local.value.end) uses.set(node, local)
    },
    attach(consumer: ConsumerFacts): ConsumerFacts {
      const inputs = new Map<SourceSpan, ts.Expression>()
      for (const [call, span] of client.requests) inputs.set(span, call.arguments[1]!)
      const requests = new Map<ConsumerCall, ts.Expression>()
      for (const call of consumer.calls) {
        const input = inputs.get(call.span)
        if (input && (selected.has(call.operationId) || pages?.has(call.operationId))) requests.set(call, input)
      }
      if (!requests.size) return consumer
      const resolve = fixed(requests.values(), uses)
      const size = new Set(["pageSize"])
      if (pages) for (const [call, input] of requests) {
        const max = pages.get(call.operationId)
        if (!max) continue
        const field = properties(input, resolve, size).get("pageSize")
        const value = field && resolve(field.value)
        if (!value || !ts.isNumericLiteral(value) || !(Number(value.text) > max)) continue
        const suggestion = `请使用不大于 ${max} 的正整数，或省略 pageSize 使用该操作的默认页长。`
        const errors = client.pageErrors ??= []
        errors.push({
          code: "NUI1001", severity: "error", span: location(value),
          message: `pageSize 超出当前安装的 ${call.name} 页长上限 ${max}。`, suggestion,
          related: [{ code: "NUI1001", severity: "message", span: call.operationSpan, message: "此处使用该查询。", suggestion }],
        })
      }
      if (!selected.size) return consumer
      return { ...consumer, calls: consumer.calls.map(call => {
        const input = requests.get(call)
        const batch = selected.get(call.operationId)
        const items = input && batch && assignments(input, batch, resolve)
        return items ? { ...call, assignments: items } : call
      }) }
    },
  }
}
