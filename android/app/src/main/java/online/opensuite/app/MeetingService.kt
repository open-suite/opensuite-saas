package online.opensuite.app

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat

/** Runs while a meeting uses the microphone, so others still hear the person
 *  when they look at another app or the screen goes off. */
class MeetingService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ServiceCompat.startForeground(this, Notify.MEETING_ID, Notify.meeting(this),
            if (Build.VERSION.SDK_INT >= 30) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        return START_NOT_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) = stopSelf()

    companion object {
        fun start(ctx: Context) { ctx.startForegroundService(Intent(ctx, MeetingService::class.java)) }
        fun stop(ctx: Context) { ctx.stopService(Intent(ctx, MeetingService::class.java)) }
    }
}
