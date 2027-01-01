// 一次展示一份草稿。current 同步读取冻结的 { source, offer }，换修订必须换对应对象。
// 只有 Dialog 的确认回调调用 confirm。取消直接丢弃草稿，不从控件回读初值。
export function timeDraft(core, source, host) {
  if (!core || !source || !Object.isFrozen(source)) return
  const initial = source.value
  const Type = [core.DateOnly, core.TimeOnly, core.LocalDateTime, core.Instant]
    .find(type => typeof type === "function" && initial instanceof type)
  if (!Type || !snapshot()) return
  let draft = { value: initial }

  // 分开读取会留下两次回调互相换掉字段或候选的窗口。
  function snapshot() {
    const state = host.current()
    if (state?.source === source && Object.isFrozen(state)) return state
  }

  function current(item) {
    const state = snapshot()
    // 回调中可能已经重新编辑。只撤销原候选，换回相同地区也不能复活旧选择。
    if (draft !== item) return false
    if (state && (!item.offer || state.offer === item.offer)) return true
    draft = {}
    return false
  }

  function edit(text) {
    const parsed = Type.parse(text)
    draft = { value: parsed.ok ? parsed.value : undefined }
    return ready()
  }

  // 宿主按显式地区和规则给出完整候选。只读当次快照，不查询设备默认时区。
  // 更换地点、规则或本地值须撤下旧快照，候选对象也不跨次复用。
  function resolve(local) {
    const pending = {}
    draft = pending
    if (Type !== core.Instant || !core.LocalDateTime || !(local instanceof core.LocalDateTime)) return
    const offer = snapshot()?.offer
    if (draft !== pending || offer?.local !== local || !Object.isFrozen(offer) ||
        typeof offer.zone !== "string" || !offer.zone.trim() ||
        typeof offer.rules !== "string" || !offer.rules.trim()) return
    const { options } = offer
    if (!Array.isArray(options) || !Object.isFrozen(options) || options.length > 2) return
    const values = []
    for (const option of options) {
      if (typeof option?.offset !== "string" || !Object.isFrozen(option)) return
      const parsed = Type.parse(local.toString() + option.offset)
      if (!parsed.ok || (values.length && parsed.value.compare(values[0]) === 0)) return
      values.push(parsed.value)
    }
    if (draft !== pending) return
    // 空缺必须重选，重叠必须指明本次原项。
    draft = { offer, values, value: values.length === 1 ? values[0] : undefined }
    return options
  }

  function choose(option) {
    const item = draft
    const index = item.offer?.options.indexOf(option) ?? -1
    if (index < 0 || !current(item)) return false
    draft = { ...item, value: item.values[index] }
    return true
  }

  function ready() {
    return draft.value instanceof Type && current(draft)
  }

  function confirm() {
    if (!ready()) return false
    const { value, offer } = draft
    // 同值保留原对象。实际写入时宿主须同步核实原字段和本次所用的地区候选。
    return initial.compare(value) === 0 || host.commit(source, value, offer) === true
  }

  return Object.freeze({ edit, resolve, choose, ready, confirm })
}
