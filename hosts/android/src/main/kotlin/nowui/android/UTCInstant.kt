package nowui.android

private object InstantReader {
    init { System.loadLibrary("nowui_android") }

    external fun check(utf8: ByteArray): Boolean
}

/** 只持有已核准格式的 UTC 原文。显示文字和事件时间均不参与比较。 */
class UTCInstant private constructor(private val bytes: ByteArray) : Comparable<UTCInstant> {
    companion object {
        fun fromUtf8(utf8: ByteArray): UTCInstant? {
            if (utf8.size != 27) return null
            val copy = utf8.copyOf()
            return if (InstantReader.check(copy)) UTCInstant(copy) else null
        }
    }

    val utf8: ByteArray get() = bytes.copyOf()

    override fun compareTo(other: UTCInstant): Int {
        // 校验后的 27 字节均为 ASCII。
        for (i in bytes.indices) {
            val order = bytes[i].compareTo(other.bytes[i])
            if (order != 0) return order
        }
        return 0
    }

    override fun equals(other: Any?): Boolean = other is UTCInstant && bytes.contentEquals(other.bytes)
    override fun hashCode(): Int = bytes.contentHashCode()
}
