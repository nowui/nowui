// 版本同时固定候选、合成与择优规则。仅核实不透明 sRGB8 承载面。
export const algorithm = "linear-srgb8-64-v1"
export const defaultBrand = "#4488ff"
const black = "#000000"
const white = "#ffffff"
const limits = Object.freeze({ text: 4.5, largeText: 3, boundary: 3 })

function color(value) {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) throw new TypeError("缺少可核验的 sRGB8 实色")
  return value.toLowerCase()
}

function linear(byte) {
  const value = byte / 255
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

function quantize(value) {
  const encoded = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055
  return Math.round(encoded * 255).toString(16).padStart(2, "0")
}

function channels(hex) {
  return [1, 3, 5].map(i => linear(Number.parseInt(hex.slice(i, i + 2), 16)))
}

function mix(base, tint, amount) {
  const other = channels(tint)
  return "#" + channels(base).map((x, i) => quantize(x * (1 - amount) + other[i] * amount)).join("")
}

function overlay(base, tint, opacity) {
  return mix(base, tint, Math.round(255 * opacity) / 255)
}

function luminance(hex) {
  const [r, g, b] = channels(hex)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrast(foreground, background, usage) {
  if (!Object.hasOwn(limits, usage)) throw new TypeError("未指定可读性用途")
  const a = luminance(color(foreground)), b = luminance(color(background))
  const minimum = limits[usage]
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  return { foreground, background, usage, ratio, minimum, passed: ratio >= minimum }
}

// 先核全部实际状态，再比较各状态相对原种子的最大线性通道偏移。
// 黑向优先，最后按量化 RGB 比较。重合的量化候选只算一次。
function choose(name, seed, states, evaluate) {
  const original = states(seed).map(channels)
  const seen = new Set()
  let best
  for (const toward of [black, white]) {
    for (let step = 0; step <= 64; step++) {
      const base = mix(seed, toward, step / 64)
      if (seen.has(base)) continue
      seen.add(base)
      const colors = states(base)
      const result = evaluate(colors)
      if (!result) continue
      const distance = Math.max(...colors.flatMap((value, i) =>
        channels(value).map((v, j) => Math.abs(v - original[i][j]))))
      const candidate = { base, toward, step, distance, ...result }
      if (base === seed) return candidate
      if (!best || distance < best.distance || (distance === best.distance && toward === best.toward && base < best.base)) {
        best = candidate
      }
    }
  }
  if (!best) throw new RangeError(name + " 没有满足全部状态的颜色")
  return best
}

// 多个相邻背景必须由同一个前景满足，缺少承载面时不能推断可读。
export function against(role, seed, usage, backgrounds) {
  if (!Array.isArray(backgrounds) || !backgrounds.length) throw new TypeError("缺少 " + role + " 承载面")
  const actual = [...new Set(Array.from(backgrounds, color))]
  return choose(`${role} (${usage}, ${actual.join(", ")})`, color(seed), x => [x], ([value]) => {
    const checks = actual.map(bg => contrast(value, bg, usage))
    if (checks.every(c => c.passed)) return { checks }
  })
}

function palette(brand, dark) {
  const surface = dark ? "#121212" : white
  const ink = dark ? white : black
  const states = ["normal", "hover", "pressed", "disabled"]
  const backgrounds = base => [base, overlay(base, ink, 0.08), overlay(base, ink, 0.16), overlay(base, surface, 0.08)]
  const solid = choose(`solid (text + boundary, ${surface})`, brand, backgrounds, colors => {
    const outlines = colors.map(bg => contrast(bg, surface, "boundary"))
    if (outlines.some(c => !c.passed)) return
    for (const foreground of [ink, dark ? black : white]) {
      const checks = colors.map(bg => contrast(foreground, bg, "text"))
      if (checks.every(c => c.passed)) return {
        background: Object.fromEntries(states.map((state, i) => [state, colors[i]])),
        foreground, checks: [...outlines, ...checks]
      }
    }
  })
  const selection = overlay(surface, brand, 0.12)
  return {
    surface, solid, selection,
    text: against("text", ink, "text", [surface]),
    emphasis: against("emphasis", brand, "text", [surface]),
    selectedText: against("selectedText", brand, "text", [selection]),
    error: against("error", "#b42318", "text", [surface, selection]),
    boundary: against("boundary", brand, "boundary", [surface, selection]),
    // 焦点环两侧均为承载面，内侧须留同色间隔。无间隔的布局需另核相邻色。
    focus: against("focus", brand, "boundary", [surface])
  }
}

export function deriveTheme(input) {
  const brand = color(arguments.length === 0 ? defaultBrand : input)
  return { algorithm, brand, light: palette(brand, false), dark: palette(brand, true) }
}

export const slots = Object.freeze({
  Page: Object.freeze({ background: "surface" }),
  Text: Object.freeze({ foreground: "text.base" }),
  Button: buttonSlots
})

function buttonSlots({ disabled, pressed, hover, focused }) {
  const state = disabled ? "disabled" : pressed ? "pressed" : hover ? "hover" : "normal"
  return { background: "solid.background." + state, foreground: "solid.foreground", focusRing: focused ? "focus.base" : null }
}
