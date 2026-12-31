import { checkInput, format, range, type Parsed } from "./parse.js"

const min = -(1n << 63n)
const max = (1n << 63n) - 1n

export const Int64 = Object.freeze({
  parse(text: string): Parsed<bigint> {
    const error = checkInput(text)
    if (error) return error
    if (!/^-?[0-9]+$/.test(text)) return format

    const value = BigInt(text)
    if (value < min || value > max) return range
    return { ok: true, value }
  }
})
