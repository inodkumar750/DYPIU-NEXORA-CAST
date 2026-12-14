package `in`.ac.dypiu.campuscast.tv

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

class AutoLaunchService : Service() {

    private var screenReceiver: BroadcastReceiver? = null
    private var wakePoller: ScheduledExecutorService? = null

    companion object {
        const val CHANNEL_ID = "campuscast_kiosk_channel"
        const val NOTIF_ID = 1001

        /** True when Android accepted the start. From a background broadcast (after an update) it may refuse. */
        fun start(context: Context): Boolean {
            val intent = Intent(context, AutoLaunchService::class.java)
            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
                true
            } catch (_: Exception) {
                false
            }
        }

        fun note(context: Context, s: String) {
            try {
                context.getSharedPreferences(MainActivity.PREFS_NAME, Context.MODE_PRIVATE).edit()
                    .putString(MainActivity.KEY_UPDATE_LOG, java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", java.util.Locale.US).format(java.util.Date()) + " " + s)
                    .apply()
            } catch (_: Exception) {
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, AutoLaunchService::class.java))
            } catch (_: Exception) {
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
        val notif = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIF_ID,
                notif,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            )
        } else {
            startForeground(NOTIF_ID, notif)
        }

        // Listen for TV waking up from Standby/Sleep so CampusCast comes right back to front
        screenReceiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent?) {
                val action = intent?.action ?: return
                if (action == Intent.ACTION_SCREEN_ON || action == Intent.ACTION_USER_PRESENT) {
                    val prefs = context.getSharedPreferences(MainActivity.PREFS_NAME, Context.MODE_PRIVATE)
                    val autoBoot = prefs.getBoolean(MainActivity.KEY_AUTO_BOOT, true)
                    val isConfigured = prefs.getBoolean(MainActivity.KEY_CONFIGURED, false)
                    if (autoBoot && isConfigured) {
                        launchPlayer(context)
                    }
                }
            }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        registerReceiver(screenReceiver, filter)

        // Google TV does not let an app own the HOME key. Instead, notice when a home screen comes to the front
        // (needs "usage access", granted once over adb) and bring DYPIU OS straight back.
        lastEventTs = System.currentTimeMillis()
        note(this, if (hasUsageAccess()) "home watch running" else "home watch OFF: usage access not granted (adb shell appops set $packageName GET_USAGE_STATS allow)")
        homePoller = Executors.newSingleThreadScheduledExecutor().apply {
            scheduleWithFixedDelay({ checkHomeCapture() }, 3, 1, TimeUnit.SECONDS)
        }

        // Poll server every 15s for remote Wake/Reconnect request from Dashboard Monitoring
        wakePoller = Executors.newSingleThreadScheduledExecutor().apply {
            scheduleWithFixedDelay({
                checkRemoteWakeSignal()
            }, 10, 15, TimeUnit.SECONDS)
        }
    }

    private fun hasUsageAccess(): Boolean = try {
        val ops = getSystemService(Context.APP_OPS_SERVICE) as android.app.AppOpsManager
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
            ops.unsafeCheckOpNoThrow(android.app.AppOpsManager.OPSTR_GET_USAGE_STATS, android.os.Process.myUid(), packageName)
        else
            @Suppress("DEPRECATION") ops.checkOpNoThrow(android.app.AppOpsManager.OPSTR_GET_USAGE_STATS, android.os.Process.myUid(), packageName)
        mode == android.app.AppOpsManager.MODE_ALLOWED
    } catch (_: Exception) { true }

    private var homePoller: ScheduledExecutorService? = null
    private var lastEventTs = 0L
    private var lastForeground = ""

    @Suppress("DEPRECATION")
    private fun checkHomeCapture() {
        try {
            val prefs = getSharedPreferences(MainActivity.PREFS_NAME, Context.MODE_PRIVATE)
            if (!prefs.getBoolean(MainActivity.KEY_CONFIGURED, false)) return
            if (!prefs.getBoolean(MainActivity.KEY_OS_MODE, true)) return
            if (!prefs.getBoolean(MainActivity.KEY_HOME_CAPTURE, true)) return
            val usm = getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager ?: return
            val events = usm.queryEvents(lastEventTs + 1, System.currentTimeMillis())
            val e = UsageEvents.Event()
            var fg: String? = null
            var fgClass: String? = null
            while (events.hasNextEvent()) {
                events.getNextEvent(e)
                if (e.eventType == UsageEvents.Event.MOVE_TO_FOREGROUND) { fg = e.packageName; fgClass = e.className; lastEventTs = e.timeStamp }
            }
            if (fg == null) return
            val key = fg + "/" + (fgClass ?: "")
            if (key == lastForeground) return
            lastForeground = key
            if (fg != packageName && isHomePackage(fg)) {
                // Google TV opens its own quick-settings panel (long-press Home) from the same launcher package:
                // only the real home screen is taken over, never those panels.
                if (isHomeScreen(fg, fgClass)) {
                    launchPlayer(this)
                } else {
                    note(this, "Google panel left open: " + key)
                }
            }
        } catch (_: Exception) {
        }
    }

    /** True when [cls] of the launcher [pkg] is its home screen (not a settings / quick-panel / profile screen of the same app). */
    private fun isHomeScreen(pkg: String, cls: String?): Boolean {
        if (cls.isNullOrEmpty()) return true
        val homes = packageManager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME), 0)
        if (homes.any { it.activityInfo?.packageName == pkg && it.activityInfo?.name == cls }) return true
        if (Regex("setting|panel|quick|profile|overlay|dialog|account|search|notification", RegexOption.IGNORE_CASE).containsMatchIn(cls)) return false
        return Regex("home|launcher", RegexOption.IGNORE_CASE).containsMatchIn(cls)
    }

    /** True when [pkg] offers a HOME screen (Google TV's launcher, the stock launcher...), other than this app. */
    private fun isHomePackage(pkg: String): Boolean {
        val homes = packageManager.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME), 0)
        return homes.any { it.activityInfo?.packageName == pkg }
    }

    private fun checkRemoteWakeSignal() {
        try {
            val prefs = getSharedPreferences(MainActivity.PREFS_NAME, Context.MODE_PRIVATE)
            val autoBoot = prefs.getBoolean(MainActivity.KEY_AUTO_BOOT, true)
            val isConfigured = prefs.getBoolean(MainActivity.KEY_CONFIGURED, false)
            if (!autoBoot || !isConfigured) return

            val serverUrl = MainActivity.normalizeServerUrl(
                prefs.getString(MainActivity.KEY_SERVER_URL, MainActivity.DEFAULT_SERVER_URL) ?: return
            )
            val screenId = prefs.getString(MainActivity.KEY_SCREEN_ID, MainActivity.DEFAULT_SCREEN_ID) ?: return

            if (serverUrl.isEmpty() || screenId.isEmpty()) return
            val base = MainActivity.apiBase(serverUrl) ?: return
            val deviceKey = prefs.getString(MainActivity.KEY_DEVICE_KEY, "") ?: ""
            val url = URL("$base/api/v1/device/${Uri.encode(screenId)}/wake-status")
            val conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = 3000
                readTimeout = 3000
                if (deviceKey.isNotEmpty()) setRequestProperty("X-Device-Key", deviceKey)
            }
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            conn.disconnect()

            val json = JSONObject(body)
            if (json.optBoolean("success", false) && json.optBoolean("wakeRequested", false)) {
                launchPlayer(this)
            }
        } catch (_: Exception) {
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    private fun launchPlayer(context: Context) {
        try {
            val launchIntent = Intent(context, MainActivity::class.java).apply {
                addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP or
                        Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                )
            }
            context.startActivity(launchIntent)
        } catch (_: Exception) {
        }
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)
            val channel = NotificationChannel(
                CHANNEL_ID,
                "CampusCast TV Kiosk",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps CampusCast Digital Signage active after TV boot & wake"
            }
            manager?.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("CampusCast TV Signage Active")
            .setContentText("Auto-launch & remote wake enabled")
            // The corner of a notification is drawn by the system from this picture's alpha channel
            // alone, in flat white: the launcher icon used to be pointed at here and arrived as a
            // solid white square. ic_stat_nexora is the same mark cut as a shape, drawn by
            // desktop/win/make-icon.ps1 -Android alongside the launcher tiles.
            .setSmallIcon(R.drawable.ic_stat_nexora)
            .setContentIntent(openIntent)
            .setOngoing(true)
            .build()
    }

    override fun onDestroy() {
        wakePoller?.shutdownNow()
        wakePoller = null
        homePoller?.shutdownNow()
        homePoller = null
        screenReceiver?.let {
            try {
                unregisterReceiver(it)
            } catch (_: Exception) {
            }
        }
        screenReceiver = null
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
