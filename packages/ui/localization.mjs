// 输入来自编译器已核准的同版目录。窗口独立选表，不能为单条缺译换表。
function select(locales, fallback, requested) {
  const wanted = new Intl.Locale(requested)
  if (locales.includes(wanted.baseName)) return wanted.baseName
  const script = wanted.maximize().script
  for (const name of fallback) {
    const candidate = new Intl.Locale(name)
    if (candidate.language === wanted.language && candidate.maximize().script === script) return name
  }
  return fallback[0]
}

function invalid() {
  throw new TypeError("消息或参数与已选目录不符")
}

// 仅供宿主按已绑定的消息键调用，每次换语言生成一个新的值，旧窗口不受影响。
export function windowLanguage({ locales, fallback, catalogs }, requested) {
  const locale = select(locales, fallback, requested)
  const table = catalogs.get(locale)
  if (!table || !locales.includes(locale) || !Intl.PluralRules.supportedLocalesOf(locale).length) invalid()
  const rules = new Intl.PluralRules(locale, { type: "cardinal" })
  const numbers = new Intl.NumberFormat(locale)
  const info = new Intl.Locale(locale)
  const direction = (info.getTextInfo?.() ?? info.textInfo)?.direction
  if (direction !== "ltr" && direction !== "rtl") invalid()

  function format(key, ...args) {
    if (typeof key !== "string" || !key || key === "constructor" || key === "prototype" ||
        key === "__proto__" || !Object.hasOwn(table, key)) invalid()
    const message = table[key]
    if (typeof message === "string") {
      if (args.length || !/[^\s\u0085]/u.test(message) || /[{}]/.test(message)) invalid()
      return message
    }
    const params = args[0]
    if (!message || typeof message !== "object" || args.length !== 1 ||
        !params || typeof params !== "object" || Reflect.ownKeys(params).length !== 1) invalid()
    const count = Object.getOwnPropertyDescriptor(params, "count")?.value
    if (!Number.isSafeInteger(count)) invalid()
    const category = rules.select(count)
    if (!Object.hasOwn(message, category)) invalid()
    const branch = message[category]
    if (typeof branch !== "string" || !branch.includes("{count}") ||
        /[{}]/.test(branch.replaceAll("{count}", ""))) invalid()
    return branch.replaceAll("{count}", numbers.format(count))
  }
  return Object.freeze({ locale, direction, format })
}
