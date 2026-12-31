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
  const id = identity(statement)
  reader.lockIds.set(reader.bindings.symbol(name), id)
  return { id, name: name.text, declarationSpan: location(name), keyName: key.name, key: reader.direct(key.value) }
}

export function deleteLock(reader: Reader, locks: ts.Node, locked: ts.Identifier) {
  const slot = single(locks)
  const selector = arrow(slot.value, 1)
  const exclusive = method(selector.body, "exclusive", 1)
  check(ts.isIdentifier(exclusive.receiver), exclusive.receiver, "请直接引用具名参数锁")
  const id = reader.lockIds.get(reader.bindings.symbol(exclusive.receiver))
  check(id, exclusive.receiver, "须直接引用本模块的参数锁声明")
  const map = method(exclusive.args[0]!, "map", 1)
  const items = reader.member(map.receiver, selector.params[0]!)
  const mapping = arrow(map.args[0]!, 1)
  const key = single(mapping.body)
  const input = reader.member(key.value, mapping.params[0]!)
  return {
    id, slot: slot.name, mode: "exclusive", keyName: key.name, items, input,
    callSpan: location(selector.body), itemsSpan: location(map.receiver),
    inputSpan: location(key.value), lockedSpan: location(locked),
  }
}
