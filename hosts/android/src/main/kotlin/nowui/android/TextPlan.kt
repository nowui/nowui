package nowui.android

/** 由安装方独立保留并核准，不能从待打开的清单现取。换装必须换代。 */
data class TextInstallation(
    val generation: Long,
    val manifestSha256: String,
    val buildId: String,
    val sdkAbi: String,
    val theme: String,
) {
    init {
        require(generation > 0)
        for (id in listOf(manifestSha256, buildId, sdkAbi, theme)) {
            require(id.length == 64 && id.all { it in '0'..'9' || it in 'a'..'f' })
        }
    }
}

internal fun TextInstallation.digestBytes() =
    ByteArray(32) { i -> manifestSha256.substring(i * 2, i * 2 + 2).toInt(16).toByte() }

internal data class Label(val reference: Int, val text: String)

private object TextReader {
    init {
        System.loadLibrary("nowui_android")
    }

    external fun read(
        generation: Long, digest: ByteArray, build: ByteArray, abi: ByteArray, theme: ByteArray,
        manifest: ByteArray, page: ByteArray, labels: IntArray, bytes: ByteArray,
    ): Int
}

/** JNI 在同一调用中释放页句柄。读取结果只有在原安装仍有效时才能挂载。 */
internal fun TextInstallation.read(manifest: ByteArray, page: ByteArray): List<Label> {
    val labels = IntArray(512 * 3)
    val bytes = ByteArray(49152)
    val count = TextReader.read(
        generation, digestBytes(), buildId.encodeToByteArray(), sdkAbi.encodeToByteArray(),
        theme.encodeToByteArray(), manifest, page, labels, bytes,
    )
    check(count in 1..labels.size / 3) { "静态正文读取失败，状态码 ${-count}" }
    val decoded = mutableMapOf<IntRange, String>()
    return List(count) { index ->
        val i = index * 3
        val start = labels[i + 1]
        val length = labels[i + 2]
        check(start >= 0 && length in 0..bytes.size - start)
        val text = decoded.getOrPut(start until start + length) {
            bytes.decodeToString(start, start + length, throwOnInvalidSequence = true)
        }
        Label(labels[i], text)
    }
}
