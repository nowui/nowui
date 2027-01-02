package nowui.android

import android.content.Context
import android.text.Editable
import android.text.TextWatcher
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
    private var changed = false
    private val echo = TextView(context)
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
        echo.tag = binding.echo
        echo.text = ""
        addView(field)
        addView(echo)
    }

    private fun confirmed() = !batching &&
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
            field.parent === this && echo.parent === this) return ready()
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
        if (current == null || !ready()) return
        if (checking) return stop()
        checking = true
        try {
            val value = if (confirmed()) field.text.toString() else null
            if (!active() || value == null || !confirmed() || !value.completeText() ||
                !value.contentEquals(field.text)) return
            changed = false
            if (!value.contentEquals(echo.text)) {
                echo.text = value
                active()
            }
        } finally {
            checking = false
        }
    }

    fun stop() {
        if (current == null) return
        current = null
        field.removeTextChangedListener(edits)
        visibility = GONE
        field.isEnabled = false
        field.text.clear()
        echo.text = ""
    }

    override fun onDetachedFromWindow() {
        stop()
        super.onDetachedFromWindow()
    }
}
