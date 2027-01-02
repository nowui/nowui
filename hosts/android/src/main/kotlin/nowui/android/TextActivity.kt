package nowui.android

import android.app.Activity
import android.os.Looper
import android.view.WindowInsets
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.window.BackEvent
import android.window.OnBackAnimationCallback
import android.window.OnBackInvokedDispatcher
import java.lang.ref.WeakReference

/** 每个 Activity 独立重建，安装方须在替换或撤销前同步撤下旧页。 */
abstract class TextActivity : Activity() {
    protected abstract fun currentInstallation(): TextInstallation?

    private var page: ScrollView? = null
    private var input: InputRoot? = null
    private var display = Any()
    private var installation: TextInstallation? = null
    private var back: Back? = null
    private var mounting = false
    private var resumed = false

    protected fun mountTexts(manifest: ByteArray, block: ByteArray) {
        mount { approved ->
            val labels = approved.read(manifest, block)
            val column = LinearLayout(this)
            column.orientation = LinearLayout.VERTICAL
            for (label in labels) {
                val view = TextView(this)
                view.tag = label.reference
                view.text = label.text
                column.addView(view)
            }
            column
        }
    }

    /** 结束动作只撤本次展示。已聚焦、组字中或有草稿的输入页不能被直接替换。 */
    protected fun mountInput(manifest: ByteArray, block: ByteArray) = mountEditor(manifest, block, number = false)

    protected fun mountNumberInput(manifest: ByteArray, block: ByteArray) = mountEditor(manifest, block, number = true)

    private fun mountEditor(manifest: ByteArray, block: ByteArray, number: Boolean): () -> Unit {
        val mounted = mount { InputRoot(this, it.readInput(manifest, block, number)) { resumed } }
        val owner = WeakReference(this)
        return {
            check(Looper.myLooper() === Looper.getMainLooper())
            owner.get()?.let { if (it.display === mounted) it.withdrawTexts() }
        }
    }

    private fun mount(make: (TextInstallation) -> LinearLayout): Any {
        check(Looper.myLooper() === Looper.getMainLooper() && !mounting && input?.canReplace() != false)
        mounting = true
        try {
            fun live(expected: Any) = display === expected && !isDestroyed && !isFinishing && !isChangingConfigurations
            val previous = display
            val approved = checkNotNull(currentInstallation())
            check(live(previous))
            val column = make(approved)
            val root = ScrollView(this)
            root.addView(column)
            root.setOnApplyWindowInsetsListener { view, insets ->
                val types = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or
                    WindowInsets.Type.ime()
                val edges = insets.getInsets(types)
                view.setPadding(edges.left, edges.top, edges.right, edges.bottom)
                WindowInsets.CONSUMED
            }
            check(currentInstallation() == approved && live(previous) && input?.canReplace() != false)
            cancelBack()
            check(live(previous))
            val mounted = Any()
            val old = input
            display = mounted
            page = root
            input = column as? InputRoot
            installation = approved
            try {
                old?.stop()
                check(live(mounted))
                setContentView(root)
                fun current() = currentInstallation() == approved && live(mounted) &&
                    page === root && column.parent === root && root.rootView === window.peekDecorView()
                check(current())
                input?.start { current() && root.isAttachedToWindow }
                if (resumed) enableBack()
                return mounted
            } catch (failure: Throwable) {
                if (display === mounted) withdrawTexts()
                throw failure
            }
        } finally {
            mounting = false
        }
    }

    protected fun withdrawTexts() {
        check(Looper.myLooper() === Looper.getMainLooper())
        val old = page
        val editor = input
        display = Any()
        page = null
        input = null
        installation = null
        cancelBack()
        editor?.stop()
        old?.removeAllViews()
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        val previous = display
        val current = currentInstallation()
        if (display !== previous) return
        if (installation != current) withdrawTexts()
        else if (resumed) {
            enableBack()
            input?.refresh()
        }
    }

    override fun onPause() {
        resumed = false
        cancelBack()
        super.onPause()
    }

    override fun onDestroy() {
        withdrawTexts()
        super.onDestroy()
    }

    private fun enableBack() {
        if (back != null || !resumed) return
        val root = page ?: return
        val callback = Back(root)
        back = callback
        onBackInvokedDispatcher.registerOnBackInvokedCallback(
            OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback,
        )
    }

    private fun cancelBack() {
        val callback = back ?: return
        back = null
        onBackInvokedDispatcher.unregisterOnBackInvokedCallback(callback)
        callback.root.translationX = 0f
    }

    // 每次恢复或换页均新建回调。手势预览只改变位移，不能提前关闭或提交。
    private inner class Back(val root: ScrollView) : OnBackAnimationCallback {
        // 按下和抬起可能分发给不同的回调。每次预览只由收到开始事件的原页确认。
        private var preview: Any? = null
        private var confirming = false

        private fun current() = back === this && page === root && resumed &&
            !isFinishing && !isDestroyed && !isChangingConfigurations

        override fun onBackStarted(event: BackEvent) {
            if (!current()) return
            preview = Any()
            root.translationX = 0f
        }

        override fun onBackProgressed(event: BackEvent) {
            if (preview == null || !current()) return
            val direction = if (event.swipeEdge == BackEvent.EDGE_RIGHT) -1 else 1
            root.translationX = direction * root.width * event.progress * 0.1f
        }

        override fun onBackCancelled() {
            preview = null
            if (back === this) root.translationX = 0f
        }

        override fun onBackInvoked() {
            val started = preview ?: return
            if (confirming || !current()) return
            confirming = true
            try {
                val approved = currentInstallation()
                if (preview !== started || !current()) return
                preview = null
                if (approved == null || approved != installation) {
                    withdrawTexts()
                    return
                }
                cancelBack()
                finishAfterTransition()
            } finally {
                confirming = false
            }
        }
    }
}
