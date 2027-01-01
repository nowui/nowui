import { readInstant } from 'libnowui_harmony.so'

export function instantRetainsOriginal(): void {
  const raw = '2024-02-29T23:59:59.000001Z'
  const bytes = new Uint8Array(raw.length + 2)
  for (let i = 0; i < raw.length; i++) {
    bytes[i + 1] = raw.charCodeAt(i)
  }
  const view = bytes.subarray(1, 1 + raw.length)
  const first = readInstant(view)
  view[25]++
  const second = readInstant(view)
  if (first !== raw || second !== '2024-02-29T23:59:59.000002Z' || first >= second) {
    throw new Error('UTC precision lost')
  }
  view[3]--
  if (readInstant(view) !== undefined || readInstant(bytes) !== undefined) {
    throw new Error('Invalid UTC input accepted')
  }
}
