import { staticRowWindow } from "../ui/rows.mjs"

// 只接当前已核准的静态表格。宿主另核集合完整性，换源须关闭原窗口。
export function tableWindow(table, complete) {
  if (complete !== true) return
  const { rowKey, columns, rows } = table ?? {}
  if (typeof rowKey !== "string" || !rowKey ||
      !Array.isArray(columns) || !columns.length || !Array.isArray(rows) || !rows.length) return
  const order = [...columns]
  const fields = order.map(column => column?.colKey)
  if (fields.some(field => typeof field !== "string" || !field) ||
      new Set(fields).size !== fields.length) return

  // 固定行键和按声明排列的原文。包括本页以外的行，避免同键串用状态。
  const keys = new Set()
  const source = []
  for (const row of rows) {
    const { key, cells } = row ?? {}
    if (typeof key !== "string" || !key || keys.has(key) ||
        !Array.isArray(cells) || cells.length !== fields.length) return
    keys.add(key)
    const texts = []
    for (const cell of cells) {
      const { field, text } = cell ?? {}
      if (field !== fields[texts.length] || typeof text !== "string" ||
          (field === rowKey && text !== key)) return
      texts.push(text)
    }
    source.push(Object.freeze({ key, texts: Object.freeze(texts) }))
  }

  const window = staticRowWindow(source.length)
  let sorted = source, lastColumn, lastDescending = false
  // 发起时占用本次窗口。宿主准备好采用时只允许最新一页交付一次。
  function prepare(current, pageSize, column, descending = false) {
    const accept = window.begin()
    if (!accept || !Number.isSafeInteger(current) || current < 1 ||
        !Number.isSafeInteger(pageSize) || pageSize < 1 ||
        current > Math.ceil(source.length / pageSize) ||
        typeof descending !== "boolean" || (column === undefined && descending)) return

    // 同值保持原集合顺序。切换列或方向才重排，翻页只取当前段。
    if (column !== lastColumn || descending !== lastDescending) {
      const index = order.indexOf(column)
      if (column !== undefined && index < 0) return
      sorted = column === undefined ? source : source.toSorted((left, right) => {
        const a = left.texts[index], b = right.texts[index]
        if (a === b) return 0
        return (a < b ? -1 : 1) * (descending ? -1 : 1)
      })
      lastColumn = column
      lastDescending = descending
    }
    const start = (current - 1) * pageSize
    const page = Object.freeze(sorted.slice(start, start + pageSize))
    return () => accept(page) ? page : undefined
  }

  const { bindings, read, update, close } = window
  return Object.freeze({ prepare, bindings, read, update, close })
}
