// 受信宿主先核用途和原件，再提供本次可共享的不可变变体。
// 同一对象固定内容、共享范围、裁剪和目标像素。这里只保留 RGBA 位图，纹理和临时区另计。
export function bitmapCache({ bytes, entries, readers }, host) {
  const valid = n => Number.isSafeInteger(n) && n > 0
  if (![bytes, entries, readers].every(valid)) throw new RangeError("位图预算无效")
  const cache = new Map(), idle = new Set()
  let count = 0, used = 0, loans = 0, stopped = false, borrowing = false

  function forget(variant) {
    const item = cache.get(variant)
    if (!item) return
    cache.delete(variant)
    idle.delete(item)
    if (!item.users.size) retire(item)
  }

  function retire(item) {
    if (!item.done) {
      // 解码器可能仍在写入。完成前不能归还额度。
      item.stop.abort()
      return
    }
    item.bitmap?.close()
    used -= item.cost
    count--
  }

  function allocate(variant, current) {
    const { width, height, cost } = variant
    if (!valid(width) || !valid(height) || !valid(cost) || cost < width * height * 4 || cost > bytes) return
    // 每次淘汰都可能同步撤权或停止接收，继续淘汰或占用额度前须复核。
    for (;;) {
      if (!current() || stopped) return
      if (used <= bytes - cost && count < entries) break
      if (!idle.size) return
      forget(idle.values().next().value.variant)
    }
    const item = { variant, cost, users: new Set(), stop: new AbortController() }
    count++
    used += cost
    cache.set(variant, item)
    return item
  }

  async function decode(item) {
    const { variant, users, stop } = item
    try {
      const bitmap = await host.decode(variant, stop.signal)
      if (bitmap.width === variant.width && bitmap.height === variant.height) item.bitmap = bitmap
      else bitmap.close()
    } catch {
      // 解码失败不替换资源。回退需要独立授权。
    }
    item.done = true
    if (!users.size) return retire(item)
    if (!item.bitmap && cache.get(variant) === item) forget(variant)
    for (const notify of [...users]) notify()
  }

  function borrow(request) {
    if (borrowing || stopped || loans >= readers) return
    borrowing = true
    try {
      return acquire(request)
    } finally {
      borrowing = false
    }
  }

  function acquire(request) {
    const grant = host.authorize(request)
    if (!grant || !Object.isFrozen(grant) || !(grant.signal instanceof AbortSignal)) return
    const { variant, signal } = grant
    if (!variant || !Object.isFrozen(variant)) return
    function current() {
      try {
        return !signal.aborted && host.current(grant) === true && !signal.aborted
      } catch {
        return false
      }
    }
    if (!current() || stopped) return
    const existing = cache.get(variant)
    const item = existing ?? allocate(variant, current)
    if (!item) return
    const pending = Promise.withResolvers()
    let returned = false, drawing = false
    idle.delete(item)
    item.users.add(notify)
    loans++
    signal.addEventListener("abort", release, { once: true })

    function giveBack() {
      loans--
      item.users.delete(notify)
      if (item.users.size) return
      if (cache.get(variant) !== item) retire(item)
      else if (!item.done) forget(variant)
      else idle.add(item)
    }

    function release() {
      if (returned) return false
      returned = true
      signal.removeEventListener("abort", release)
      pending.resolve(false)
      if (!drawing) giveBack()
      return true
    }

    function notify() {
      if (returned) return
      if (item.bitmap && current()) pending.resolve(true)
      else release()
    }

    // 只有原宿主可同步借用位图。绘制中撤权也要等调用退出后再释放。
    function draw() {
      if (returned || drawing || !item.bitmap) return false
      drawing = true
      try {
        if (!current() || returned) {
          release()
          return false
        }
        const drawn = host.draw(grant, item.bitmap) === true
        if (!returned && !current()) release()
        return drawn && !returned
      } finally {
        drawing = false
        if (returned) giveBack()
      }
    }

    if (!existing) void decode(item)
    else if (item.done) notify()
    return Object.freeze({ ready: pending.promise, draw, release })
  }

  // 停止新借用并清掉缓存。原借用由各自作用域撤销，或等使用方归还。
  function stop() {
    if (stopped) return
    stopped = true
    for (const variant of cache.keys()) forget(variant)
  }
  return Object.freeze({ borrow, forget, stop })
}
