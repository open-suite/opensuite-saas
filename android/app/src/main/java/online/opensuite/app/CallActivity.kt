package online.opensuite.app

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.WindowCompat

/** Who is calling, over the lock screen: nothing else of the app shows there.
 *  Join asks for the phone to be unlocked first. */
class CallActivity : Activity() {
    private var tag = ""
    private val main = Handler(Looper.getMainLooper())

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        showing = this
        WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightStatusBars =
            resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK != Configuration.UI_MODE_NIGHT_YES
        render(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        render(intent)
    }

    private fun render(i: Intent) {
        tag = i.getStringExtra("tag").orEmpty()
        val url = i.getStringExtra("url").orEmpty()
        val d = resources.displayMetrics.density
        fun px(v: Int) = (v * d).toInt()
        fun text(s: String, size: Float, color: Int) = TextView(this).apply {
            text = s; textSize = size; setTextColor(getColor(color)); gravity = Gravity.CENTER
        }
        val buttons = LinearLayout(this).apply {
            gravity = Gravity.CENTER
            fun add(label: String, color: Int, run: () -> Unit) = addView(
                Button(this@CallActivity).apply {
                    text = label; textSize = 18f; isAllCaps = false
                    setTextColor(Color.WHITE)
                    backgroundTintList = ColorStateList.valueOf(color)
                    setOnClickListener { run() }
                },
                LinearLayout.LayoutParams(0, px(64), 1f).apply { setMargins(px(8), 0, px(8), 0) },
            )
            add("Decline", 0xFFD93025.toInt()) {
                sendBroadcast(ActionReceiver.decline(this@CallActivity, this@CallActivity.tag, url))
                finishAndRemoveTask()
            }
            add("Join", 0xFF1E8E3E.toInt()) { join(url) }
        }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(px(24), px(48), px(24), px(48))
            setBackgroundColor(getColor(R.color.ground))
            addView(text(i.getStringExtra("title").orEmpty(), 28f, R.color.ink))
            addView(text(i.getStringExtra("where").orEmpty(), 18f, R.color.muted), LinearLayout.LayoutParams(-1, -2).apply { setMargins(0, px(8), 0, px(64)) })
            addView(buttons, LinearLayout.LayoutParams(-1, -2))
        })
        main.removeCallbacksAndMessages(null)
        main.postDelayed({ finishAndRemoveTask() }, 60_000)
    }

    private fun join(url: String) {
        fun go() {
            Notify.cancel(this, tag)
            startActivity(Intent(this, MainActivity::class.java).setAction(MainActivity.OPEN).putExtra("url", url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            finishAndRemoveTask()
        }
        val guard = getSystemService(KeyguardManager::class.java)
        if (!guard.isKeyguardLocked) return go()
        guard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() = go()
        })
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        if (showing === this) showing = null
        super.onDestroy()
    }

    companion object {
        @Volatile private var showing: CallActivity? = null

        /** The call was answered elsewhere, or is over. */
        fun close(tag: String) {
            val a = showing ?: return
            a.main.post { if (a.tag == tag) a.finishAndRemoveTask() }
        }
    }
}
