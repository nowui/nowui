// 分区由宿主从当前窗口的恢复目标取得。无任职时也要显式给出 null。
const parts = ["application", "domain", "account", "appointment", "record", "draft", "contract", "generation"]

function exact(data, names) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false
  const prototype = Object.getPrototypeOf(data)
  if (prototype !== Object.prototype && prototype !== null) return false
  return Reflect.ownKeys(data).length === names.length && names.every(name => {
    const property = Object.getOwnPropertyDescriptor(data, name)
    return property?.enumerable && Object.hasOwn(property, "value")
  })
}

function restoreInstant(Instant, raw) {
  if (typeof raw !== "string" || raw.length !== 27 || !raw.endsWith("Z")) return
  const parsed = Instant.parse(raw)
  if (parsed?.ok === true && parsed.value instanceof Instant &&
      Reflect.apply(Instant.prototype.toString, parsed.value, []) === raw) return parsed.value
}

// 只读清单由可信宿主独立核准。current 同步复核期限、权限和最后已确认修订。
// read 只读该修订的完整受控快照，宿主负责原件真实性及存储隔离。
// 仅获准恢复瞬时时，宿主从同次安装提供 Instant 类，快照只提供规范原文。
export async function restoreDraft(host) {
  const { manifest, signal } = host
  if (signal?.aborted !== false || typeof host.current !== "function" || typeof host.read !== "function" ||
      !Object.isFrozen(manifest) || !exact(manifest, ["partition", "revision", "fields"])) return
  const { partition, revision, fields } = manifest
  if (!Object.isFrozen(partition) || !exact(partition, parts) ||
      !Number.isSafeInteger(revision) || revision < 1) return
  for (const part of parts) {
    const id = partition[part]
    if (part === "appointment" && id === null) continue
    if (typeof id !== "string" || !id) return
  }

  if (!fields || !Object.isFrozen(fields)) return
  const names = Object.keys(fields)
  if (!names.length || !exact(fields, names)) return
  for (const name of names) {
    if (!name || name === "__proto__" ||
        !["ordinaryText", "ordinaryBoolean", "ordinaryInstant"].includes(fields[name])) return
  }
  const needsInstant = names.some(name => fields[name] === "ordinaryInstant")
  const Instant = needsInstant ? host.Instant : undefined
  if (needsInstant && (typeof Instant !== "function" || typeof Instant.parse !== "function" ||
      typeof Instant.prototype?.compare !== "function" || typeof Instant.prototype.toString !== "function")) return
  const current = () => !signal.aborted && host.current(manifest) === true &&
    (!needsInstant || host.Instant === Instant) && !signal.aborted
  if (!current()) return
  const saved = await host.read(manifest, signal)
  if (!current() || !exact(saved, ["partition", "revision", "values"]) ||
      saved.revision !== revision || !exact(saved.partition, parts) ||
      !parts.every(part => saved.partition[part] === partition[part]) ||
      !exact(saved.values, names)) return

  const initial = {}
  for (const name of names) {
    const value = saved.values[name]
    if (fields[name] === "ordinaryInstant") {
      const instant = restoreInstant(Instant, value)
      if (!instant) return
      initial[name] = instant
      continue
    }
    if (typeof value !== (fields[name] === "ordinaryText" ? "string" : "boolean")) return
    initial[name] = value
  }
  if (current()) return Object.freeze(initial)
}
