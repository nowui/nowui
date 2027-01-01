import { taskSlot } from "./tasks.mjs"

export function showRead(window, instance, query, host) {
  return reader(window, instance, query, host, value => {
    if (value !== null && typeof value !== "string") throw new TypeError("展示值不符合合同")
    return { value: value ?? "", empty: value === null }
  })
}

function exact(value, names) {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      !Object.isFrozen(value) || Reflect.ownKeys(value).length !== names.length) return false
  return names.every(name => {
    const property = Object.getOwnPropertyDescriptor(value, name)
    return property?.enumerable && Object.hasOwn(property, "value")
  })
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// 主键来源、排序与文本列由宿主按同版安装及查询计划核准。只接受 SDK 返回的
// 默认首分页。没有行版本，始终整页替换，不重排、不拼页、不从缺行推断删除。
export function showList(window, instance, query, host) {
  if (!exact(query, ["kind", "operation", "body", "list"]) || query.body !== "{}" ||
      !exact(query.operation, []) ||
      !exact(query.list, ["key", "text", "defaultPageSize", "maxItems", "maxLength"])) {
    throw new TypeError("缺少已核准的列表查询")
  }
  const { key, text, defaultPageSize, maxItems, maxLength } = query.list
  if (typeof key !== "string" || !key || typeof text !== "string" || !text || key === text ||
      !Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > 100 ||
      !Number.isSafeInteger(defaultPageSize) || defaultPageSize < 1 || defaultPageSize > maxItems ||
      !Number.isSafeInteger(maxLength) || maxLength < 1 || maxLength > 4096) throw new TypeError("列表声明无效")

  const size = BigInt(defaultPageSize)
  return reader(window, instance, query, host, result => {
    if (!exact(result, ["list", "total"])) throw new TypeError("列表结果无效")
    const { list, total } = result
    if (typeof total !== "bigint" || total < 0n || total > 9223372036854775807n ||
        !Array.isArray(list) || !Object.isFrozen(list) || list.length > maxItems ||
        BigInt(list.length) !== (total < size ? total : size) || Reflect.ownKeys(list).length !== list.length + 1) {
      throw new TypeError("首分页行数不符")
    }
    const rows = []
    let previous = ""
    for (let i = 0; i < list.length; i++) {
      const row = Object.getOwnPropertyDescriptor(list, i)?.value
      if (!exact(row, [key, text])) throw new TypeError("列表列不符")
      const id = row[key], label = row[text]
      if (typeof id !== "string" || !uuid.test(id) || id <= previous ||
          typeof label !== "string" || !label.isWellFormed() || label.includes("\0") ||
          label.length > 2 * maxLength) throw new TypeError("列表行无效")
      if (label.length > maxLength) {
        let length = 0
        for (const _ of label) if (++length > maxLength) throw new TypeError("列表文本超长")
      }
      previous = id
      rows.push(Object.freeze({ key: id, text: label }))
    }
    return { value: Object.freeze(rows), empty: !rows.length }
  })
}

// 每个页面实例持有一次。仅由已提交的 onShow 调用，展示期由 pageWindow 管理。
// query 是同一实装中独立获准的原查询引用，不用名称查找。
function reader(window, instance, query, host, project) {
  if (!query || query !== host.query || query.kind !== "query" || !Object.isFrozen(query) ||
      [host.capture, host.confirm, host.mask].some(fn => typeof fn !== "function")) {
    throw new TypeError("缺少已核准的展示查询")
  }
  let frame, record

  function visible() {
    const view = frame
    if (view && !view.current()) view.clear()
    return frame?.kind
  }

  function onShow(apply) {
    const page = window.current()
    if (!page?.record || page.instance !== instance || page.record.aborted || record === page.record) return
    // 捕获、确认及应用都可能同步重入同一条记录。
    record = page.record
    const scope = host.capture(window, page)
    if (scope?.query !== query || scope.page !== page || scope.window !== window ||
        !(scope.signal instanceof AbortSignal) || !Object.isFrozen(scope) ||
        typeof scope.read !== "function" || typeof scope.current !== "function") throw new Error("展示读取作用域无效")
    const signal = AbortSignal.any([page.record, scope.signal])
    // 任何一次核权失效都终止本帧，重授只对新动作生效。
    let valid = true, checking = false
    function current() {
      if (!valid) return false
      if (checking || signal.aborted) valid = false
      else {
        checking = true
        try {
          if (scope.current() !== true || window.current() !== page || signal.aborted) valid = false
        } catch {
          valid = false
        }
        checking = false
      }
      return valid
    }
    const start = taskSlot(signal)
    return start(async ({ wait, publish }) => {
      // 先核捕获的原作用域。read 经原查询授权取票，之后 current 须核回同一张票。
      if (!current()) return
      const result = await wait(scope.read)
      if (!current()) return
      const { value, empty } = project(result)
      if (!current()) return
      const token = Object.freeze({})
      const proof = await wait(stop => host.confirm(token, empty, stop))
      if (proof !== token || !current()) return
      publish(() => {
        // apply 可能只写了一部分就同步离开。先登记遮蔽，成功前不开放读取。
        const view = { current, clear }
        function clear() {
          if (frame !== view) return
          frame = undefined
          signal.removeEventListener("abort", clear)
          host.mask(token)
        }
        frame = view
        signal.addEventListener("abort", clear, { once: true })
        try {
          if (apply(value, token, current, clear) === true && current() && frame === view) {
            view.kind = empty ? "empty" : "value"
          }
        } finally {
          if (!view.kind) clear()
        }
      })
    })?.done
  }

  return Object.freeze({ onShow, visible })
}
