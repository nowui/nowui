package nowui.android

internal object InputReader {
    init { System.loadLibrary("nowui_android") }

    external fun index(
        generation: Long, digest: ByteArray, build: ByteArray, abi: ByteArray, theme: ByteArray,
        manifest: ByteArray, page: ByteArray, index: IntArray,
    ): Int

    external fun numberIndex(
        generation: Long, digest: ByteArray, build: ByteArray, abi: ByteArray, theme: ByteArray,
        manifest: ByteArray, page: ByteArray, index: IntArray,
    ): Int

    // 正数为规范 ASCII 长度，零为清空。未完成、格式错误和越界分别为 -1、-2、-3。
    external fun numberValue(text: String, output: ByteArray): Int
}

internal sealed class InputBinding(val input: Int, val name: String) {
    class Text(input: Int, val echo: Int, name: String) : InputBinding(input, name)
    class Number(input: Int, name: String) : InputBinding(input, name)
}

/** Rust 按指定入口核同一状态的初值和读写。名称只从这份页快照取。 */
internal fun TextInstallation.readInput(manifest: ByteArray, block: ByteArray, number: Boolean): InputBinding {
    require(manifest.size in 1..16384 && block.size in 1..65536)
    val bytes = block.copyOf()
    val index = IntArray(if (number) 3 else 4)
    val read = if (number) InputReader::numberIndex else InputReader::index
    val status = read(
        generation, digestBytes(), buildId.encodeToByteArray(), sdkAbi.encodeToByteArray(),
        theme.encodeToByteArray(), manifest, bytes, index,
    )
    check(status == 0) { "输入页读取失败，状态码 $status" }
    val start = index[index.size - 2]
    val length = index.last()
    check(start in bytes.indices && length in 1..bytes.size - start)
    val name = bytes.decodeToString(start, start + length, throwOnInvalidSequence = true)
    return if (number) InputBinding.Number(index[0], name) else InputBinding.Text(index[0], index[1], name)
}
