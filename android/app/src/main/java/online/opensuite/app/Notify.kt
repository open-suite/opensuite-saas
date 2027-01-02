package online.opensuite.app

import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import org.json.JSONObject

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        Notify.channels(this)
    }
}

/** Shows what the server sends (pushMsg in server/push.go). Each message has
 *  a tag: one notification per conversation, room or call. */
object Notify {
    const val CONNECTION_ID = 1
    const val MEETING_ID = 2
    private const val MESSAGE_ID = 3
    // Apart from the ring: one that takes the place of a notification already
    // there is an update to Android, and does not light up a sleeping phone.
    private const val MISSED_ID = 50
    private const val RING_MS = 60_000L

    fun channels(ctx: Context) {
        fun channel(id: String, name: String, importance: Int, set: NotificationChannel.() -> Unit = {}) =
            NotificationChannel(id, name, importance).apply(set)
        ctx.getSystemService(NotificationManager::class.java).createNotificationChannels(listOf(
            channel("chat", "Chat", NotificationManager.IMPORTANCE_HIGH),
            channel("calls", "Calls", NotificationManager.IMPORTANCE_HIGH) {
                setSound(
                    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                    AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build(),
                )
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 800, 800)
            },
            channel("missed", "Missed calls", NotificationManager.IMPORTANCE_DEFAULT),
            channel("mail", "Mail", NotificationManager.IMPORTANCE_DEFAULT),
            channel("account", "Sign-in and updates", NotificationManager.IMPORTANCE_DEFAULT),
            channel("connection", "Connection", NotificationManager.IMPORTANCE_MIN) {
                description = "Shown while Open Suite listens for notifications. You can hide it."
                setShowBadge(false)
            },
        ))
    }

    private fun manager(ctx: Context) = ctx.getSystemService(NotificationManager::class.java)

    private fun base(ctx: Context, channel: String) = NotificationCompat.Builder(ctx, channel)
        .setSmallIcon(R.drawable.ic_notify).setColor(ctx.getColor(R.color.accent))

    /** Opens the app at a path of the web app. */
    fun open(ctx: Context, url: String): PendingIntent = PendingIntent.getActivity(
        ctx, url.hashCode(),
        Intent(ctx, MainActivity::class.java).setAction(MainActivity.OPEN).putExtra("url", url).setData(Uri.parse("opensuite:" + Uri.encode(url))),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    fun connection(ctx: Context): Notification = base(ctx, "connection")
        .setContentTitle("Listening for notifications").setOngoing(true).setShowWhen(false)
        .setContentIntent(open(ctx, "/account")).setPriority(NotificationCompat.PRIORITY_MIN).build()

    fun meeting(ctx: Context): Notification = base(ctx, "connection")
        .setContentTitle("In a meeting").setOngoing(true).setContentIntent(open(ctx, "")).build()

    fun signedOut(ctx: Context) = manager(ctx).notify("account", MESSAGE_ID, base(ctx, "account")
        .setContentTitle("Sign in to get notifications").setContentText("You were signed out of Open Suite on this phone.")
        .setContentIntent(open(ctx, "/")).setAutoCancel(true).build())

    fun update(ctx: Context, version: String) = manager(ctx).notify("update", MESSAGE_ID, base(ctx, "account")
        .setContentTitle("Open Suite $version is ready").setContentText("Tap to update the app.")
        .setContentIntent(PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java).setAction(MainActivity.UPDATE), PendingIntent.FLAG_IMMUTABLE))
        .setAutoCancel(true).build())

    fun cancel(ctx: Context, tag: String) = manager(ctx).cancel(tag, MESSAGE_ID)

    /** Takes away everything about one conversation once it is opened. */
    fun opened(ctx: Context, path: String) {
        if (path.startsWith("/chat/")) cancel(ctx, "chat:" + Uri.decode(path.removePrefix("/chat/").substringBefore('?')))
    }

    fun show(ctx: Context, m: JSONObject) {
        val kind = m.optString("kind")
        val tag = m.optString("tag")
        val title = m.optString("title")
        val body = m.optString("body")
        val url = m.optString("url", "/")
        val at = m.optLong("ts", System.currentTimeMillis())
        // Log what arrived, never what it says.
        Log.i("OpenSuitePush", "message $kind after ${System.currentTimeMillis() - at} ms")
        if (m.optBoolean("close")) {
            cancel(ctx, tag)
            CallActivity.close(tag)
            return
        }
        if (kind == "call" && m.optBoolean("ring")) return ring(ctx, tag, title, body, url)
        // The person is already looking at the app, as in web/src/sw.js.
        if (kind != "call" && MainActivity.inFront) return
        if (kind == "call") {
            cancel(ctx, tag)
            CallActivity.close(tag)
        }
        val b = base(ctx, when (kind) { "call" -> "missed"; "mail" -> "mail"; else -> "chat" })
            .setContentTitle(title).setContentText(body).setWhen(at).setShowWhen(true)
            .setAutoCancel(true).setContentIntent(open(ctx, url))
        if (kind == "chat") {
            // The conversation's messages gather in one notification.
            val style = manager(ctx).activeNotifications.firstOrNull { it.tag == tag && it.id == MESSAGE_ID }
                ?.let { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(it.notification) }
                ?: NotificationCompat.MessagingStyle(Person.Builder().setName("You").build())
            b.setStyle(style.addMessage(body, at, Person.Builder().setName(title).build()))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        } else if (kind == "mail") {
            b.setStyle(NotificationCompat.BigTextStyle().bigText(body)).setCategory(NotificationCompat.CATEGORY_EMAIL)
        }
        manager(ctx).notify(tag, if (kind == "call") MISSED_ID else MESSAGE_ID, b.build())
    }

    private fun ring(ctx: Context, tag: String, title: String, where: String, url: String) {
        val screen = PendingIntent.getActivity(
            ctx, tag.hashCode(),
            Intent(ctx, CallActivity::class.java).putExtra("tag", tag).putExtra("title", title).putExtra("where", where).putExtra("url", url),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val decline = PendingIntent.getBroadcast(
            ctx, tag.hashCode(), ActionReceiver.decline(ctx, tag, url),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val caller = Person.Builder().setName(title.removeSuffix(" is calling")).setImportant(true).build()
        val n = base(ctx, "calls")
            .setContentTitle(title).setContentText(where).setCategory(NotificationCompat.CATEGORY_CALL)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, open(ctx, url)))
            .setFullScreenIntent(screen, true).setOngoing(true).setTimeoutAfter(RING_MS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC).build()
        n.flags = n.flags or Notification.FLAG_INSISTENT // rings until acted on
        manager(ctx).notify(tag, MESSAGE_ID, n)
    }
}

/** Decline, from the notification or the call screen. */
class ActionReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        Notify.cancel(ctx, intent.getStringExtra("tag") ?: return)
        val code = intent.getStringExtra("url")?.substringAfter("/meet/", "").orEmpty()
        if (code.isEmpty()) return
        val done = goAsync()
        Thread {
            try {
                Api.post(ctx, "/api/push/calls/${Uri.encode(code)}/decline")
            } catch (e: Exception) {
                Log.i("OpenSuitePush", "decline: $e")
            } finally {
                done.finish()
            }
        }.start()
    }

    companion object {
        fun decline(ctx: Context, tag: String, url: String): Intent =
            Intent(ctx, ActionReceiver::class.java).putExtra("tag", tag).putExtra("url", url)
    }
}
