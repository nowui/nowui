import { navigationSlot } from "./navigation.mjs"

// 每个窗口的展示位置独立持有。实例由实际挂载创建，不以路由名或业务键索引。
// 宿主只在展示事实改变时切换。预取、临时遮挡和取消手势不提交切换。
export function pageWindow(report, navigation) {
  const pages = new Map()
  let current = Object.freeze({})
  const owner = new AbortController()

  function commit(instance, callbacks) {
    const page = pages.get(instance)
    if (owner.signal.aborted || !page) return false
    const { onLoad, onShow, onHide, onDispose } = callbacks
    page.hooks = { onLoad, onShow, onHide, onDispose }
    return true
  }

  function mount(callbacks) {
    if (owner.signal.aborted) return
    const lifetime = new AbortController()
    const instance = AbortSignal.any([owner.signal, lifetime.signal])
    pages.set(instance, { lifetime, loaded: false })
    commit(instance, callbacks)
    return instance
  }

  function call(page, name) {
    const callback = page.hooks[name]
    if (!callback) return
    try {
      Promise.resolve(callback()).catch(error => report(name, error))
    } catch (error) {
      report(name, error)
    }
  }

  function leave(page) {
    // 中止监听器也可能同步销毁页面。先使原期失效，最后才交付销毁清理。
    current = undefined
    page.leaving = true
    page.display.abort()
    call(page, "onHide")
    page.leaving = false
    if (page.lifetime.signal.aborted) call(page, "onDispose")
    current = Object.freeze({})
  }

  function enter(previous, instance) {
    if (owner.signal.aborted || !current || current !== previous || current.instance === instance) return false
    const next = pages.get(instance)
    if (instance !== undefined && !next) return false
    if (current.instance) leave(pages.get(current.instance))
    if (!next) return current
    if (owner.signal.aborted || instance.aborted) return false
    next.display = new AbortController()
    next.record = new AbortController()
    const display = AbortSignal.any([instance, next.display.signal])
    const record = AbortSignal.any([display, next.record.signal])
    const arrived = Object.freeze({ instance, display, record })
    current = arrived
    if (!next.loaded) {
      next.loaded = true
      call(next, "onLoad")
    }
    if (!display.aborted) call(next, "onShow")
    // 交还本次到达的作用域。同步钩子可能已换绑或移除该实例。
    return arrived
  }

  // 结果等待跟随条目绑定。暂时被下一页覆盖不换绑，撤销展示仍中止普通任务。
  function binding(instance) {
    const page = pages.get(instance)
    if (!page || instance.aborted) return
    page.binding ??= new AbortController()
    return AbortSignal.any([instance, page.binding.signal])
  }

  function rebind(previous) {
    if (owner.signal.aborted || !current?.instance || current !== previous) return false
    const page = pages.get(current.instance)
    const before = page.record
    const prior = page.binding
    page.binding = undefined
    page.record = new AbortController()
    const record = AbortSignal.any([current.display, page.record.signal])
    current = Object.freeze({ ...current, record })
    prior?.abort()
    before.abort()
    return true
  }

  function dispose(instance) {
    const page = pages.get(instance)
    if (!page) return false
    pages.delete(instance)
    const visible = current?.instance === instance
    if (visible) current = undefined
    page.lifetime.abort()
    if (visible) leave(page)
    else if (!page.leaving) call(page, "onDispose")
    return true
  }

  return Object.freeze({
    mount, commit, rebind, dispose,
    show: (previous, instance) => !!enter(previous, instance),
    current: () => current,
    ...navigationSlot(() => current, enter, navigation, binding),
    stop() {
      if (owner.signal.aborted) return
      owner.abort()
      for (const instance of pages.keys()) dispose(instance)
    }
  })
}
