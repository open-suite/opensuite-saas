package online.opensuite.app

import android.app.AlarmManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.ServiceCompat
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import kotlin.random.Random

/**
 * Holds one connection to the organisation's server (server/pushapp.go) and
 * shows what arrives on it. A foreground service keeps its network and its
 * process while the phone is idle; the battery exemption asked for with it
 * (MainActivity) is what Android's documentation promises for Doze.
 *
 * The server sends a line every 45 seconds. A connection that has been silent
 * for longer than SILENCE is dead (a mobile network dropped it without
 * telling) and is opened again. While the phone sleeps no timer of ours runs,
 * so an alarm that works in Doze looks every ten minutes as well.
 */
class PushService : Service() {
    private lateinit var wake: PowerManager.WakeLock
    private var worker: Thread? = null
    @Volatile private var stopped = false
    @Volatile private var connection: HttpURLConnection? = null
    @Volatile private var heard = 0L // SystemClock.elapsedRealtime of the last line
    private val pause = Object()
    private var hurry = false // guarded by pause: reconnect without waiting
    private var network: Network? = null
    @Volatile private var moved = false // onto another network, since the last connection

    private val networks = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(n: Network) {
            // Another network (Wi-Fi to mobile): the old connection is gone,
            // whether or not it says so.
            if (n != network) {
                network = n
                moved = true
                reconnect()
            }
        }

        override fun onLost(n: Network) {
            if (n == network) network = null
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        wake = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "opensuite:push").apply { setReferenceCounted(false) }
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networks)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        ServiceCompat.startForeground(this, Notify.CONNECTION_ID, Notify.connection(this), type)
        if (!Store.pushOn(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        scheduleCheck(this)
        if (worker == null) {
            worker = Thread(::run, "push").apply { start() }
        } else if (intent?.action == CHECK && SystemClock.elapsedRealtime() - heard > SILENCE) {
            reconnect()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopped = true
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks)
        reconnect()
        if (wake.isHeld) wake.release()
        super.onDestroy()
    }

    /** Drops the connection, if any, and has the worker open the next at once. */
    private fun reconnect() {
        wake.acquire(30_000)
        synchronized(pause) {
            hurry = true
            pause.notifyAll()
        }
        // Closing a socket is network work, which the main thread may not do.
        connection?.let { c -> Thread { c.disconnect() }.start() }
    }

    private fun run() {
        var wait = 1_000L
        while (!stopped) {
            if (moved) {
                // Android says a network is there just before it can look up
                // names on it, and a lookup begun too soon hangs for 10 s.
                moved = false
                Thread.sleep(SETTLE)
            }
            val began = SystemClock.elapsedRealtime()
            try {
                when (val code = listen()) {
                    200 -> {}
                    401 -> return signedOut()
                    // The server no longer knows this device: register again.
                    404 -> if (Api.register(this, Store.switches(this)) == 401) return signedOut()
                    else -> Log.w(TAG, "the server answered $code")
                }
            } catch (e: IOException) {
                Log.i(TAG, "connection: $e")
            } catch (e: RuntimeException) {
                Log.w(TAG, "connection", e)
            }
            connection = null
            if (SystemClock.elapsedRealtime() - began > 60_000) wait = 1_000L // it was up for a while
            synchronized(pause) {
                if (!hurry && !stopped) pause.wait(wait + Random.nextLong(wait / 2 + 1))
                if (hurry) wait = 1_000L else wait = minOf(wait * 2, 120_000L)
                hurry = false
            }
        }
    }

    /** One connection, from opening to its end. Returns the HTTP status. */
    private fun listen(): Int {
        val c = Api.open(this, "/api/push/stream?device=${Store.device(this)}&after=${Store.after(this)}")
        c.connectTimeout = 20_000
        c.readTimeout = SILENCE.toInt()
        c.setRequestProperty("Accept", "text/event-stream")
        connection = c
        try {
            val code = c.responseCode
            if (code != 200) return code
            Log.i(TAG, "connected")
            heard = SystemClock.elapsedRealtime()
            var seq = 0L
            c.inputStream.bufferedReader().use { lines ->
                while (!stopped) {
                    val line = lines.readLine() ?: break
                    heard = SystemClock.elapsedRealtime()
                    if (line.startsWith("id: ")) {
                        seq = line.substring(4).toLongOrNull() ?: 0
                    } else if (line.startsWith("data: ")) {
                        // The packet woke the phone; keep it up until shown.
                        wake.acquire(10_000)
                        try {
                            Notify.show(this, JSONObject(line.substring(6)))
                        } catch (e: Exception) {
                            Log.w(TAG, "a message could not be shown", e)
                        }
                        Store.setAfter(this, seq)
                    }
                }
            }
            return code
        } finally {
            c.disconnect()
        }
    }

    private fun signedOut() {
        Store.forgetPush(this)
        Notify.signedOut(this)
        stopSelf()
    }

    companion object {
        private const val TAG = "OpenSuitePush"
        private const val CHECK = "check"
        private const val SILENCE = 100_000L
        private const val SETTLE = 700L
        private const val CHECK_EVERY = 10 * 60_000L

        /** Starts or stops the service to match what the person turned on. */
        fun sync(ctx: Context) {
            val i = Intent(ctx, PushService::class.java)
            if (!Store.pushOn(ctx)) {
                ctx.getSystemService(AlarmManager::class.java).cancel(check(ctx))
                ctx.stopService(i)
                return
            }
            try {
                ctx.startForegroundService(i)
            } catch (e: IllegalStateException) {
                // Not allowed from the background without the battery
                // exemption; the next time the app is opened starts it.
                Log.w(TAG, "could not start", e)
            }
        }

        private fun check(ctx: Context) = PendingIntent.getForegroundService(
            ctx, 0, Intent(ctx, PushService::class.java).setAction(CHECK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        private fun scheduleCheck(ctx: Context) {
            ctx.getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(
                AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_EVERY, check(ctx),
            )
        }
    }
}

/** The phone started, or the app was updated: connect again. */
class StartReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) PushService.sync(ctx)
    }
}
