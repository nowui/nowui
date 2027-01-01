import { contrast } from "../ui/theme.mjs"

// 仅在 bitmapCache 的同步 draw 内使用。宿主提供本次借用专属、尚未显示的画布，
// 按原件和实际承载面核准着色与方向。借用返回成功后才可显示，不能改写共享位图。
export function paintBitmap(context, bitmap, appearance) {
  const { width, height } = bitmap
  if (!width || !height || context.canvas.width !== width || context.canvas.height !== height ||
      context.isContextLost()) return false

  const { kind, monochrome, directional, direction, foreground, background } = appearance
  if (direction !== "ltr" && direction !== "rtl") return false
  if (typeof directional !== "boolean" || typeof monochrome !== "boolean") return false
  if (kind !== "icon" && kind !== "image") return false
  if (kind === "image" && (monochrome || directional)) return false
  if (monochrome && !contrast(foreground, background, "boundary").passed) return false

  context.reset()
  context.save()
  try {
    if (directional && direction === "rtl") {
      context.translate(width, 0)
      context.scale(-1, 1)
    }
    context.drawImage(bitmap, 0, 0)
    if (monochrome) {
      context.globalCompositeOperation = "source-in"
      context.fillStyle = foreground
      context.fillRect(0, 0, width, height)
    }
    return !context.isContextLost()
  } finally {
    context.restore()
  }
}
