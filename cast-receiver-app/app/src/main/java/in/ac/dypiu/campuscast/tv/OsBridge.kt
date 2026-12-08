package `in`.ac.dypiu.campuscast.tv

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ResolveInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.provider.Settings
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.SecureRandom

/**
 * What the DYPIU OS screen needs from Android: the list of real apps, their icons, launching them,
 * and the app's own update + pairing settings. Exposed to the local loader page as `DypiuAndroid`.
 *
 * The WebView also hosts pages from the campus server (signage, which may embed third-party content),
 * and addJavascriptInterface is visible to every frame. So everything that changes something takes a token
 * that only the local loader page receives (it is injected into the top frame after it loads).
 */
class OsBridge(private val activity: MainActivity) {

    /** Set by the activity when the local loader page has finished loading. */
    val token: String = ByteArray(18).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }

    private val pm: PackageManager get() = activity.packageManager

    // ── Apps and icons ──
    private fun launcherIntents(): List<Intent> = listOf(
        Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LEANBACK_LAUNCHER),
        Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    )

    private fun resolveApps(): List<ResolveInfo> {
        val seen = HashSet<String>()
        val out = ArrayList<ResolveInfo>()
        for (intent in launcherIntents()) {
            for (ri in pm.queryIntentActivities(intent, 0)) {
                val pkg = ri.activityInfo?.packageName ?: continue
                if (pkg == activity.packageName) continue          // DYPIU OS itself is not an app in its own list
                if (seen.add(pkg)) out.add(ri)
            }
        }
        return out.sortedBy { it.loadLabel(pm).toString().lowercase() }
    }

    /** Package → launch intent: the TV (leanback) entry first, the phone-style entry as a fallback. */
    fun launchIntentFor(pkg: String): Intent? =
        pm.getLeanbackLaunchIntentForPackage(pkg) ?: pm.getLaunchIntentForPackage(pkg)

    /** PNG bytes of an installed app's icon, or null. Called from WebView's network thread. */
    fun iconPng(pkg: String): ByteArray? {
        if (pkg == CAST_ID) return castIconPng()
        return try {
            val d = pm.getApplicationIcon(pkg)
            val size = 256
            val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
            val c = Canvas(bmp)
            d.setBounds(0, 0, size, size)
            d.draw(c)
            val bos = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 100, bos)
            bmp.recycle()
            bos.toByteArray()
        } catch (_: Exception) {
            null
        }
    }

    // ── Screen Mirroring: Google TV has no launcher icon for it, so DYPIU OS lists a built-in entry ──
    private val CAST_ID = "dypiu.screen.mirroring"

    /** A simple "cast" icon (screen with signal arcs) drawn in code: the built-in cast feature has no launcher icon. */
    private fun castIconPng(): ByteArray {
        val size = 256
        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        val bg = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { color = 0xFF1A73E8.toInt() }
        c.drawRoundRect(android.graphics.RectF(0f, 0f, size.toFloat(), size.toFloat()), 48f, 48f, bg)
        val p = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
            color = 0xFFFFFFFF.toInt(); style = android.graphics.Paint.Style.STROKE; strokeWidth = 14f
            strokeCap = android.graphics.Paint.Cap.ROUND; strokeJoin = android.graphics.Paint.Join.ROUND
        }
        val path = android.graphics.Path().apply {      // screen outline, open at the bottom-left corner
            moveTo(60f, 80f); lineTo(196f, 80f); lineTo(196f, 176f); lineTo(130f, 176f)
        }
        c.drawPath(path, p)
        val fill = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply { color = 0xFFFFFFFF.toInt() }
        c.drawCircle(66f, 170f, 9f, fill)
        for (r in listOf(38f, 68f)) {                    // signal arcs
            c.drawArc(android.graphics.RectF(66f - r, 170f - r, 66f + r, 170f + r), 270f, 90f, false, p)
        }
        val bos = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.PNG, 100, bos)
        bmp.recycle()
        return bos.toByteArray()
    }

    /** Cast settings of the TV, only when it really has such a screen (never Wi-Fi or other unrelated settings). */
    private fun castIntent(): Intent? =
        listOf(Intent("android.settings.CAST_SETTINGS"), Intent("com.google.android.settings.CAST_SETTINGS"))
            .firstOrNull { it.resolveActivity(pm) != null }

    /** The TV's Settings app: its launcher icon can open a sub-page (e.g. Network) on some TVs, so open the main Settings. */
    private fun isSettingsApp(pkg: String): Boolean {
        if (pkg == "com.android.tv.settings" || pkg == "com.android.settings" || pkg == "com.google.android.tvsettings") return true
        return try {
            val label = pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString().trim()
            Regex("^(tv )?settings$", RegexOption.IGNORE_CASE).matches(label)
        } catch (_: Exception) { false }
    }

    private fun ok(t: String) = t == token

    // ── JavaScript interface ──
    @JavascriptInterface
    fun getInfo(): String {
        val prefs = activity.getSharedPreferences(MainActivity.PREFS_NAME, Context.MODE_PRIVATE)
        val o = JSONObject()
        o.put("server", MainActivity.apiBase(MainActivity.withScheme(prefs.getString(MainActivity.KEY_SERVER_URL, "") ?: "")) ?: "")
        o.put("screen", prefs.getString(MainActivity.KEY_SCREEN_ID, "") ?: "")
        o.put("key", prefs.getString(MainActivity.KEY_DEVICE_KEY, "") ?: "")
        o.put("versionName", activity.installedVersionName())
        o.put("updateLog", prefs.getString(MainActivity.KEY_UPDATE_LOG, "") ?: "")
        return o.toString()
    }

    @JavascriptInterface
    fun listApps(): String {
        val a = JSONArray()
        try {
            for (ri in resolveApps()) {
                a.put(JSONObject().put("id", ri.activityInfo.packageName).put("title", ri.loadLabel(pm).toString()))
            }
            a.put(JSONObject().put("id", CAST_ID).put("title", "Screen Mirroring"))
        } catch (_: Exception) {
        }
        return a.toString()
    }

    @JavascriptInterface
    fun launch(t: String, pkg: String) {
        if (!ok(t) || !Regex("^[A-Za-z0-9._]+$").matches(pkg)) return
        activity.runOnUiThread {
            if (pkg == CAST_ID && castIntent() == null) {
                // The TV's built-in cast (Chromecast built-in) is always listening and has no screen of its own,
                // so show how to cast to this TV. Never hand over to a third-party app such as FastCast.
                activity.showCastInfo()
                activity.emit(JSONObject().put("event", "launchResult").put("id", pkg).put("ok", true).put("text", ""))
                return@runOnUiThread
            }
            val intent = when {
                pkg == CAST_ID -> castIntent()
                isSettingsApp(pkg) -> Intent(Settings.ACTION_SETTINGS)
                else -> launchIntentFor(pkg)
            }
            var done = false
            if (intent != null) {
                try {
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
                    activity.startActivity(intent)
                    done = true
                } catch (_: Exception) {
                }
            }
            activity.emit(JSONObject().put("event", "launchResult").put("id", pkg).put("ok", done).put("text", if (done) "" else "not installed"))
        }
    }

    @JavascriptInterface
    fun checkUpdate(t: String) { if (ok(t)) activity.checkAppUpdate(manual = true, thenInstall = false) }

    @JavascriptInterface
    fun checkAndInstall(t: String) { if (ok(t)) activity.checkAppUpdate(manual = true, thenInstall = true) }

    @JavascriptInterface
    fun installUpdate(t: String) { if (ok(t)) activity.checkAppUpdate(manual = true, thenInstall = true) }

    @JavascriptInterface
    fun setServer(t: String, url: String) { if (ok(t)) activity.saveServerAndReload(url) }

    @JavascriptInterface
    fun clearPairing(t: String) { if (ok(t)) activity.clearPairing() }

    @JavascriptInterface
    fun reload(t: String) { if (ok(t)) activity.runOnUiThread { activity.reloadOs() } }

    @JavascriptInterface
    fun openSettings(t: String) {
        if (!ok(t)) return
        activity.runOnUiThread {
            try {
                activity.startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: Exception) {
            }
        }
    }
}
