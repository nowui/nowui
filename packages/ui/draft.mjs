import { sourceEditor } from "./editor.mjs"

// 一个已绑定的表单实例和提交目的使用一份草稿。换记录时关闭旧实例。
// 宿主保管编辑资格、编辑器和命令回执，业务 onSubmit 只接收值快照。
export function createDraft(initial, host, bindNumber) {
  const fields = new Map()
  for (const [name, value] of Object.entries(initial)) {
    if (!name || name === "__proto__" || !["string", "boolean"].includes(typeof value)) {
      throw new TypeError("表单初值须为具名文本或布尔值")
    }
    fields.set(name, { value, revision: Symbol() })
  }
  if (!fields.size) throw new TypeError("表单需要初值")

  const numbers = Object.entries(host.numbers ?? {}).map(([name, binding]) => {
    if (!bindNumber) throw new TypeError("数值字段缺少绑定器")
    return bindNumber(name, fields.get(name), binding)
  })

  const lifetime = new AbortController()
  // 宿主在撤权或换绑时同步中止原代，重新授权必须新建实例。
  const signal = AbortSignal.any([host.signal, lifetime.signal])
  let composition, pending
  let revision = Symbol()

  function clear() {
    fields.clear()
    numbers.length = 0
    composition = undefined
  }
  if (signal.aborted) clear()
  else signal.addEventListener("abort", clear, { once: true })

  // 核权可以同步切页。表单仍存活时，原编辑器的展示期可能已经结束。
  function active(owner = signal) {
    if (owner.aborted) return false
    if (!signal.aborted && host.current() !== true) lifetime.abort()
    return !signal.aborted && !owner.aborted
  }

  function change(name, value, notify) {
    if (composition?.name === name) return false
    const field = fields.get(name)
    if (!field || typeof field.value !== typeof value) return false
    const supplied = !notify && field.suppliedRevision !== undefined
    // 未挂载的直接编辑即使与回填同文，也要以这次确认的修订为准。
    if (field.value === value && (!supplied || field.suppliedRevision === field.revision)) return true
    const applied = Symbol()
    field.value = value
    field.revision = applied
    if (supplied) field.suppliedRevision = applied
    revision = applied
    // changed 通知宿主草稿原文变化，数值可能尚未完成。
    if (notify) host.changed(name, value)
    // 通知已发生。若同一字段又被回填，原输入事件不能再发布选区。
    return field.revision === applied
  }

  // 临时文字留在原生编辑器。选词回车、取消和旧编辑器的迟到确认都不提交。
  function compose(name, owner, unchanged) {
    const field = fields.get(name)
    const before = field?.revision
    if (typeof field?.value !== "string" || !active(owner) || composition || field.revision !== before) return
    // 核权中可能只移动选区，须在占用组字前核对原编辑器和快照。
    if (unchanged && !unchanged()) return
    const token = { name, revision: Symbol() }
    composition = token
    revision = token.revision
    field.revision = revision
    return text => {
      if (composition !== token || text !== undefined && typeof text !== "string") return false
      composition = undefined
      if (text === undefined) return true
      const editor = field.editor
      if (!active(owner) || field.editor !== editor || field.revision !== token.revision) return false
      return change(name, text, true)
    }
  }

  // 异步校验或回填只对原字段及其依赖仍未改变的实例有效。
  function watch(names) {
    const expected = new Map()
    for (const name of names) {
      if (!fields.has(name)) throw new TypeError("未声明的校验依赖")
      expected.set(name, fields.get(name).revision)
    }
    const issued = active() && expected.size > 0 && !expected.has(composition?.name)
    function current() {
      if (!issued || !active()) return false
      for (const [name, version] of expected) {
        if (fields.get(name).revision !== version) return false
      }
      return true
    }
    return Object.freeze({
      current,
      fill: (name, value) => expected.has(name) && current() && change(name, value, false)
    })
  }

  async function submit(signal) {
    if (signal.aborted || pending || composition) return false
    if (numbers.length) {
      const owners = numbers.map(({ source }) => source.owner).filter(Boolean)
      if (owners.length) signal = AbortSignal.any([signal, ...owners])
      if (signal.aborted) return false
    }
    const attempt = Symbol()
    const start = revision
    pending = attempt
    const unchanged = () => !signal.aborted && !composition && revision === start
    const valid = () => active(signal) && unchanged()
    // 核权可能令另一控件的原生文字先于事件改变。所有核权结束后才连续回读。
    function confirmedNumbers() {
      if (!numbers.length) return true
      const failed = numbers.find(number => !number.current() || !unchanged()) ??
        numbers.find(number => !number.matches() || !unchanged())
      if (failed && unchanged()) host.invalid?.(failed.name, "unconfirmed")
      return !failed
    }
    const stopped = Promise.withResolvers()
    const stop = () => stopped.resolve(false)
    signal.addEventListener("abort", stop, { once: true })
    let dispatched = false
    try {
      if (!valid()) return false
      const confirmed = await Promise.race([host.confirm(signal), stopped.promise])
      if (confirmed !== true || !valid() || !confirmedNumbers()) return false
      const values = Object.fromEntries(
        Array.from(fields, ([name, field]) => [name, field.value])
      )
      for (const number of numbers) {
        const parsed = number.parse()
        if (!unchanged()) return false
        if (!parsed.ok) {
          host.invalid?.(number.name, parsed.reason)
          return false
        }
        values[number.name] = parsed.value
      }
      Object.freeze(values)
      const accepted = await Promise.race([host.validate(values, signal), stopped.promise])
      if (accepted !== true || !valid() || !confirmedNumbers()) return false
      // 先转交结算权。正常返回、抛错或确认丢失都不能自行释放已发命令。
      dispatched = true
      const delivery = host.dispatch(values, outcome => {
        if (pending !== attempt || (outcome !== "notSent" && outcome !== "settled")) return false
        pending = undefined
        return true
      })
      // 关闭只结束本窗口的等待，原意图仍由宿主独立核对。
      const returned = await Promise.race([Promise.resolve(delivery).then(() => true), stopped.promise])
      return returned && valid()
    } finally {
      signal.removeEventListener("abort", stop)
      if (!dispatched) pending = undefined
    }
  }

  // 一个字段只绑定一个源编辑器。结束展示仅取消临时组字，表单实例仍可留存。
  function editor(name, display, selection) {
    const field = fields.get(name)
    const previous = field?.editor
    const before = field?.revision
    if (!active(display) || typeof field?.value !== "string" || composition?.name === name) return
    // 原编辑器核权时可能同步切换展示并交付新实例。
    if (previous?.current() || field.editor !== previous || field.revision !== before) return
    const owner = AbortSignal.any([signal, display])
    if (owner.aborted) return
    const next = sourceEditor(field, owner, selection, {
      active: () => active(owner), submit: () => submit(owner),
      compose: unchanged => compose(name, owner, unchanged), edit: text => change(name, text, true)
    })
    if (next) {
      // 首次挂载改变数值来源。等待中的提交失效，撤展也不能退回未挂载路径。
      if (field.suppliedRevision) {
        field.suppliedRevision = undefined
        revision = Symbol()
      }
      field.editor = next
      field.owner = owner
    }
    return next
  }

  return Object.freeze({
    editor,
    edit: (name, value) => active() && change(name, value, true),
    compose: name => compose(name, signal), watch, submit: () => submit(signal),
    close: () => lifetime.abort()
  })
}
