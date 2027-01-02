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

// 选择器按本次控件明确交出的精度编辑。clock 仅供宿主同步最后一次合法的完整钟点。
export function pickerDraft(core, source, host) {
  const clock = source?.kind === "TimePicker"
  const Type = clock ? core?.TimeOnly : source?.kind === "DatePicker" ? core?.DateOnly : undefined
  if (typeof Type !== "function" || !(source.value instanceof Type)) return
  const draft = timeDraft(core, source, host)
  if (!draft) return
  let lastTime = clock ? source.value.toString() : undefined
  // 宿主按控件精度交付时分、整秒或小数位。未编辑的尾段沿用上次有效值。
  function edit(text) {
    if (clock && typeof text === "string") {
      const n = text.length
      if (n === 5 || n === 8 || (n >= 10 && n < 15)) text += lastTime.slice(n)
    }
    if (!draft.edit(text)) return false
    if (clock) lastTime = text
    return true
  }

  return Object.freeze({ edit, ready: draft.ready, confirm: draft.confirm, get clock() { return lastTime } })
}

// source 取自已挂载的控件修订，不能按打开事件的值重建。宿主按 trigger 读取当前绑定，
// commit 须同步复核同一入口和修订，才交给当下的 onChange。
export function openTimePicker(core, dialogs, trigger, source, host) {
  let dialog
  const draft = pickerDraft(core, source, {
    current() {
      const state = host.current(trigger)
      if (!dialog || dialog.active) return state
    },
    commit: (before, value) => host.commit(trigger, before, value)
  })
  if (!draft) return

  let live = false
  let accepted = false
  dialog = dialogs.open(trigger, {
    onConfirm() {
      live = false
      accepted = draft.confirm()
    },
    onCancel() { live = false }
  })
  if (!dialog) return
  // 开窗核权期间可能已回填。尚未展示，撤下原票时不应取回焦点。
  try {
    live = draft.ready()
  } finally {
    if (!live && dialog.active) {
      dialogs.focusChanged()
      void dialog.closed()
    }
  }
  if (!live) return

  // 读取字段修订时可能同步重入。先校验再交给原弹窗决定，非法输入仍可纠正或取消。
  let checking = false
  function check(action) {
    if (!live || !dialog.active || checking) return false
    checking = true
    try {
      return action()
    } finally {
      checking = false
    }
  }
  return Object.freeze({
    edit: text => check(() => draft.edit(text) && live),
    confirm: () => check(() => draft.ready() && dialog.confirm() && accepted),
    cancel: dialog.cancel,
    closed: dialog.closed
  })
}
