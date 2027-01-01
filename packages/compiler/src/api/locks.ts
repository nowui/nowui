import { resolve } from "node:path"
import * as ts from "typescript/ast"
import { check, location } from "./source.js"
import { arrow, call, identity, method, object, type Reader } from "./syntax.js"

function single(node: ts.Node) {
  const fields = object(node)
  check(fields.size === 1, node, "请直接声明一项锁或一个锁键")
  const [name, property] = [...fields][0]!
  check(ts.isPropertyAssignment(property.node), property.node, "锁和锁键须显式映射")
  return { name, value: property.value }
}

export function readLock(reader: Reader, statement: ts.VariableStatement, name: ts.Identifier, callSite: ts.CallExpression) {
  const owner = reader.bindings.workspace.owner(statement)
  check(resolve(statement.getSourceFile().fileName) === resolve(owner.directory, "locks.ts") &&
    statement.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword),
    name, "请在模块 locks.ts 中具名导出锁声明")
  const key = single(call(callSite, 1).arguments[0]!)
  return { id: identity(statement), name: name.text, declarationSpan: location(name), keyName: key.name, key: reader.direct(key.value) }
}

function exclusiveLock(reader: Reader, locks: ts.Node, locked: ts.Identifier) {
  const slot = single(locks)
  const selector = arrow(slot.value, 1)
  const exclusive = method(selector.body, "exclusive", 1)
  check(ts.isIdentifier(exclusive.receiver), exclusive.receiver, "请直接引用具名参数锁")
  // 不依赖模块遍历顺序，跨包调用和本地删除都从同一符号找回声明。
  const declaration = reader.bindings.declaration(exclusive.receiver)
  const variable = declaration?.parent
  check(declaration && variable && ts.isVariableDeclaration(variable) && variable.initializer &&
    ts.isCallExpression(variable.initializer) && reader.bindings.sdkExport(variable.initializer.expression) === "lock",
    exclusive.receiver, "须直接引用 SDK 定义的具名参数锁")
  const id = identity(variable.parent.parent)
  const lock = { id, slot: slot.name, mode: "exclusive", callSpan: location(selector.body), lockedSpan: location(locked) }
  return { selector, exclusive, declaration, lock }
}

export function collectionLock(reader: Reader, locks: ts.Node, locked: ts.Identifier) {
  const { selector, exclusive, lock } = exclusiveLock(reader, locks, locked)
  reader.bindings.local(exclusive.receiver)
  const keys = exclusive.args[0]!
  check(ts.isArrayLiteralExpression(keys) && keys.elements.length === 1, keys, "整组保存只锁定本次输入的单个父键")
  const key = single(keys.elements[0]!)
  return { ...lock, keyName: key.name, input: reader.member(key.value, selector.params[0]!), inputSpan: location(key.value) }
}

export function deleteLock(reader: Reader, locks: ts.Node, locked: ts.Identifier) {
  const { selector, exclusive, declaration, lock: base } = exclusiveLock(reader, locks, locked)
  check(ts.isIdentifier(exclusive.receiver), exclusive.receiver, "请直接引用具名参数锁")
  const map = method(exclusive.args[0]!, "map", 1)
  const items = reader.member(map.receiver, selector.params[0]!)
  const mapping = arrow(map.args[0]!, 1)
  const key = single(mapping.body)
  const input = reader.member(key.value, mapping.params[0]!)
  const lock = {
    ...base, keyName: key.name, items, input,
    itemsSpan: location(map.receiver),
    inputSpan: location(key.value),
  }
  return { lock, locked, declaration, reference: exclusive.receiver }
}

export type LockBinding = ReturnType<typeof deleteLock>

export function serviceLock(reader: Reader, binding: LockBinding, argument: ts.Expression, parameter: ts.ParameterDeclaration) {
  const slot = reader.member(argument, binding.locked)
  check(slot === binding.lock.slot, argument, "第二实参须直接传入本次根操作声明的已锁槽位")
  const type = parameter.type
  check(type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) &&
    reader.bindings.sdkExport(type.typeName) === "Locked" && type.typeArguments?.length === 1,
    type ?? parameter, "第二形参须用 SDK 的 Locked<typeof 原锁> 声明")
  const key = type.typeArguments[0]!
  check(ts.isTypeQueryNode(key) && !key.typeArguments && ts.isIdentifier(key.exprName),
    key, "请用 typeof 直接引用提供方的锁声明")
  check(reader.bindings.declaration(key.exprName) === binding.declaration, key.exprName,
    "服务要求的锁必须与根操作使用的锁来自同一声明")
  return {
    lockId: binding.lock.id, slot, argument: location(argument),
    parameter: location(parameter.name), typeSpan: location(key.exprName),
  }
}
