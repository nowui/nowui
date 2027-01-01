package nowui.android

private object InputReader {
    init { System.loadLibrary("nowui_android") }

    external fun index(
        generation: Long, digest: ByteArray, build: ByteArray, abi: ByteArray, theme: ByteArray,
        manifest: ByteArray, page: ByteArray, index: IntArray,
    ): Int
}

internal class InputBinding(val input: Int, val echo: Int, val name: String)

/** Rust 已核同一状态的空初值、读写和回显。名称只从这份页快照取。 */
internal fun TextInstallation.readInput(manifest: ByteArray, block: ByteArray): InputBinding {
    require(manifest.size in 1..16384 && block.size in 1..65536)
    val bytes = block.copyOf()
    val index = IntArray(4)
    val status = InputReader.index(
        generation, digestBytes(), buildId.encodeToByteArray(), sdkAbi.encodeToByteArray(),
        theme.encodeToByteArray(), manifest, bytes, index,
    )
    check(status == 0) { "输入页读取失败，状态码 $status" }
    val (input, echo, start, length) = index
    check(start in bytes.indices && length in 1..bytes.size - start)
    return InputBinding(input, echo, bytes.decodeToString(start, start + length, throwOnInvalidSequence = true))
}
