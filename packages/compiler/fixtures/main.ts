import { value as read } from "#source"

function echo(read: string) {
  return read
}

const sum: number = read + read
throw new Error("分析时不得执行源码")
