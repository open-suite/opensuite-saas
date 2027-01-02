package online.opensuite.app

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.WebStorage
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Which organisation's Open Suite this app opens. */
class SetupActivity : Activity() {
    private lateinit var field: EditText
    private lateinit var note: TextView
    private lateinit var go: Button

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val d = resources.displayMetrics.density
        fun px(v: Int) = (v * d).toInt()
        field = EditText(this).apply {
            hint = "office.example.com"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_GO
            setSingleLine()
            setText(Store.origin(this@SetupActivity).removePrefix("https://"))
            setOnEditorActionListener { _, _, _ -> check(); true }
        }
        note = TextView(this).apply { textSize = 15f; setTextColor(getColor(R.color.muted)); setPadding(0, px(12), 0, px(12)) }
        go = Button(this).apply { text = "Continue"; setOnClickListener { check() } }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(px(28), px(28), px(28), px(28))
            setBackgroundColor(getColor(R.color.ground))
            fitsSystemWindows = true
            addView(TextView(this@SetupActivity).apply { text = "Your organisation's address"; textSize = 24f; setTextColor(getColor(R.color.ink)) })
            addView(TextView(this@SetupActivity).apply {
                text = "The address you open Open Suite at in a browser."
                textSize = 15f; setTextColor(getColor(R.color.muted)); setPadding(0, px(8), 0, px(16))
            })
            addView(field, LinearLayout.LayoutParams(-1, -2))
            addView(note)
            addView(go, LinearLayout.LayoutParams(-1, px(56)))
        })
    }

    private fun check() {
        val origin = originOf(field.text.toString())
        if (origin == null) {
            note.text = "Enter an address such as office.example.com."
            return
        }
        go.isEnabled = false
        note.text = "Checking…"
        Thread {
            val wrong = problem(origin)
            runOnUiThread {
                go.isEnabled = true
                note.text = wrong.orEmpty()
                if (wrong == null) use(origin)
            }
        }.start()
    }

    /** Open Suite answers /api/health with {"ok":…,"engines":{…}}. */
    private fun problem(origin: String): String? = try {
        val c = URL("$origin/api/health").openConnection() as HttpURLConnection
        c.connectTimeout = 10_000
        c.readTimeout = 10_000
        c.instanceFollowRedirects = false
        try {
            val isIt = c.responseCode == 200 && JSONObject(c.inputStream.bufferedReader().readText()).has("engines")
            if (isIt) null else "There is no Open Suite at that address."
        } finally {
            c.disconnect()
        }
    } catch (e: org.json.JSONException) {
        "There is no Open Suite at that address."
    } catch (e: Exception) {
        "That address can't be reached. Check it, and your connection."
    }

    private fun use(origin: String) {
        fun done() {
            startActivity(Intent(this, MainActivity::class.java).setAction(MainActivity.RESET)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
            finish()
        }
        if (origin == Store.origin(this)) return done()
        // Another organisation: nothing of the last one stays on the phone.
        Store.setOrigin(this, origin)
        PushService.sync(this)
        WebStorage.getInstance().deleteAllData()
        CookieManager.getInstance().removeAllCookies { done() }
    }

    companion object {
        /** https://host[:port] for what a person types or pastes, or null. */
        fun originOf(typed: String): String? {
            val host = typed.trim().lowercase().removePrefix("https://").removePrefix("http://").substringBefore('/').trimEnd('.')
            return if (Regex("""([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,}(:\d{1,5})?""").matches(host)) "https://$host" else null
        }
    }
}
