package online.opensuite.app

import android.app.Activity
import android.app.AlertDialog
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.widget.Toast
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * Updates from GitHub Releases. At most once a day, when the app is opened,
 * it asks GitHub for the newest release, sending nothing about the person or
 * their organisation. Nothing is downloaded until they say so, and Android
 * asks once more; it only accepts an APK signed with the same key.
 *
 * The newest release is read from the redirect of releases/latest, which has
 * no rate limit worth mentioning, unlike GitHub's API. Releases are tagged
 * android-vX.Y with the APK attached as opensuite-X.Y.apk.
 */
object Updater {
    private const val RELEASES = "https://github.com/open-suite/opensuite-saas/releases"
    private const val TAG = "android-v"
    private const val DAY = 24 * 3600_000L

    private fun get(url: String) = (URL(url).openConnection() as HttpURLConnection).apply {
        connectTimeout = 15_000
        readTimeout = 30_000
    }

    /** The newest version released, or null when there is none for Android. */
    private fun latest(): String? {
        val c = get("$RELEASES/latest").apply { instanceFollowRedirects = false }
        try {
            return c.getHeaderField("Location")?.substringAfter("/releases/tag/$TAG", "")?.ifEmpty { null }
        } finally {
            c.disconnect()
        }
    }

    /** Compares dotted versions number by number: 1.10 is newer than 1.9. */
    fun isNewer(candidate: String, current: String): Boolean {
        val a = candidate.split('.').map { it.toIntOrNull() ?: 0 }
        val b = current.split('.').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(a.size, b.size)) {
            val x = a.getOrElse(i) { 0 }
            val y = b.getOrElse(i) { 0 }
            if (x != y) return x > y
        }
        return false
    }

    fun checkDaily(ctx: Context) {
        val app = ctx.applicationContext
        if (System.currentTimeMillis() - Store.lastUpdateCheck(app) < DAY) return
        Store.setLastUpdateCheck(app, System.currentTimeMillis())
        Thread {
            try {
                latest()?.takeIf { isNewer(it, BuildConfig.VERSION_NAME) }?.let { Notify.update(app, it) }
            } catch (_: IOException) {
                // Offline: asked again tomorrow.
            }
        }.start()
    }

    /** From the notification: says what is new, then installs it. */
    fun offer(a: Activity) {
        Thread {
            val v = try { latest() } catch (e: IOException) { null }
            a.runOnUiThread {
                if (v == null || !isNewer(v, BuildConfig.VERSION_NAME)) {
                    Toast.makeText(a, "Open Suite is up to date.", Toast.LENGTH_LONG).show()
                } else {
                    AlertDialog.Builder(a).setTitle("Update to Open Suite $v?")
                        .setMessage("It is downloaded from GitHub and keeps your sign-in and settings.")
                        .setPositiveButton("Update") { _, _ -> install(a.applicationContext, v) }
                        .setNegativeButton("Not now", null).show()
                }
            }
        }.start()
    }

    private fun install(ctx: Context, version: String) {
        Toast.makeText(ctx, "Downloading the update…", Toast.LENGTH_LONG).show()
        Thread {
            val installer = ctx.packageManager.packageInstaller
            val id = installer.createSession(
                PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply { setAppPackageName(ctx.packageName) },
            )
            try {
                installer.openSession(id).use { session ->
                    val c = get("$RELEASES/download/$TAG$version/opensuite-$version.apk")
                    try {
                        if (c.responseCode != 200) throw IOException("the download answered ${c.responseCode}")
                        session.openWrite("opensuite.apk", 0, c.contentLengthLong).use { out ->
                            c.inputStream.use { it.copyTo(out) }
                            session.fsync(out)
                        }
                    } finally {
                        c.disconnect()
                    }
                    session.commit(status(ctx, id).intentSender)
                }
            } catch (e: Exception) {
                installer.abandonSession(id)
                ContextCompat.getMainExecutor(ctx).execute { Toast.makeText(ctx, "The update failed: ${e.message}", Toast.LENGTH_LONG).show() }
            }
        }.start()
    }

    /** Where Android reports the installation: its own question to the person
     *  first, then how it went. */
    private fun status(ctx: Context, id: Int): PendingIntent {
        val action = "${ctx.packageName}.INSTALLED"
        ContextCompat.registerReceiver(ctx, object : BroadcastReceiver() {
            override fun onReceive(c: Context, i: Intent) {
                when (i.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
                    PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                        IntentCompat.getParcelableExtra(i, Intent.EXTRA_INTENT, Intent::class.java)
                            ?.let { c.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                        return
                    }
                    PackageInstaller.STATUS_SUCCESS, PackageInstaller.STATUS_FAILURE_ABORTED -> {}
                    else -> Toast.makeText(c, "The update failed: ${i.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)}", Toast.LENGTH_LONG).show()
                }
                ctx.unregisterReceiver(this)
            }
        }, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
        return PendingIntent.getBroadcast(ctx, id, Intent(action).setPackage(ctx.packageName), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
    }
}
