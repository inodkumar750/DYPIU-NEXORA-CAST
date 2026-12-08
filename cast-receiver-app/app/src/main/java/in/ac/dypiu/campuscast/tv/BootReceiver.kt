package `in`.ac.dypiu.campuscast.tv

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED ||
            action == Intent.ACTION_LOCKED_BOOT_COMPLETED ||
            action == "android.intent.action.QUICKBOOT_POWERON" ||
            action == "com.htc.intent.action.QUICKBOOT_POWERON" ||
            action == Intent.ACTION_MY_PACKAGE_REPLACED
        ) {
            val prefs = context.getSharedPreferences(MainActivity.PREFS_NAME, Context.MODE_PRIVATE)
            val autoBoot = prefs.getBoolean(MainActivity.KEY_AUTO_BOOT, true)
            val isConfigured = prefs.getBoolean(MainActivity.KEY_CONFIGURED, false)

            if (autoBoot && isConfigured) {
                val started = AutoLaunchService.start(context)
                if (!started) AutoLaunchService.note(context, "home watch not restarted after $action (Android blocked it); open DYPIU OS or restart the TV")
                try {
                    val launchIntent = Intent(context, MainActivity::class.java).apply {
                        addFlags(
                            Intent.FLAG_ACTIVITY_NEW_TASK or
                                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                                Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                        )
                    }
                    context.startActivity(launchIntent)
                } catch (_: Exception) {
                }
            }
        }
    }
}
