package nowui.android

private object ListReader {
    init { System.loadLibrary("nowui_android") }

    external fun index(
        generation: Long, digest: ByteArray, build: ByteArray, abi: ByteArray, theme: ByteArray,
        manifest: ByteArray, page: ByteArray, rows: IntArray,
    ): Int
}

/** 每次展示独占一个原页快照。原键按原文比较，不参与显示。 */
internal class FixedRows private constructor(
    private val count: Int,
    private val bytes: ByteArray,
    private val rows: IntArray,
    private val installation: TextInstallation,
    private var current: (() -> TextInstallation?)?,
) {
    private val owner = Thread.currentThread()
    private var checking = false

    fun stop() {
        check(Thread.currentThread() === owner)
        current = null
    }

    fun active(): Boolean {
        if (Thread.currentThread() !== owner || checking) return false
        val read = current ?: return false
        checking = true
        var valid = false
        try {
            valid = read() == installation && current != null
            return valid
        } finally {
            checking = false
            if (!valid) stop()
        }
    }

    val size: Int get() {
        check(active())
        return count
    }

    private fun string(index: Int): String {
        val start = rows[index]
        return bytes.decodeToString(start, start + rows[index + 1], throwOnInvalidSequence = true)
    }

    fun key(position: Int): String {
        check(position in 0 until size)
        return string(STRIDE * position + 1)
    }

    class Row internal constructor(val reference: Int, val text: String)

    fun row(position: Int): Row {
        check(position in 0 until size)
        val i = STRIDE * position
        return Row(rows[i], string(i + 3))
    }

    companion object {
        private const val STRIDE = 5
        private const val MAX_ROWS = 509

        fun read(
            manifest: ByteArray, block: ByteArray, capacity: Int = MAX_ROWS,
            current: () -> TextInstallation?,
        ): FixedRows {
            require(manifest.size in 1..16384 && block.size in 1..65536 && capacity in 1..MAX_ROWS)
            val installed = checkNotNull(current())
            val input = block.copyOf()
            val rows = IntArray(capacity * STRIDE)
            val count = with(installed) {
                ListReader.index(
                    generation, digestBytes(), buildId.encodeToByteArray(), sdkAbi.encodeToByteArray(),
                    theme.encodeToByteArray(), manifest, input, rows,
                )
            }
            check(count in 1..capacity) { "静态列表读取失败，状态码 ${-count}" }
            fun bounds(index: Int, minimum: Int) {
                val offset = rows[index]
                check(offset in 0..input.size && rows[index + 1] in minimum..input.size - offset)
            }
            for (position in 0 until count) {
                val i = position * STRIDE
                check(rows[i] == 4 + position)
                bounds(i + 1, 1)
                bounds(i + 3, 0)
            }
            return FixedRows(count, input, rows, installed, current).also { check(it.active()) }
        }
    }

    /** 复用时先使旧绑定失效。即使重绑同一键，也必须用本次返回的行对象核对。 */
    class Slot {
        private val owner = Thread.currentThread()
        private var binding: Any? = null
        private var page: FixedRows? = null

        fun bind(rows: FixedRows, position: Int): Row {
            check(Thread.currentThread() === owner && rows.owner === owner)
            val pending = Any()
            binding = pending
            page = null
            val item = rows.row(position)
            check(binding === pending)
            page = rows
            binding = item
            return item
        }

        fun current(item: Row): Boolean =
            Thread.currentThread() === owner && binding === item && page?.active() == true && binding === item

        fun clear() {
            check(Thread.currentThread() === owner)
            binding = null
            page = null
        }
    }
}
