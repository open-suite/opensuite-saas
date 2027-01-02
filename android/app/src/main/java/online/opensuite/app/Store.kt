package online.opensuite.app

import android.content.Context
import android.webkit.CookieManager
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

data class Switches(val chat: Boolean, val calls: Boolean, val mail: Boolean) {
    val any get() = chat || calls || mail
    fun json() = JSONObject().put("chat", chat).put("calls", calls).put("mail", mail)
}

/** What the app remembers: the address, and this phone's notifications. */
object Store {
    private fun p(ctx: Context) = ctx.getSharedPreferences("app", Context.MODE_PRIVATE)

    /** https://host, or "" until one is chosen. */
    fun origin(ctx: Context): String = p(ctx).getString("origin", "")!!
    fun setOrigin(ctx: Context, origin: String) {
        forgetPush(ctx)
        p(ctx).edit().putString("origin", origin).commit()
    }

    fun device(ctx: Context): String = p(ctx).getString("device", "")!!
    fun after(ctx: Context): Long = p(ctx).getLong("after", 0)
    fun setAfter(ctx: Context, seq: Long) = p(ctx).edit().putLong("after", seq).apply()
    fun switches(ctx: Context) = p(ctx).let { Switches(it.getBoolean("chat", false), it.getBoolean("calls", false), it.getBoolean("mail", false)) }
    fun pushOn(ctx: Context) = device(ctx).isNotEmpty() && switches(ctx).any

    /** The session cookie, copied from the web view's own store when the
     *  notifications are turned on, so the service need not load a web view. */
    fun cookie(ctx: Context): String = p(ctx).getString("cookie", "")!!
    fun takeCookie(ctx: Context) {
        val all = CookieManager.getInstance().getCookie(origin(ctx)) ?: ""
        p(ctx).edit().putString("cookie", all.split("; ").firstOrNull { it.startsWith("os_s=") } ?: "").commit()
    }

    fun setDevice(ctx: Context, id: String, s: Switches) {
        val e = p(ctx).edit()
        if (id != device(ctx)) e.putLong("after", 0)
        e.putString("device", id).putBoolean("chat", s.chat).putBoolean("calls", s.calls).putBoolean("mail", s.mail).commit()
    }

    fun forgetPush(ctx: Context) {
        p(ctx).edit().remove("device").remove("after").remove("cookie").remove("chat").remove("calls").remove("mail").commit()
    }

    fun lastUpdateCheck(ctx: Context) = p(ctx).getLong("updateCheck", 0)
    fun setLastUpdateCheck(ctx: Context, at: Long) = p(ctx).edit().putLong("updateCheck", at).apply()
}

/** Requests to the organisation's server outside the web view. */
object Api {
    val agent = "OpenSuiteAndroid/${BuildConfig.VERSION_NAME}"

    fun open(ctx: Context, path: String): HttpURLConnection =
        (URL(Store.origin(ctx) + path).openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false // the cookie goes to this server only
            setRequestProperty("Cookie", Store.cookie(ctx))
            setRequestProperty("User-Agent", agent)
        }

    fun post(ctx: Context, path: String, body: JSONObject = JSONObject()): Pair<Int, JSONObject?> {
        val c = open(ctx, path)
        try {
            c.requestMethod = "POST"
            c.doOutput = true
            c.connectTimeout = 15_000
            c.readTimeout = 20_000
            c.setRequestProperty("Content-Type", "application/json")
            c.outputStream.use { it.write(body.toString().toByteArray()) }
            val code = c.responseCode
            return code to if (code == 200) JSONObject(c.inputStream.bufferedReader().readText()) else null
        } finally {
            c.disconnect()
        }
    }

    /** Registers this phone for s, or removes it when s is all off. */
    fun register(ctx: Context, s: Switches): Int {
        val (code, out) = post(ctx, "/api/push/app", s.json().put("device", Store.device(ctx)))
        if (out != null) Store.setDevice(ctx, out.getString("id"), s)
        return code
    }
}
