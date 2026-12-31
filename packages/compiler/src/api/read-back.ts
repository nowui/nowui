import type * as ts from "typescript/ast"
import { constant, field, member, ordered, returned, select, type Statements } from "./group-syntax.js"
import { check, location } from "./source.js"
import { arrow, method, object, type Reader } from "./syntax.js"

// 只接受从原集合完整收集键、按这些键读取、直接交付该列表的连续三步。
export function readBack(reader: Reader, input: ts.Identifier, items: string, response: ts.Node, steps: Statements) {
  const ids = constant(steps.next())
  const map = method(ids.value, "map", 1)
  member(reader, map.receiver, input, items)
  const pick = arrow(map.args[0]!, 1)
  const inputKey = reader.member(pick.body, pick.params[0]!)

  const list = constant(steps.next())
  const read = method(list.value, "list", 0)
  const order = ordered(reader, read.receiver)
  check(order.terms.length === 1, order.terms[1]?.expression ?? read.receiver, "更新结果须只按原主键升序排列")
  const where = method(order.source, "where", 1)
  const { model, row } = select(reader, where.receiver)
  const predicate = arrow(where.args[0]!, 1)
  const includes = method(predicate.body, "includes", 1)
  reader.parameter(includes.receiver, ids.name)
  const key = field(reader, includes.args[0]!, predicate.params[0]!, model)

  const result = returned(steps.next())
  steps.end()
  const fields = object(result)
  check(fields.size === 1, result, "更新只交付一个结果数组")
  const [name, { value }] = [...fields][0]!
  reader.parameter(value, list.name)
  return {
    output: { name, response: reader.bindings.local(response), returnSpan: location(value) },
    inputKey, inputKeySpan: location(pick.body), key, selected: row, orderBy: order.bind(model)[0]!, execute: read.span,
  }
}
