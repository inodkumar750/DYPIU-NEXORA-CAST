package `in`.ac.dypiu.campuscast.tv

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.InputMethodManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var setupOverlay: ScrollView
    private lateinit var errorOverlay: LinearLayout
    private lateinit var errorText: TextView
    private lateinit var etServerUrl: EditText
    private lateinit var etScreenId: EditText
    private lateinit var cbAutoBoot: CheckBox
    private lateinit var tvAutoBootStatus: TextView

    private val handler = Handler(Looper.getMainLooper())
    private val otaExecutor = Executors.newSingleThreadExecutor()
    private var backPressCount = 0
    private var lastBackPressTime = 0L
    private var currentLoadedUrl: String = ""
    private var lastBaseServerUrl: String = ""
    private var hasLoadError = false
    private var otaInProgress = false
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private val bridge = OsBridge(this)
    private var osMode = true
    private lateinit var cbOsMode: CheckBox
    private var pendingApk: File? = null

    private val otaPeriodicRunnable = object : Runnable {
        override fun run() {
            if (lastBaseServerUrl.isNotEmpty()) {
                checkAppUpdate(manual = false, thenInstall = true)
            }
            handler.postDelayed(this, 30 * 60 * 1000L)
        }
    }

    private val retryRunnable = Runnable {
        if (currentLoadedUrl.isNotEmpty() && setupOverlay.visibility != View.VISIBLE) {
            hasLoadError = false
            webView.loadUrl(currentLoadedUrl)
        }
    }

    companion object {
        const val PREFS_NAME = "campuscast_tv_prefs"
        const val KEY_SERVER_URL = "server_url"
        const val KEY_SCREEN_ID = "screen_id"
        const val KEY_AUTO_BOOT = "auto_boot"
        const val KEY_CONFIGURED = "is_configured"
        const val KEY_DEVICE_KEY = "device_key"
        const val KEY_OS_MODE = "os_mode"
        const val KEY_HOME_CAPTURE = "home_capture"
        const val KEY_UPDATE_LOG = "update_log"
        /* This build is the local Smart Cast receiver: it starts already aimed at one server and one Screen ID
           (set in app/build.gradle.kts), so nobody has to type an IP address with a TV remote. The setup screen
           (MENU, or BACK three times) still overrides both, and the campus build keeps its "nothing hard-coded" rule. */
        const val DEFAULT_SERVER_URL = BuildConfig.DEFAULT_SERVER_URL
        const val DEFAULT_SCREEN_ID = BuildConfig.DEFAULT_SCREEN_ID
        const val LOADER_URL = "file:///android_asset/loader.html"
        private val ICON_PATH = Regex("^/os/icons/([A-Za-z0-9._]+)\\.png$")

        fun withScheme(url: String): String =
            if (url.isEmpty() || url.startsWith("http://") || url.startsWith("https://")) url else "http://$url"

        /**
         * API origin for a configured server URL. The CMS dev server (port 3000) maps to the API on port 5000;
         * any other port (production build served by the API itself) is used as-is.
         */
        fun apiBase(serverUrl: String): String? {
            val parsed = Uri.parse(serverUrl)
            val host = parsed.host ?: return null
            val scheme = parsed.scheme ?: "http"
            val port = if (parsed.port == -1 || parsed.port == 3000) 5000 else parsed.port
            return "$scheme://$host:$port"
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setContentView(R.layout.activity_main)
        enableFullscreen()

        webView = findViewById(R.id.webView)
        setupOverlay = findViewById(R.id.setupOverlay)
        errorOverlay = findViewById(R.id.errorOverlay)
        errorText = findViewById(R.id.errorText)
        etServerUrl = findViewById(R.id.etServerUrl)
        etScreenId = findViewById(R.id.etScreenId)
        cbAutoBoot = findViewById(R.id.cbAutoBoot)
        cbOsMode = findViewById(R.id.cbOsMode)
        tvAutoBootStatus = findViewById(R.id.tvAutoBootStatus)

        val etDeviceKey: EditText = findViewById(R.id.etDeviceKey)
        // Debug presets were removed: they pointed production TVs at fixed screen ids.
        listOf(R.id.btnPresetSansui, R.id.btnPresetLobby, R.id.btnPresetStendy).forEach {
            findViewById<Button>(it).visibility = View.GONE
        }
        val btnOverlayPermission: Button = findViewById(R.id.btnOverlayPermission)
        val btnTvHomeLauncher: Button = findViewById(R.id.btnTvHomeLauncher)
        val btnLaunch: Button = findViewById(R.id.btnLaunch)
        val btnRetry: Button = findViewById(R.id.btnRetry)
        val btnOpenSetupFromError: Button = findViewById(R.id.btnOpenSetupFromError)

        configureWebView()
        registerNetworkReconnect()

        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val savedServer = prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL) ?: DEFAULT_SERVER_URL
        val savedScreen = prefs.getString(KEY_SCREEN_ID, DEFAULT_SCREEN_ID) ?: DEFAULT_SCREEN_ID
        val autoBoot = prefs.getBoolean(KEY_AUTO_BOOT, true)
        val isConfigured = prefs.getBoolean(KEY_CONFIGURED, false)

        etServerUrl.setText(savedServer)
        etScreenId.setText(savedScreen)
        etDeviceKey.setText(prefs.getString(KEY_DEVICE_KEY, "") ?: "")
        cbAutoBoot.isChecked = autoBoot
        // A cast receiver goes straight to the signage/cast page; the DYPIU OS home screen is the campus TVs' job.
        osMode = prefs.getBoolean(KEY_OS_MODE, BuildConfig.DEFAULT_OS_MODE)
        cbOsMode.isChecked = osMode
        updateAutoBootStatusLabel()

        btnOverlayPermission.setOnClickListener {
            openOverlayPermissionSettings()
        }

        btnTvHomeLauncher.setOnClickListener {
            openTvHomeSettings()
        }

        btnLaunch.setOnClickListener {
            val server = etServerUrl.text.toString().trim().trimEnd('/')
            val screenId = etScreenId.text.toString().trim()
            val deviceKey = etDeviceKey.text.toString().trim()
            // With the DYPIU OS home screen the Screen ID is optional: an unpaired TV shows a pairing code to pair in the CMS
            if (server.isEmpty() || (screenId.isEmpty() && !cbOsMode.isChecked)) {
                android.widget.Toast.makeText(
                    this,
                    "Enter the server address (e.g. http://192.168.1.10:5000) and the Screen ID.",
                    android.widget.Toast.LENGTH_LONG
                ).show()
                return@setOnClickListener
            }

            prefs.edit()
                .putString(KEY_SERVER_URL, server)
                .putString(KEY_SCREEN_ID, screenId)
                .putString(KEY_DEVICE_KEY, deviceKey)
                .putBoolean(KEY_AUTO_BOOT, cbAutoBoot.isChecked)
                .putBoolean(KEY_OS_MODE, cbOsMode.isChecked)
                .putBoolean(KEY_CONFIGURED, true)
                .apply()
            osMode = cbOsMode.isChecked

            if (cbAutoBoot.isChecked) {
                AutoLaunchService.start(this)
            } else {
                AutoLaunchService.stop(this)
            }

            try {
                val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                imm?.hideSoftInputFromWindow(etScreenId.windowToken, 0)
            } catch (_: Exception) {
            }

            setupOverlay.visibility = View.GONE
            loadKioskPlayer(server, screenId)
        }

        btnRetry.setOnClickListener {
            handler.removeCallbacks(retryRunnable)
            errorOverlay.visibility = View.GONE
            if (currentLoadedUrl.isNotEmpty()) {
                hasLoadError = false
                webView.loadUrl(currentLoadedUrl)
            }
        }

        btnOpenSetupFromError.setOnClickListener {
            handler.removeCallbacks(retryRunnable)
            errorOverlay.visibility = View.GONE
            openSetupOverlay()
        }

        if (isConfigured) {
            if (autoBoot) {
                AutoLaunchService.start(this)
            }
            loadKioskPlayer(savedServer, savedScreen)
        } else {
            openSetupOverlay()
        }
    }

    override fun onResume() {
        super.onResume()
        updateAutoBootStatusLabel()
        // The Home-key watcher is a foreground service; it dies when the app is updated or killed. Whenever DYPIU OS is on
        // screen (a normal foreground start) make sure it is running again.
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (prefs.getBoolean(KEY_CONFIGURED, false) && prefs.getBoolean(KEY_AUTO_BOOT, true)) AutoLaunchService.start(this)
    }

    /** Shown by the Screen Mirroring entry: the TV's built-in cast has no screen, it is always ready to be cast to. */
    fun showCastInfo() {
        val name = try {
            Settings.Global.getString(contentResolver, "device_name")
        } catch (_: Exception) {
            null
        }?.takeIf { it.isNotBlank() } ?: Build.MODEL
        android.app.AlertDialog.Builder(this)
            .setTitle("Screen Mirroring")
            .setMessage(
                "This TV is ready to receive your screen (built-in Chromecast).\n\n" +
                    "1. Connect your phone or laptop to the same Wi-Fi as this TV.\n" +
                    "2. Tap Cast in Chrome, YouTube, Google Home or your phone's quick settings.\n" +
                    "3. Choose \"$name\".\n\n" +
                    "Press OK or Back to close."
            )
            .setPositiveButton("OK", null)
            .show()
    }

    private fun updateAutoBootStatusLabel() {
        val overlayGranted = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(this)
        tvAutoBootStatus.text = if (overlayGranted) {
            "Auto-Start Overlay Permission: GRANTED (TV will auto-open after power ON)"
        } else {
            "Auto-Start Permission: Tap 'Allow Boot Auto-Open' OR 'Set Default TV Home' for zero-touch boot"
        }
    }

    private fun openOverlayPermissionSettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                startActivity(
                    Intent(
                        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        Uri.parse("package:$packageName")
                    )
                )
                return
            } catch (_: Exception) {
            }
        }
        try {
            startActivity(
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName")
                )
            )
        } catch (_: Exception) {
            try {
                startActivity(Intent(Settings.ACTION_SETTINGS))
            } catch (_: Exception) {
            }
        }
    }

    private fun openTvHomeSettings() {
        val candidates = listOf(
            Intent(Settings.ACTION_HOME_SETTINGS),
            Intent(Settings.ACTION_SETTINGS)
        )
        for (intent in candidates) {
            try {
                startActivity(intent)
                return
            } catch (_: Exception) {
            }
        }
    }

    private fun registerNetworkReconnect() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
                val cb = object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) {
                        handler.post {
                            if (hasLoadError && currentLoadedUrl.isNotEmpty() && setupOverlay.visibility != View.VISIBLE) {
                                hasLoadError = false
                                errorOverlay.visibility = View.GONE
                                webView.loadUrl(currentLoadedUrl)
                            }
                        }
                    }
                }
                cm.registerDefaultNetworkCallback(cb)
                networkCallback = cb
            } catch (_: Exception) {
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null)
        webView.setInitialScale(0)
        webView.clearCache(true)

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.useWideViewPort = false
        settings.loadWithOverviewMode = false
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.textZoom = 100
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        webView.addJavascriptInterface(bridge, "DypiuAndroid")

        webView.webChromeClient = object : WebChromeClient() {
            override fun getDefaultVideoPoster(): Bitmap {
                return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
            }
        }
        webView.webViewClient = object : WebViewClient() {
            // The OS screen asks for icons/<package>.png: answer with the app's real icon from this device.
            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                val path = request?.url?.path ?: return null
                val m = ICON_PATH.matchEntire(path) ?: return null
                val png = bridge.iconPng(m.groupValues[1]) ?: return null
                return WebResourceResponse("image/png", null, 200, "OK", mapOf("Cache-Control" to "no-cache"), ByteArrayInputStream(png))
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (url == LOADER_URL) {            // only the local loader page (top frame) gets the bridge token
                    view?.evaluateJavascript("window.DypiuNative&&DypiuNative.setToken('${bridge.token}')", null)
                }
                if (!hasLoadError) {
                    errorOverlay.visibility = View.GONE
                    handler.removeCallbacks(retryRunnable)
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    hasLoadError = true
                    showConnectionError("Cannot reach $currentLoadedUrl — retrying in 5s...")
                }
            }
        }
    }

    private fun loadKioskPlayer(serverBaseUrl: String, screenId: String) {
        val normalized = if (serverBaseUrl.startsWith("http://") || serverBaseUrl.startsWith("https://")) {
            serverBaseUrl
        } else {
            "http://$serverBaseUrl"
        }
        lastBaseServerUrl = normalized
        val deviceKey = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_DEVICE_KEY, "") ?: ""
        // OS mode honours the loader's viewport (1920 px wide); the signage-only player keeps its old layout
        webView.settings.useWideViewPort = osMode
        webView.settings.loadWithOverviewMode = osMode
        if (osMode) {
            // DYPIU OS: the local loader hosts the server's OS screen and the signage player (see assets/loader.html)
            currentLoadedUrl = LOADER_URL
        } else {
            val uri = Uri.parse(normalized).buildUpon()
                .appendQueryParameter("tv", screenId)
                .appendQueryParameter("kiosk", "1")
                .apply { if (deviceKey.isNotEmpty()) appendQueryParameter("key", deviceKey) }
                .build()
            currentLoadedUrl = uri.toString()
        }
        hasLoadError = false
        errorOverlay.visibility = View.GONE
        webView.loadUrl(currentLoadedUrl)

        handler.removeCallbacks(otaPeriodicRunnable)
        handler.postDelayed(otaPeriodicRunnable, 5000L)
    }

    private fun getInstalledVersionCode(): Long {
        return try {
            val pInfo = packageManager.getPackageInfo(packageName, 0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                pInfo.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                pInfo.versionCode.toLong()
            }
        } catch (_: Exception) {
            1L
        }
    }

    fun installedVersionName(): String {
        return try {
            packageManager.getPackageInfo(packageName, 0).versionName ?: "1.0"
        } catch (_: Exception) {
            "1.0"
        }
    }

    /** Sends an event to the local loader page (and on to the DYPIU OS screen). */
    fun emit(o: JSONObject) {
        val js = "window.DypiuNative&&DypiuNative.emit(" + o.toString().replace(" ", "").replace(" ", "") + ")"
        runOnUiThread { try { webView.evaluateJavascript(js, null) } catch (_: Exception) {} }
    }

    private fun emitUpdate(state: String, version: String? = null, text: String? = null) {
        val o = JSONObject().put("event", "update").put("state", state)
            .put("current", installedVersionName() + ".0")
            .put("log", getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_UPDATE_LOG, "") ?: "")
        if (version != null) o.put("version", version)
        if (text != null) o.put("text", text)
        emit(o)
    }

    private fun logUpdate(s: String) {
        getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putString(KEY_UPDATE_LOG, java.text.SimpleDateFormat("yyyy-MM-dd HH:mm", java.util.Locale.US).format(java.util.Date()) + " " + s)
            .apply()
    }

    /**
     * Update check against the campus server. `manual` = asked from the OS Settings tab: reports progress there and
     * installs only when `thenInstall`; otherwise it is the silent periodic auto-update (download, verify, install prompt).
     */
    fun checkAppUpdate(manual: Boolean, thenInstall: Boolean) {
        if (otaInProgress) {
            if (manual) emitUpdate("installing", pendingApk?.name)
            return
        }
        val serverBaseUrl = lastBaseServerUrl
        if (serverBaseUrl.isEmpty()) { if (manual) emitUpdate("error", text = "No server address set"); return }
        otaInProgress = true
        if (manual) emitUpdate("checking")
        otaExecutor.execute {
            var handedOver = false
            try {
                val base = apiBase(serverBaseUrl)
                if (base == null) { if (manual) emitUpdate("error", text = "Bad server address"); return@execute }
                val serverHost = Uri.parse(base).host
                val conn = (URL("$base/api/v1/device/app-version?t=${System.currentTimeMillis()}").openConnection() as HttpURLConnection).apply {
                    connectTimeout = 5000
                    readTimeout = 5000
                }
                val body = try { conn.inputStream.bufferedReader().use { it.readText() } } finally { conn.disconnect() }

                val json = JSONObject(body)
                if (!json.optBoolean("success", false)) { if (manual) emitUpdate("error", text = "The server has no app update information"); return@execute }
                val remoteCode = json.optLong("versionCode", 0L)
                val remoteName = json.optString("versionName", remoteCode.toString())
                val apkUrlStr = json.optString("apkUrl", "")
                val expectedSha = json.optString("sha256", "").lowercase()
                if (remoteCode <= getInstalledVersionCode() || apkUrlStr.isEmpty()) {
                    if (manual) emitUpdate("uptodate", version = remoteName)
                    return@execute
                }
                // Safety: only install an APK served by the configured server AND matching the advertised SHA-256.
                if (expectedSha.length != 64 || URL(apkUrlStr).host != serverHost) {
                    if (manual) emitUpdate("error", text = "The update is not from the campus server")
                    return@execute
                }
                if (manual && !thenInstall) { emitUpdate("available", version = remoteName); return@execute }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
                    // Android asks the user once: "Install unknown apps" for this app
                    if (manual) emitUpdate("error", text = "Allow Install unknown apps for DYPIU OS, then try again")
                    handler.post {
                        try {
                            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        } catch (_: Exception) {
                        }
                    }
                    return@execute
                }

                if (manual) emitUpdate("installing", version = remoteName)
                logUpdate("downloading $remoteName")
                val apkFile = File(cacheDir, "NEXORA-TV-update.apk")
                val digest = java.security.MessageDigest.getInstance("SHA-256")
                val dlConn = (URL(apkUrlStr).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 10000
                    readTimeout = 30000
                }
                try {
                    dlConn.inputStream.use { input ->
                        FileOutputStream(apkFile).use { output ->
                            val buf = ByteArray(64 * 1024)
                            while (true) {
                                val n = input.read(buf)
                                if (n < 0) break
                                digest.update(buf, 0, n)
                                output.write(buf, 0, n)
                            }
                        }
                    }
                } finally {
                    dlConn.disconnect()
                }
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (actualSha != expectedSha) {
                    apkFile.delete()
                    logUpdate("rejected $remoteName (hash mismatch)")
                    if (manual) emitUpdate("error", text = "The downloaded update did not match its checksum")
                    return@execute
                }

                pendingApk = apkFile
                handedOver = true
                handler.post {
                    try {
                        val contentUri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apkFile)
                        val installIntent = Intent(Intent.ACTION_VIEW).apply {
                            setDataAndType(contentUri, "application/vnd.android.package-archive")
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        logUpdate("install prompt for $remoteName")
                        startActivity(installIntent)
                    } catch (e: Exception) {
                        if (manual) emitUpdate("error", text = "Could not start the installer")
                    } finally {
                        otaInProgress = false
                    }
                }
            } catch (e: Exception) {
                logUpdate("update check failed: ${e.javaClass.simpleName}")
                if (manual) emitUpdate("error", text = "Server not reachable")
            } finally {
                if (!handedOver) otaInProgress = false
            }
        }
    }

    // ── Calls from the OS screen (through OsBridge) ──
    fun saveServerAndReload(url: String) {
        getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().putString(KEY_SERVER_URL, url.trim().trimEnd('/')).apply()
        runOnUiThread { reloadOs() }
    }

    fun clearPairing() {
        getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().remove(KEY_SCREEN_ID).remove(KEY_DEVICE_KEY).apply()
        runOnUiThread { try { etScreenId.setText(""); findViewById<EditText>(R.id.etDeviceKey).setText("") } catch (_: Exception) {} }
    }

    fun reloadOs() {
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        loadKioskPlayer(prefs.getString(KEY_SERVER_URL, "") ?: "", prefs.getString(KEY_SCREEN_ID, "") ?: "")
    }

    private fun showConnectionError(message: String) {
        if (setupOverlay.visibility == View.VISIBLE) return
        errorText.text = message
        errorOverlay.visibility = View.VISIBLE
        handler.removeCallbacks(retryRunnable)
        handler.postDelayed(retryRunnable, 5000)
    }

    private fun openSetupOverlay() {
        handler.removeCallbacks(retryRunnable)
        setupOverlay.visibility = View.VISIBLE
        findViewById<Button>(R.id.btnLaunch).requestFocus()
    }

    private fun enableFullscreen() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.hide(WindowInsetsCompat.Type.systemBars())
        controller.systemBarsBehavior =
            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            enableFullscreen()
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_MENU || keyCode == KeyEvent.KEYCODE_INFO) {
            if (setupOverlay.visibility == View.VISIBLE) {
                setupOverlay.visibility = View.GONE
            } else {
                openSetupOverlay()
            }
            return true
        }

        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (setupOverlay.visibility == View.VISIBLE) {
                setupOverlay.visibility = View.GONE
                return true
            }
            val now = System.currentTimeMillis()
            if (now - lastBackPressTime < 1500) {
                backPressCount += 1
            } else {
                backPressCount = 1
            }
            lastBackPressTime = now
            if (backPressCount >= 3) {
                backPressCount = 0
                openSetupOverlay()
            } else if (osMode) {
                emit(JSONObject().put("event", "key").put("code", 461))   // BACK: closes a menu, or leaves signage for the home screen
            }
            return true
        }

        // Yellow remote key (or a keyboard Y on a Raspberry-Pi-style box) opens the staff PIN, as on the LG TVs
        if (osMode && (keyCode == KeyEvent.KEYCODE_PROG_YELLOW || keyCode == KeyEvent.KEYCODE_Y)) {
            emit(JSONObject().put("event", "key").put("code", 405))
            return true
        }

        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        handler.removeCallbacks(retryRunnable)
        handler.removeCallbacks(otaPeriodicRunnable)
        otaExecutor.shutdownNow()
        networkCallback?.let {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                try {
                    val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                    cm?.unregisterNetworkCallback(it)
                } catch (_: Exception) {
                }
            }
        }
        webView.destroy()
        super.onDestroy()
    }
}
