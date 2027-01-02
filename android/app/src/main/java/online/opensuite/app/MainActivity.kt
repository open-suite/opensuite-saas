package online.opensuite.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.Dialog
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Message
import android.os.PowerManager
import android.print.PrintAttributes
import android.print.PrintManager
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.core.content.IntentCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStream
import java.net.URLDecoder

/**
 * The web app, in a web view that only ever shows the organisation's own
 * address. What a browser can't do for it goes over one bridge, the page's
 * `OpenSuiteApp` object (web/src/lib/android.js), which exists on that
 * address's main frame alone.
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var frame: FrameLayout
    private var origin = ""
    private var failed: AlertDialog? = null
    private var chosen: ValueCallback<Array<Uri>>? = null
    private var asked: (() -> Unit)? = null // what waits on a permission answer
    private var popup: Dialog? = null
    private var meeting = false // the page is in one

    /** What another app shared, until the page has taken it. */
    private class Shared(val text: String, val subject: String, val files: List<Uri>)
    @Volatile private var shared: Shared? = null
    private val saving = HashMap<String, Pair<Uri, OutputStream>>()

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        origin = Store.origin(this)
        if (origin.isEmpty()) {
            startActivity(Intent(this, SetupActivity::class.java))
            finish()
            return
        }
        WindowCompat.setDecorFitsSystemWindows(window, false)
        bars()
        frame = FrameLayout(this).apply { setBackgroundColor(getColor(R.color.ground)) }
        setContentView(frame)
        // The page is laid out between the system bars and above the keyboard.
        ViewCompat.setOnApplyWindowInsetsListener(frame) { v, insets ->
            val i = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(i.left, i.top, i.right, i.bottom)
            WindowInsetsCompat.CONSUMED
        }
        makeWeb()
        if (Build.VERSION.SDK_INT >= 33) onBackInvokedDispatcher.registerOnBackInvokedCallback(0) { back() }
        if (!handle(intent)) web.loadUrl("$origin/")
        PushService.sync(this)
        Updater.checkDaily(this)
    }

    private fun bars() {
        val light = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK != Configuration.UI_MODE_NIGHT_YES
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    override fun onConfigurationChanged(c: Configuration) {
        super.onConfigurationChanged(c)
        bars()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setUp(w: WebView) {
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = false
            allowFileAccess = false
            allowContentAccess = false
            userAgentString = "$userAgentString ${Api.agent}"
        }
        w.setBackgroundColor(getColor(R.color.ground))
        w.setDownloadListener { url, _, disposition, mime, _ -> download(url, disposition, mime) }
    }

    private fun makeWeb() {
        web = WebView(this)
        setUp(web)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web.webViewClient = Client()
        web.webChromeClient = Chrome()
        WebViewCompat.addWebMessageListener(web, "OpenSuiteApp", setOf(origin)) { _, message, _, mainFrame, reply ->
            if (mainFrame) message.data?.let { bridge(JSONObject(it), reply) }
        }
        ServiceWorkerController.getInstance().setServiceWorkerClient(object : ServiceWorkerClient() {
            override fun shouldInterceptRequest(request: WebResourceRequest) = sharedFile(request.url)
        })
        frame.addView(web, FrameLayout.LayoutParams(-1, -1))
    }

    private fun ours(u: Uri?) = u != null && "${u.scheme}://${u.encodedAuthority}".lowercase() == origin

    // --- arriving: a notification, a link, a share -------------------------

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handle(intent)
    }

    /** Opens what the intent names. False when it names nothing. */
    private fun handle(i: Intent): Boolean {
        // Coming back through the recent list hands over the old intent.
        if (i.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return false
        when (i.action) {
            OPEN -> {
                val url = i.getStringExtra("url").orEmpty()
                if (!url.startsWith("/") || url.startsWith("//")) return false
                go(url)
            }
            Intent.ACTION_VIEW -> {
                val u = i.data ?: return false
                if (!ours(u)) {
                    outside(u)
                    return false
                }
                go(u.toString().substring(origin.length).ifEmpty { "/" })
            }
            Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE -> {
                val files = if (i.action == Intent.ACTION_SEND) {
                    listOfNotNull(IntentCompat.getParcelableExtra(i, Intent.EXTRA_STREAM, Uri::class.java))
                } else {
                    IntentCompat.getParcelableArrayListExtra(i, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
                }
                // Only what another app offers: never a file of this app's own.
                val offered = files.filter { it.scheme == "content" && it.authority?.startsWith(packageName) != true }
                shared = Shared(i.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty(), i.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty(), offered)
                go("/share")
            }
            UPDATE -> {
                Updater.offer(this)
                return false
            }
            else -> return false
        }
        return true
    }

    /** Goes to a path of the web app, without a reload when it is running. */
    private fun go(path: String) {
        popup?.dismiss()
        if (!ours(Uri.parse(web.url ?: ""))) {
            web.loadUrl(origin + path)
            return
        }
        // The page answers true when it took it (lib/android.js).
        web.evaluateJavascript("!!(window.osOpen && window.osOpen(${JSONObject.quote(path)}))") {
            if (it != "true") web.loadUrl(origin + path)
        }
    }

    /** Another site, or a mail or phone link: another app's business. */
    private fun outside(u: Uri) {
        if (u.scheme !in setOf("https", "http", "mailto", "tel", "sms", "geo")) return
        val i = Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE)
        // A link this app itself would be handed again goes to the browser.
        if (u.scheme == "https" && packageManager.resolveActivity(i, 0)?.activityInfo?.packageName == packageName) {
            i.selector = Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_BROWSER)
        }
        try {
            startActivity(i)
        } catch (e: ActivityNotFoundException) {
            Toast.makeText(this, "No app on this phone opens that link.", Toast.LENGTH_LONG).show()
        }
    }

    /** A shared file, read by the page at /_app/shared/<n>. The bytes come
     *  straight from the app that shared it; nothing is copied first. */
    private fun sharedFile(u: Uri): WebResourceResponse? {
        if (!ours(u) || u.path?.startsWith("/_app/shared/") != true) return null
        val uri = u.lastPathSegment?.toIntOrNull()?.let { shared?.files?.getOrNull(it) }
        val body = try {
            uri?.let { contentResolver.openInputStream(it) }
        } catch (e: Exception) {
            null
        } ?: return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), null)
        return WebResourceResponse(contentResolver.getType(uri!!) ?: "application/octet-stream", null, 200, "OK", mapOf("Cache-Control" to "no-store"), body)
    }

    private fun describe(s: Shared): JSONObject {
        val files = JSONArray()
        s.files.forEachIndexed { n, uri ->
            var name = ""
            var size = -1L
            try {
                contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use {
                    if (it.moveToFirst()) {
                        name = it.getString(0).orEmpty()
                        if (!it.isNull(1)) size = it.getLong(1)
                    }
                }
            } catch (_: Exception) {
            }
            val type = contentResolver.getType(uri) ?: "application/octet-stream"
            if (name.isEmpty()) name = "Shared file " + (n + 1) + (MimeTypeMap.getSingleton().getExtensionFromMimeType(type)?.let { ".$it" } ?: "")
            files.put(JSONObject().put("name", name).put("type", type).put("size", size).put("url", "/_app/shared/$n"))
        }
        return JSONObject().put("text", s.text).put("subject", s.subject).put("files", files)
    }

    // --- the bridge ---------------------------------------------------------

    /** Each request carries an id, and gets one answer with the same id. */
    private fun bridge(m: JSONObject, reply: JavaScriptReplyProxy) {
        fun answer(v: JSONObject = JSONObject()) = runOnUiThread { reply.postMessage(v.put("id", m.optInt("id")).toString()) }
        when (m.optString("do")) {
            "state" -> answer(state())
            // Turns this phone's notifications to what the person chose.
            "push" -> {
                val s = Switches(m.optBoolean("chat"), m.optBoolean("calls"), m.optBoolean("mail"))
                allow(s.any) {
                    if (s.any && !allowed()) return@allow answer(state())
                    Store.takeCookie(this)
                    Thread {
                        val code = try {
                            Api.register(this, s)
                        } catch (e: Exception) {
                            0
                        }
                        runOnUiThread {
                            PushService.sync(this)
                            if (code == 200 && s.any) askBattery()
                            answer(state().put("failed", code != 200))
                        }
                    }.start()
                }
            }
            "battery" -> { askBattery(); answer() }
            "shared" -> Thread { answer(JSONObject().put("shared", shared?.let(::describe) ?: JSONObject.NULL)) }.start()
            "sharedDone" -> { shared = null; answer() }
            "signedOut" -> {
                Store.forgetPush(this)
                PushService.sync(this)
                answer()
            }
            "opened" -> { Notify.opened(this, m.optString("path")); answer() }
            "address" -> { startActivity(Intent(this, SetupActivity::class.java)); answer() }
            "print" -> {
                getSystemService(PrintManager::class.java).print(title(), web.createPrintDocumentAdapter(title()), PrintAttributes.Builder().build())
                answer()
            }
            "meeting" -> { meeting(m.optBoolean("on")); answer() }
            "save" -> Thread { answer(JSONObject().put("ok", save(m))) }.start()
            else -> answer()
        }
    }

    /** In a meeting with the microphone allowed, a service keeps it running
     *  behind other apps. */
    private fun meeting(on: Boolean) {
        meeting = on
        if (!on) return MeetingService.stop(this)
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return
        try {
            MeetingService.start(this)
        } catch (e: IllegalStateException) {
            // Left for another app in the same moment.
            Log.w("OpenSuite", "meeting", e)
        }
    }

    private fun title() = web.title?.ifEmpty { null } ?: "Open Suite"

    private fun allowed() = getSystemService(android.app.NotificationManager::class.java).areNotificationsEnabled()

    private fun exempt() = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)

    private fun state(): JSONObject = Store.switches(this).json()
        .put("version", BuildConfig.VERSION_NAME).put("allowed", allowed()).put("battery", exempt())

    /** Asks for the notification permission if it is needed, then goes on.
     *  Once refused Android no longer asks, so the settings page opens. */
    private fun allow(wanted: Boolean, then: () -> Unit) {
        if (!wanted || allowed()) return then()
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            val before = shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)
            asked = {
                if (!allowed() && !before && !shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) settings()
                then()
            }
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), ASK)
        } else {
            settings()
            then()
        }
    }

    private fun settings() = startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))

    /** Lets the connection run while the phone is idle. Android shows its own
     *  question; refused, notifications can come late. */
    @SuppressLint("BatteryLife")
    private fun askBattery() {
        if (exempt()) return
        try {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (e: ActivityNotFoundException) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, permissions, results)
        asked.also { asked = null }?.invoke()
    }

    // --- files out ----------------------------------------------------------

    private fun download(url: String, disposition: String?, mime: String?) {
        val u = Uri.parse(url)
        if (!ours(u)) return outside(u)
        val name = fileName(disposition) ?: URLUtil.guessFileName(url, disposition, mime)
        val r = DownloadManager.Request(u).setTitle(name).setMimeType(mime)
            .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url).orEmpty())
            .addRequestHeader("User-Agent", Api.agent)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        if (Build.VERSION.SDK_INT >= 29) r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        else r.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name)
        getSystemService(DownloadManager::class.java).enqueue(r)
        Toast.makeText(this, "Downloading $name", Toast.LENGTH_SHORT).show()
    }

    /** A file the page made itself (an export), sent over in parts. */
    private fun save(m: JSONObject): Boolean = try {
        val key = m.getString("key")
        val name = m.optString("name", "file").replace('/', '-')
        synchronized(saving) {
            val (uri, out) = saving.getOrPut(key) {
                val u = if (Build.VERSION.SDK_INT >= 29) {
                    contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, ContentValues().apply {
                        put(MediaStore.Downloads.DISPLAY_NAME, name)
                        put(MediaStore.Downloads.MIME_TYPE, m.optString("type").ifEmpty { "application/octet-stream" })
                        put(MediaStore.Downloads.IS_PENDING, 1)
                    })!!
                } else {
                    Uri.fromFile(java.io.File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), name))
                }
                u to contentResolver.openOutputStream(u)!!
            }
            out.write(Base64.decode(m.optString("part"), Base64.DEFAULT))
            if (m.optBoolean("last")) {
                out.close()
                saving.remove(key)
                if (Build.VERSION.SDK_INT >= 29) contentResolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
                runOnUiThread { Toast.makeText(this, "$name is in Downloads", Toast.LENGTH_LONG).show() }
            }
        }
        true
    } catch (e: Exception) {
        false
    }

    // --- the web view -------------------------------------------------------

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (ours(request.url) || request.url.scheme == "blob") return false
            if (request.isForMainFrame) outside(request.url)
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) = sharedFile(request.url)

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            val path = Uri.parse(url).encodedPath.orEmpty()
            Notify.opened(this@MainActivity, path)
        }

        // A page that goes away whole can't say that its meeting is over.
        override fun onPageStarted(view: WebView, url: String, icon: android.graphics.Bitmap?) = meeting(false)

        override fun onPageFinished(view: WebView, url: String) = CookieManager.getInstance().flush()

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame || failed != null) return
            failed = AlertDialog.Builder(this@MainActivity)
                .setTitle("Open Suite can't be reached")
                .setMessage("Check your connection. The address is ${origin.removePrefix("https://")}.")
                .setPositiveButton("Try again") { _, _ -> view.loadUrl("$origin/") }
                .setNegativeButton("Change address") { _, _ -> startActivity(Intent(this@MainActivity, SetupActivity::class.java)) }
                .setOnDismissListener { failed = null }
                .show()
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            // Android took the page's process back for its memory.
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
            if (view === web) {
                meeting(false)
                makeWeb()
                web.loadUrl("$origin/")
            }
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            chosen?.onReceiveValue(null)
            chosen = callback
            val i = params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
            return try {
                startActivityForResult(i, CHOOSE)
                true
            } catch (e: ActivityNotFoundException) {
                chosen = null
                false
            }
        }

        /** Camera and microphone, for meetings on our own address only. */
        override fun onPermissionRequest(request: PermissionRequest) {
            val needs = buildMap {
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in request.resources) put(PermissionRequest.RESOURCE_VIDEO_CAPTURE, Manifest.permission.CAMERA)
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in request.resources) put(PermissionRequest.RESOURCE_AUDIO_CAPTURE, Manifest.permission.RECORD_AUDIO)
            }
            if (needs.isEmpty() || !ours(request.origin)) return request.deny()
            fun has(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED
            fun finish() {
                val granted = needs.filterValues(::has).keys
                if (granted.isEmpty()) return request.deny()
                request.grant(granted.toTypedArray())
                if (meeting) meeting(true) // the microphone came on during the meeting
            }
            val missing = needs.values.filterNot(::has)
            if (missing.isEmpty()) return finish()
            asked = ::finish
            requestPermissions(missing.toTypedArray(), ASK)
        }

        /** window.open: another site goes to its own app; a picture or page of
         *  ours opens over this one, and Back closes it. */
        override fun onCreateWindow(view: WebView, dialog: Boolean, gesture: Boolean, result: Message): Boolean {
            if (!gesture) return false
            val child = WebView(this@MainActivity)
            setUp(child)
            child.settings.builtInZoomControls = true
            child.settings.displayZoomControls = false
            val over = Dialog(this@MainActivity, android.R.style.Theme_DeviceDefault_NoActionBar)
            child.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                    if (ours(r.url) || r.url.scheme == "blob") return false
                    over.dismiss()
                    outside(r.url)
                    return true
                }

                override fun onPageStarted(v: WebView, url: String, icon: android.graphics.Bitmap?) {
                    val u = Uri.parse(url)
                    if (ours(u) || u.scheme == "blob") over.show()
                }
            }
            child.webChromeClient = object : WebChromeClient() {
                override fun onCloseWindow(w: WebView) = over.dismiss()
            }
            over.setContentView(child)
            over.setOnDismissListener { child.destroy(); if (popup === over) popup = null }
            popup = over
            (result.obj as WebView.WebViewTransport).webView = child
            result.sendToTarget()
            return true
        }
    }

    @Deprecated("The platform's Activity has no newer way")
    override fun onActivityResult(code: Int, result: Int, data: Intent?) {
        super.onActivityResult(code, result, data)
        if (code != CHOOSE) return
        val clip = data?.clipData
        val picked = when {
            result != RESULT_OK -> null
            clip != null -> Array(clip.itemCount) { clip.getItemAt(it).uri }
            else -> WebChromeClient.FileChooserParams.parseResult(result, data)
        }
        chosen?.onReceiveValue(picked)
        chosen = null
    }

    private fun back() {
        if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
    }

    @Deprecated("For Android 12 and before")
    override fun onBackPressed() = back()

    override fun onResume() {
        super.onResume()
        inFront = true
    }

    override fun onPause() {
        inFront = false
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onDestroy() {
        MeetingService.stop(this)
        if (::web.isInitialized) {
            (web.parent as? ViewGroup)?.removeView(web)
            web.destroy()
        }
        super.onDestroy()
    }

    companion object {
        const val OPEN = "online.opensuite.app.OPEN"
        const val RESET = "online.opensuite.app.RESET"
        const val UPDATE = "online.opensuite.app.UPDATE"
        private const val CHOOSE = 1
        private const val ASK = 2

        /** The name in a Content-Disposition's filename*, which the server
         *  sends and URLUtil does not read. */
        fun fileName(disposition: String?): String? {
            val coded = Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(disposition.orEmpty())?.groupValues?.get(1) ?: return null
            return try {
                URLDecoder.decode(coded.trim().replace("+", "%2B"), "UTF-8").replace(Regex("[/\\\\\\p{Cntrl}]"), "-").trimStart('.').ifBlank { null }
            } catch (e: IllegalArgumentException) {
                null
            }
        }

        /** The app is on screen and in use. */
        @Volatile var inFront = false
    }
}
