import { checkInput, format, limit, type Parsed } from "./parse.js"

type Rounding = { readonly scale: number, readonly rounding: "halfUp" }

const maxDigits = 1000
const bound = 10n ** BigInt(maxDigits)
const create = Symbol("Decimal")

function checkRounding({ scale, rounding }: Rounding): number {
  if (rounding !== "halfUp") throw new RangeError("舍入方式必须是 halfUp")
  if (!Number.isInteger(scale) || scale < 0 || scale > maxDigits) {
    throw new RangeError("小数位数必须是 0 到 1000 的整数")
  }
  return scale
}

function powerOfTen(exponent: number): bigint {
  return 10n ** BigInt(exponent)
}

function absolute(value: bigint): bigint {
  return value < 0n ? -value : value
}

// 直接用目标小数位上的余数判断半数，避免先取中间精度再舍入。
function halfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new RangeError("除数不能为零")
  const quotient = numerator / denominator
  const remainder = numerator % denominator
  if (absolute(remainder) * 2n < absolute(denominator)) return quotient
  const negative = (numerator < 0n) !== (denominator < 0n)
  return negative ? quotient - 1n : quotient + 1n
}

/** 值等于整数系数除以 10 的 scale 次方。字段的小数位数由 SDK 在编码时检查。 */
export class Decimal {
  readonly #coefficient: bigint
  readonly #scale: number

  private constructor(key: symbol, coefficient: bigint, scale: number) {
    if (key !== create) throw new TypeError("请用 Decimal.parse 或 Decimal.fromInteger 创建值")
    this.#coefficient = coefficient
    this.#scale = scale
    Object.freeze(this)
  }

  static parse(text: string): Parsed<Decimal> {
    const error = checkInput(text)
    if (error) return error
    if (!/^-?[0-9]+(?:\.[0-9]+)?$/.test(text)) return format

    const point = text.indexOf(".")
    const scale = point < 0 ? 0 : text.length - point - 1
    const value = Decimal.#normalize(BigInt(text.replace(".", "")), scale)
    return value ? { ok: true, value } : limit
  }

  static fromInteger(value: number | bigint): Decimal {
    if (typeof value !== "bigint" && !Number.isSafeInteger(value)) {
      throw new RangeError("请传入安全整数或 bigint")
    }
    return Decimal.#result(BigInt(value), 0)
  }

  static #normalize(coefficient: bigint, scale: number): Decimal | undefined {
    if (coefficient === 0n) return new Decimal(create, 0n, 0)
    // 只移除小数部分末尾的零。长尾一次截去，避免逐位做大整数除法。
    if (scale > 0 && coefficient % 10n === 0n) {
      const digits = coefficient.toString()
      let end = digits.length
      while (scale > 0 && digits[end - 1] === "0") {
        end--
        scale--
      }
      coefficient = BigInt(digits.slice(0, end))
    }
    if (coefficient <= -bound || coefficient >= bound || scale > maxDigits) return undefined
    return new Decimal(create, coefficient, scale)
  }

  static #result(coefficient: bigint, scale: number): Decimal {
    const value = Decimal.#normalize(coefficient, scale)
    if (!value) throw new RangeError("Decimal 计算结果超过精度上限")
    return value
  }

  #atScale(scale: number): bigint {
    if (scale === this.#scale) return this.#coefficient
    return this.#coefficient * powerOfTen(scale - this.#scale)
  }

  add(this: Decimal, other: Decimal): Decimal {
    const scale = Math.max(this.#scale, other.#scale)
    return Decimal.#result(this.#atScale(scale) + other.#atScale(scale), scale)
  }

  subtract(this: Decimal, other: Decimal): Decimal {
    const scale = Math.max(this.#scale, other.#scale)
    return Decimal.#result(this.#atScale(scale) - other.#atScale(scale), scale)
  }

  multiply(this: Decimal, other: Decimal): Decimal {
    return Decimal.#result(this.#coefficient * other.#coefficient, this.#scale + other.#scale)
  }

  divide(this: Decimal, other: Decimal, options: Rounding): Decimal {
    const scale = checkRounding(options)
    const shift = scale + other.#scale - this.#scale
    const numerator = this.#coefficient * powerOfTen(Math.max(shift, 0))
    const denominator = other.#coefficient * powerOfTen(Math.max(-shift, 0))
    return Decimal.#result(halfUp(numerator, denominator), scale)
  }

  round(this: Decimal, options: Rounding): Decimal {
    const scale = checkRounding(options)
    if (scale >= this.#scale) return this
    const divisor = powerOfTen(this.#scale - scale)
    return Decimal.#result(halfUp(this.#coefficient, divisor), scale)
  }

  compare(this: Decimal, other: Decimal): -1 | 0 | 1 {
    const scale = Math.max(this.#scale, other.#scale)
    const left = this.#atScale(scale)
    const right = other.#atScale(scale)
    return left < right ? -1 : left > right ? 1 : 0
  }

  toString(this: Decimal): string {
    if (this.#scale === 0) return this.#coefficient.toString()
    const sign = this.#coefficient < 0n ? "-" : ""
    const digits = absolute(this.#coefficient).toString().padStart(this.#scale + 1, "0")
    return sign + digits.slice(0, -this.#scale) + "." + digits.slice(-this.#scale)
  }
}
