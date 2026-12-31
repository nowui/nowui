import { relative, sep } from "node:path"
import * as ts from "typescript/ast"
import { check, location } from "./source.js"
import { serviceLock, type LockBinding } from "./locks.js"
import { call, identity, type Reader } from "./syntax.js"

function checkSource(reader: Reader, node: ts.Node, reference = node) {
  const owner = reader.bindings.workspace.owner(node)
  const file = relative(owner.directory, node.getSourceFile().fileName)
  check(!file.startsWith("api" + sep) && file !== "api.ts", reference,
    "Service 不能依赖 API 入口专属的函数或合同")
}

// 即使输入、输出本身定义在服务侧，也要核对内部投影的实际声明。
function checkReferences(reader: Reader, node: ts.Node) {
  if (ts.isIdentifier(node)) {
    const source = reader.bindings.declaration(node)
    if (source && ts.isClassDeclaration(source.parent)) checkSource(reader, source, node)
    return
  }
  for (const child of node.childrenIter()) checkReferences(reader, child)
}

function contract(reader: Reader, type: ts.TypeNode | undefined, expected: ts.Identifier, site: ts.Node) {
  check(type && ts.isTypeReferenceNode(type) && !type.typeArguments && ts.isIdentifier(type.typeName),
    type ?? site, "请显式标注服务的具名输入与返回类型")
  const name = type.typeName
  const declaration = reader.bindings.declaration(name)
  check(declaration && ts.isClassDeclaration(declaration.parent) &&
    declaration === reader.bindings.declaration(expected), name, "转调签名必须与根操作引用同一份合同")
  reader.bindings.local(name)
  checkSource(reader, declaration, name)
  checkReferences(reader, declaration.parent)
  return name
}

function forward(body: ts.Block, query: boolean, count = 1) {
  const [first, extra] = body.statements
  if (!first) return
  if (query) {
    if (!ts.isReturnStatement(first) || !first.expression) return
    check(!extra, extra ?? body, "查询转调只允许直接返回调用结果")
    return call(first.expression, 1)
  }
  if (!ts.isExpressionStatement(first) || !ts.isCallExpression(first.expression) ||
    !ts.isIdentifier(first.expression.expression)) return
  check(!extra, extra ?? body, "无输出命令只能同步调用一次服务")
  return call(first.expression, count)
}

export function service(reader: Reader, body: ts.Block, input: ts.Identifier,
  request: ts.Identifier, response?: ts.Identifier, lock?: LockBinding) {
  const count = lock ? 2 : 1
  let invocation = forward(body, !!response, count)
  if (!invocation) return
  const { bindings } = reader
  const { workspace } = bindings
  const seen = new Set<ts.FunctionDeclaration>()
  const serviceCalls = []
  while (invocation) {
    const target = invocation.expression
    const fn = bindings.declaration(target)?.parent
    check(ts.isIdentifier(target) && fn && ts.isFunctionDeclaration(fn) && fn.name && fn.body &&
      ts.isBlock(fn.body), target, "请直接调用具名同步函数")
    check(!seen.has(fn) && seen.size < 32, target, "不支持递归或超过 32 层的转调")
    seen.add(fn)
    const provider = workspace.owner(fn)
    const exported = fn.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword)
    if (!serviceCalls.length) {
      check(exported && workspace.directImport(target, fn), target,
        "请从直接依赖的公开子路径具名导入服务函数")
      for (const ref of response ? [request, response] : [request]) {
        check(workspace.directImport(ref, fn), ref, "须从同一服务提供方直接导入合同")
      }
      if (lock) {
        check(workspace.owner(lock.declaration) === provider && workspace.directImport(lock.reference, fn),
          lock.reference, "请从服务提供方的公开子路径直接导入同一把锁")
      }
    } else {
      check(workspace.owner(target) === provider && !exported, target,
        "服务内仅支持调用本模块的私有函数")
    }
    checkSource(reader, fn)
    const argument = invocation.arguments[0]!
    reader.parameter(argument, input)
    const parameter = fn.parameters[0]
    check(parameter && ts.isIdentifier(parameter.name) && fn.parameters.length === count &&
      !fn.asteriskToken && !fn.typeParameters && fn.parameters.every(p =>
        !p.modifiers?.length && ts.isIdentifier(p.name) && !p.initializer && !p.questionToken && !p.dotDotDotToken),
      fn, `同步服务须声明 ${count} 个具名必填参数`)
    const source = contract(reader, parameter.type, request, parameter)
    if (!response) check(fn.type?.kind === ts.SyntaxKind.VoidKeyword, fn.type ?? fn,
      "无输出命令的服务须显式声明返回 void")
    const result = response && contract(reader, fn.type, response, fn)
    bindings.usedFunctions.add(fn)
    serviceCalls.push({
      serviceId: exported ? identity(fn) : null, moduleId: provider.identity.id, name: fn.name.text,
      declaration: location(fn.name), call: location(invocation), argument: location(argument),
      parameter: location(parameter.name),
      lock: lock && serviceLock(reader, lock, invocation.arguments[1]!, fn.parameters[1]!),
    })
    input = parameter.name
    invocation = forward(fn.body, !!response, count)
    if (lock && invocation) check(false, invocation, "带锁服务只支持一跳同步调用")
    if (!invocation) {
      return { request: bindings.local(source), serviceCalls, body: fn.body, input, response: result }
    }
  }
}
