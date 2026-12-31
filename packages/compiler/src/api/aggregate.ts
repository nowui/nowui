import type { Node } from "typescript/ast"
import { key, select, type ordered } from "./group-syntax.js"
import { readPredicate } from "./predicate.js"
import { check, location } from "./source.js"
import { arrow, method, type Reader } from "./syntax.js"

export function aggregateInput(reader: Reader, source: Node) {
  const where = method(source, "where", 1)
  const { model, row } = select(reader, where.receiver)
  const { conditions } = readPredicate(reader, where.args[0]!, model)
  return { model, selected: row, conditions, whereSpan: where.span }
}

export function aggregate(reader: Reader, order: ReturnType<typeof ordered>) {
  const group = method(order.source, "groupBy", 1)
  const input = aggregateInput(reader, group.receiver)
  const [sum, tie, extra] = order.terms
  check(sum && tie && !extra, extra?.expression ?? sum?.expression ?? order.source,
    "分组取前几项需要先按投影合计降序，再按分组键升序")

  // db.value 的第二个实参属于投影。分组和打破并列的键属于原模型。
  const { body, params } = arrow(sum.expression, 1)
  const [owner, value] = reader.sdkCall(body, "db.value", 2)
  reader.parameter(owner!, params[0]!)
  const total = reader.direct(value!)
  const tieKey = key(reader, tie.expression, input.model)
  return {
    ...input, key: key(reader, group.args[0]!, input.model), groupSpan: group.span,
    sumOrder: { projection: total.model, name: total.field, direction: sum.direction, span: location(body) },
    keyOrder: { field: tieKey, direction: tie.direction, span: tieKey.span },
  }
}
