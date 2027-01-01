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

/** 全屏静态正文。每个 Activity 独立重建，安装方须在替换或撤销前同步撤下旧页。 */
abstract class TextActivity : Activity() {
    protected abstract fun currentInstallation(): TextInstallation?

    private var page: ScrollView? = null
    private var installation: TextInstallation? = null
    private var back: Back? = null
    private var mounting = false
    private var resumed = false

    protected fun mountTexts(manifest: ByteArray, block: ByteArray) {
        check(Looper.myLooper() === Looper.getMainLooper() && !mounting)
        mounting = true
        try {
            val previous = page
            val approved = checkNotNull(currentInstallation())
            check(!isDestroyed && !isFinishing)
            val labels = approved.read(manifest, block)
            val column = LinearLayout(this)
            column.orientation = LinearLayout.VERTICAL
            for (label in labels) {
                val view = TextView(this)
                view.tag = label.reference
                view.text = label.text
                column.addView(view)
            }
            val root = ScrollView(this)
            root.addView(column)
            root.setOnApplyWindowInsetsListener { view, insets ->
                val types = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or
                    WindowInsets.Type.ime()
                val edges = insets.getInsets(types)
                view.setPadding(edges.left, edges.top, edges.right, edges.bottom)
                WindowInsets.CONSUMED
            }
            check(currentInstallation() == approved && !isDestroyed && !isFinishing)
            check(page === previous)
            cancelBack()
            page = root
            installation = approved
            setContentView(root)
            if (resumed && page === root) enableBack()
        } finally {
            mounting = false
        }
    }

    protected fun withdrawTexts() {
        check(Looper.myLooper() === Looper.getMainLooper())
        cancelBack()
        page?.removeAllViews()
        page = null
        installation = null
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        if (installation != currentInstallation()) withdrawTexts()
        else enableBack()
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
