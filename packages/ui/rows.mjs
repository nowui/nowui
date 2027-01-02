// 每个列表实例及授权范围独立持有。宿主核实来源、可见资格与修订可比性，
// 这里只接收有序窗口的键与正整数版本，不接收记录正文，也不推断集合完整性。
export function rowWindow(capacity) {
  return createWindow(capacity, true)
}

// 固定本地集合只换序和换页。绑定有自己的寿命，不从位置或页号生成业务版本。
export function staticRowWindow(capacity) {
  return createWindow(capacity, false)
}

function createWindow(capacity, versioned) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("行状态容量无效")
  // 隔离行和删除标记也计入容量。满额时交还宿主重新核对，不能静默逐出。
  const rows = new Map()
  let visible = new Map()
  let pending
  let closed = false

  function bind(identity, revision) {
    return Object.freeze(versioned ? { identity, revision } : { identity })
  }

  // 只允许最新一次窗口请求交付。先全量核本次窗口，失败不局部覆盖。
  function begin() {
    if (closed) return
    pending = accept
    return accept

    function accept(entries) {
      if (pending !== accept) return false
      const applying = Symbol()
      pending = applying
      if (!Array.isArray(entries) || entries.length > capacity) return false
      const next = new Map()
      let size = rows.size
      for (const entry of entries) {
        if (!entry) return false
        const { key, revision } = entry
        if (typeof key !== "string" || !key || next.has(key)) return false
        if (versioned) {
          if (typeof revision !== "bigint" || revision < 1n || revision > 9223372036854775807n) return false
        } else if (revision !== undefined) return false
        const row = rows.get(key)
        if (row?.blocked || (versioned && row && revision < row.revision)) return false
        if (!row && ++size > capacity) return false
        const identity = row?.identity ?? Object.freeze({ key })
        next.set(key, bind(identity, revision))
      }
      // 取值过程中也可能发生换代、撤权或关闭。
      if (pending !== applying) return false
      pending = undefined
      for (const [key, { identity, revision }] of next) {
        const row = rows.get(key)
        if (!row || row.revision !== revision) rows.set(key, { identity, revision, state: row?.state })
      }
      visible = next
      return true
    }
  }

  function current(binding) {
    const key = binding?.identity?.key
    if (binding && visible.get(key) === binding) return rows.get(key)
  }

  // 送验前取得观察，结果返回时再核。换序和离屏保留行资格，写视图仍须当前绑定。
  function watch(binding) {
    const { identity, revision } = binding ?? {}
    const key = identity?.key
    const row = rows.get(key)
    if (!row || row.blocked || row.identity !== identity || row.revision !== revision) return
    const token = row.observation ??= Symbol()
    return () => rows.get(key)?.observation === token
  }

  // 状态由宿主提供不可变快照。一次编辑后旧校验或事件不能覆盖较新输入。
  function update(binding, state) {
    const row = current(binding)
    if (!row) return false
    row.state = state
    visible.set(row.identity.key, bind(row.identity, row.revision))
    return true
  }

  // 仅由可信宿主传入明确的隔离或删除事实。恢复资格和同键重新插入均需另行证明。
  function block(identity, removed) {
    const row = rows.get(identity?.key)
    if (!row || row.identity !== identity || row.removed) return
    pending = undefined
    visible.delete(identity.key)
    const blocked = Symbol()
    row.observation = undefined
    row.blocked = blocked
    row.removed = removed
    if (removed) row.state = undefined
    return function resume() {
      const current = rows.get(identity.key)
      if (current?.blocked !== blocked) return false
      pending = undefined
      if (removed) rows.delete(identity.key)
      else current.blocked = undefined
      return true
    }
  }

  return Object.freeze({
    begin,
    ...(versioned ? { watch } : {}),
    bindings: () => [...visible.values()],
    read: binding => current(binding)?.state,
    update,
    isolate: identity => block(identity, false),
    remove: identity => block(identity, true),
    close() {
      closed = true
      pending = undefined
      visible.clear()
      rows.clear()
    }
  })
}
