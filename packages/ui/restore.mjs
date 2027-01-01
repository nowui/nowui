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

// 只读清单由可信宿主独立核准。current 同步复核期限、权限和最后已确认修订。
// read 只读该修订的完整受控快照，宿主负责原件真实性及存储隔离。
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
        (fields[name] !== "ordinaryText" && fields[name] !== "ordinaryBoolean")) return
  }
  const current = () => !signal.aborted && host.current(manifest) === true && !signal.aborted
  if (!current()) return
  const saved = await host.read(manifest, signal)
  if (!current() || !exact(saved, ["partition", "revision", "values"]) ||
      saved.revision !== revision || !exact(saved.partition, parts) ||
      !parts.every(part => saved.partition[part] === partition[part]) ||
      !exact(saved.values, names)) return

  const initial = {}
  for (const name of names) {
    const value = saved.values[name]
    if (typeof value !== (fields[name] === "ordinaryText" ? "string" : "boolean")) return
    initial[name] = value
  }
  if (current()) return Object.freeze(initial)
}
