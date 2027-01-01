import assert from "node:assert/strict"
import { test } from "node:test"
import { bindMessageObservation } from "../dist/index.js"

const recorded = { position: 2, state: "recorded", generation: 3 }
function reader(data, methods = () => ({})) {
  return bindMessageObservation(ticket => ({
    ticket, signal: new AbortController().signal, current: () => true,
    observe: request => ({ ticket: request, trace: JSON.stringify(data) }),
    ...methods(ticket),
  }))
}
const confirmations = binding => ({
  production: observation => ({ binding, observation, position: 2, rejected: false }),
  consumption: observation => ({ binding, observation, position: 2, generation: 3 }),
})

test("直达消息逐项核登记与消费事务，持有记录和查不到各保留原意", () => {
  for (const state of ["pending", "leased", "isolated", "recorded"]) {
    const data = { ...recorded, state }
    assert.deepEqual(reader(data)(), { ...data, productionTransaction: "unknown", consumptionTransaction: "unknown" })
  }
  assert.equal(reader({ position: 1, state: "pending", generation: 0 })().generation, 0)
  assert.deepEqual(reader({ position: 1, state: null })(), {
    position: 1, state: "unknown", generation: null, productionTransaction: "unknown", consumptionTransaction: "unknown",
  })
  assert.deepEqual(reader(recorded, confirmations)(), {
    ...recorded, productionTransaction: "committed", consumptionTransaction: "committed",
  })
  const source = reader({ ...recorded, state: "isolated" }, ticket => ({ production: confirmations(ticket).production }))()
  assert.equal(source.productionTransaction, "committed")
  assert.equal(source.consumptionTransaction, "unknown")
  const effect = reader(recorded, ticket => ({ consumption: confirmations(ticket).consumption }))()
  assert.equal(effect.productionTransaction, "unknown")
  assert.equal(effect.consumptionTransaction, "committed")
})

test("同一原项的两条路径独立核查，不能复用另一条路径或上次观察的结论", () => {
  let other, firstTicket
  const first = reader(recorded, ticket => {
    firstTicket = ticket
    other = confirmations(ticket)
    return other
  })
  assert.equal(reader(recorded, () => ({ ticket: firstTicket })), undefined)
  assert.equal(first().consumptionTransaction, "committed")
  for (const key of ["production", "consumption"]) {
    const second = reader(recorded, ticket => ({ ...confirmations(ticket), [key]: other[key] }))
    assert.equal(second(), undefined)
  }
  let last
  const inspect = reader(recorded, ticket => ({
    consumption: sample => last ??= confirmations(ticket).consumption(sample),
  }))
  assert.equal(inspect().consumptionTransaction, "committed")
  assert.equal(inspect(), undefined)
  let allowed = true
  const revoked = reader(recorded, ticket => ({
    current: () => allowed,
    production(sample) {
      allowed = false
      return confirmations(ticket).production(sample)
    },
  }))
  assert.equal(revoked(), undefined)
  allowed = true
  assert.equal(revoked(), undefined)
  assert.equal(first().consumptionTransaction, "committed")
})

test("拒绝原项错位、被拒原项、代次冲突和未授权字段", () => {
  for (const change of [
    { position: 0 }, { position: 4097 }, { state: null }, { state: "other" },
    { generation: 0 }, { generation: undefined }, { holder: true }, { binding: true }, { item: true },
  ]) assert.equal(reader({ ...recorded, ...change })(), undefined)
  for (const change of [{ position: 1 }, { generation: 2 }, { state: "leased" }, { state: "isolated" }]) {
    assert.equal(reader({ ...recorded, ...change }, confirmations)(), undefined)
  }
  assert.equal(reader(recorded, binding => ({
    production: observation => ({ binding, observation, position: 2, rejected: true }),
  }))(), undefined)
})
