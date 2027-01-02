package nowui.android

import android.content.Context
import android.text.Editable
import android.text.TextWatcher
import android.view.ContentInfo
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inputmethod.BaseInputConnection
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView

// deleteSurroundingText 按 UTF-16 单元删除，可暂时留下半个字符。等待原编辑器修复。
private fun String.completeText(): Boolean {
    var i = 0
    while (i < length) {
        if (!this[i].isSurrogate()) i++
        else if (hasSurrogatePairAt(i)) i += 2
        else return false
    }
    return true
}

/** 每次挂载独占一个编辑器。只读其已确认的文本，不回写编辑器或选区。 */
internal class InputRoot(
    context: Context,
    binding: InputBinding,
    private val resumed: () -> Boolean,
) : LinearLayout(context) {
    private var current: (() -> Boolean)? = null
    private var checking = false
    private var batching = false
    private var receiving = false
    private var changed = false
    private val echo = when (binding) {
        is InputBinding.Text -> TextView(context).apply {
            tag = binding.echo
            text = ""
        }
        is InputBinding.Number -> null
    }
    // 独立数值页只有一个直接绑定的状态。原文始终留在编辑器内。
    private var numberValue: String? = null
    private val field = object : EditText(context) {
        override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
            super.onInitializeAccessibilityNodeInfo(info)
            info.hintText = binding.name
        }

        override fun onBeginBatchEdit() {
            super.onBeginBatchEdit()
            batching = true
        }

        // finishComposingText 可以只移除组字标记，不再触发文字变化。
        override fun onEndBatchEdit() {
            super.onEndBatchEdit()
            batching = false
            if (changed) reflect()
        }

        // 多项粘贴会依次替换选区、插入换行和下一项，且可能没有输入法批次。
        // 让系统完成原操作后再判一次，不能把第一个合法前缀交给数值状态。
        override fun onReceiveContent(payload: ContentInfo): ContentInfo? {
            if (echo != null) return super.onReceiveContent(payload)
            if (current == null || receiving) return payload
            receiving = true
            var completed = false
            try {
                val remaining = super.onReceiveContent(payload)
                completed = true
                return remaining
            } finally {
                receiving = false
                if (current == null) text.clear()
                else if (completed) refresh()
                else changed = false
            }
        }
    }

    private val edits = object : TextWatcher {
        override fun beforeTextChanged(text: CharSequence, start: Int, count: Int, after: Int) = Unit
        override fun onTextChanged(text: CharSequence, start: Int, before: Int, count: Int) = Unit
        override fun afterTextChanged(text: Editable) {
            if (current == null || text !== field.text) return
            changed = true
            if (!batching) reflect()
        }
    }

    init {
        orientation = VERTICAL
        field.tag = binding.input
        // 保留原过滤器，避免 setSingleLine 隐式引入新的长度截断。
        val filters = field.filters
        field.isSingleLine = true
        field.filters = filters
        field.isSaveEnabled = false
        field.setText("")
        addView(field)
        if (echo != null) addView(echo)
    }

    private fun confirmed() = !batching && !receiving &&
        BaseInputConnection.getComposingSpanStart(field.text) == -1 &&
        BaseInputConnection.getComposingSpanEnd(field.text) == -1

    fun canReplace() = !checking && !field.hasFocus() && confirmed() && field.text.isEmpty()

    fun start(attached: () -> Boolean) {
        current = attached
        field.addTextChangedListener(edits)
    }

    private fun ready() = resumed() && windowVisibility == VISIBLE && isShown

    private fun active(): Boolean {
        if (current?.invoke() == true && current != null &&
            field.parent === this && (echo == null || echo.parent === this)) return ready()
        stop()
        return false
    }

    // 暂停后输入法仍可结束组字。恢复和窗口可见的次序不固定，只重读原控件。
    fun refresh() {
        if (changed && !batching && !checking) reflect()
    }

    override fun onVisibilityAggregated(isVisible: Boolean) {
        super.onVisibilityAggregated(isVisible)
        if (isVisible) refresh()
    }

    private fun reflect() {
        if (current == null || receiving || !ready()) return
        if (checking) return stop()
        checking = true
        try {
            val raw = field.text
            val wasConfirmed = confirmed()
            val value = if (wasConfirmed && (echo != null || raw.length <= 1024)) raw.toString() else null
            if (!active() || !wasConfirmed || raw !== field.text || !confirmed()) return
            if (value != null && (!value.completeText() || !value.contentEquals(raw))) return
            if (echo == null) {
                confirmNumber(raw, value)
            } else if (value != null) {
                changed = false
                if (!value.contentEquals(echo.text)) {
                    echo.text = value
                    active()
                }
            }
        } finally {
            checking = false
        }
    }

    private fun confirmNumber(raw: Editable, snapshot: String?) {
        // 已确认但超长时，连原文快照也不复制。
        val bytes = ByteArray(1003)
        val count = if (snapshot == null) -3 else InputReader.numberValue(snapshot, bytes)
        val message = when (count) {
            -1 -> null // 允许保留末尾小数点，等待继续输入。
            -2 -> "请输入有效的小数"
            -3 -> "数值超出输入上限"
            in 0..bytes.size -> null
            else -> return stop()
        }
        if (field.error != message) field.error = message
        if (!active() || !confirmed() || raw !== field.text) return
        if (snapshot == null && raw.length <= 1024 || snapshot != null && !snapshot.contentEquals(raw)) return
        changed = false
        if (count < 0) return
        val next = if (count == 0) null else bytes.decodeToString(0, count)
        if (next != numberValue) numberValue = next
    }

    fun stop() {
        if (current == null) return
        current = null
        field.removeTextChangedListener(edits)
        visibility = GONE
        field.isEnabled = false
        field.text.clear()
        numberValue = null
        if (echo != null) echo.text = "" else field.error = null
    }

    override fun onDetachedFromWindow() {
        stop()
        super.onDetachedFromWindow()
    }
}
