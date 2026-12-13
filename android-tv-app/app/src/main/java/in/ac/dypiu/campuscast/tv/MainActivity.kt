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
import java.net.InetAddress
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
    // The host a DNS self-check is already running for, so a page that fails every 5 s does not queue a
    // new lookup each time. Cleared when the check decides the address was fine after all.
    private var healCheckFor = ""
    private var otaInProgress = false
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private val bridge = OsBridge(this)
    private var osMode = DEFAULT_OS_MODE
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
        // The campus address the APK starts with, stamped in at build time by app/build.gradle.kts
        // (-PnexoraServerUrl=... to change it). A fresh TV therefore only has to be adopted in Screen
        // Management, nothing is typed on the remote. Someone can still overrule it on the setup screen
        // (it is a default, not a lock), and a TV configured by hand keeps its own stored value.
        // Not a `const`: BuildConfig is generated, so the compiler cannot fold it.
        val DEFAULT_SERVER_URL = BuildConfig.DEFAULT_SERVER_URL
        const val DEFAULT_SCREEN_ID = ""
        // Whether the DYPIU OS home screen is wanted by default. The web bundle has to be installed on
        // the server for it to answer, so a build for a server without it ships with this off; either
        // way loadKioskPlayer() checks once and falls back to the plain signage page.
        val DEFAULT_OS_MODE = BuildConfig.DEFAULT_OS_MODE
        const val LOADER_URL = "file:///android_asset/loader.html"
        private val ICON_PATH = Regex("^/os/icons/([A-Za-z0-9._]+)\\.png$")

        fun withScheme(url: String): String =
            if (url.isEmpty() || url.startsWith("http://") || url.startsWith("https://")) url else "http://$url"

        /**
         * Makes a server address usable as it was meant to be read, repairing the damage a remote-made
         * typo leaves behind.
         *
         * A host typed in on a TV remote is one keystroke away from being wrong, and a wrong host is not
         * a visible mistake on a television: the box just sits there saying "Cannot reach …" forever, and
         * nobody can fix it without a keyboard. This build already knows the right address, so it is used
         * to repair the two shapes the damage has taken here:
         *
         *  - a dot typed in the middle of the domain. The public host is `…hostingersite.com`; a stray
         *    period turned it into `…hostinger.site.com`, which is not a domain anybody owns. One typo,
         *    and the TV looked like it had lost the network.
         *  - an address pasted with the API path still on the end (`https://host/api/v1`), which the
         *    player then prefixes again.
         *
         * Only the host part is touched, and only for the host this build was stamped with, so a campus
         * that runs its own machine keeps exactly what it was given.
         */
        fun normalizeServerUrl(raw: String): String {
            var url = raw.trim().trimEnd('/', ' ').trim()
            if (url.isEmpty()) return url
            val defaultHost = Uri.parse(DEFAULT_SERVER_URL).host ?: ""
            if (defaultHost.isNotEmpty()) {
                val host = Uri.parse(withScheme(url)).host ?: ""
                // hostinger.site.com → hostingersite.com, but only where the rest already matches the
                // server this APK was built for: a different campus's domain is left alone.
                if (host.endsWith(".hostinger.site.com") &&
                    host.replace(".hostinger.site.com", ".hostingersite.com") == defaultHost
                ) {
                    url = url.replace(".hostinger.site.com", ".hostingersite.com")
                }
            }
            // Drop an API path left on the end; the app appends its own paths to the bare host.
            url = url.replace(Regex("/(api(/v1)?|tv|kiosk)/?$", RegexOption.IGNORE_CASE), "")
            return url.trimEnd('/').trim()
        }

        /**
         * API origin for a configured server URL. The CMS dev server (port 3000) maps to the API on port 5000;
         * any other port (production build served by the API itself) is used as-is.
         *
         * A secure address written without a port means the normal HTTPS port. It used to be rewritten to
         * :5000 like a plain-http address, and that is why a campus domain had to be typed as
         * "https://host:443" - without the ":443" every call went to a port nothing listens on. Plain
         * http keeps the :5000 shortcut, because that is how the API runs on a campus machine.
         */
        fun apiBase(serverUrl: String): String? {
            val parsed = Uri.parse(serverUrl)
            val host = parsed.host ?: return null
            val scheme = parsed.scheme ?: "http"
            val secure = scheme.equals("https", ignoreCase = true)
            val port = when {
                parsed.port == 3000 -> 5000
                parsed.port != -1 -> parsed.port
                secure -> 443
                else -> 5000
            }
            return if (port == 443) "https://$host" else "$scheme://$host:$port"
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
        // What is stored is repaired before anything reads it, so a TV whose address was mistyped on the
        // remote is corrected on its next start rather than waiting for someone with a keyboard.
        val storedServer = prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL) ?: DEFAULT_SERVER_URL
        val savedServer = normalizeServerUrl(storedServer)
        if (savedServer.isNotEmpty() && savedServer != storedServer) {
            prefs.edit().putString(KEY_SERVER_URL, savedServer).apply()
        }
        val savedScreen = prefs.getString(KEY_SCREEN_ID, DEFAULT_SCREEN_ID) ?: DEFAULT_SCREEN_ID
        val autoBoot = prefs.getBoolean(KEY_AUTO_BOOT, true)
        val isConfigured = prefs.getBoolean(KEY_CONFIGURED, false)

        etServerUrl.setText(savedServer)
        etScreenId.setText(savedScreen)
        etDeviceKey.setText(prefs.getString(KEY_DEVICE_KEY, "") ?: "")
        cbAutoBoot.isChecked = autoBoot
        osMode = prefs.getBoolean(KEY_OS_MODE, DEFAULT_OS_MODE)
        cbOsMode.isChecked = osMode
        updateAutoBootStatusLabel()

        btnOverlayPermission.setOnClickListener {
            openOverlayPermissionSettings()
        }

        btnTvHomeLauncher.setOnClickListener {
            openTvHomeSettings()
        }

        btnLaunch.setOnClickListener {
            val server = normalizeServerUrl(etServerUrl.text.toString())
            val screenId = etScreenId.text.toString().trim()
            val deviceKey = etDeviceKey.text.toString().trim()
            // The Screen ID is optional in both modes: with none saved the TV opens the player without
            // an identity, and the player itself puts a pairing code on the screen. The teacher adopts
            // that code in Screen Management, the page hands the Screen ID and device key back to this
            // app, and nothing had to be typed on the TV remote.
            if (server.isEmpty()) {
                android.widget.Toast.makeText(
                    this,
                    "Enter the server address (e.g. http://192.168.1.10:5000), or just press Launch " +
                        "to show a pairing code.",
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

        // A build stamped with a campus address goes straight to that server on a fresh install: there is
        // nothing to type. The setup screen stays available - press Menu (or Info) on the remote while
        // the TV is showing something, and it comes back up with the address already in the box.
        if (isConfigured || savedServer.isNotEmpty()) {
            if (!isConfigured) {
                // Mark it configured for real, so the boot receiver and the Home-key watcher treat this
                // TV exactly like one that was set up by hand.
                prefs.edit().putString(KEY_SERVER_URL, savedServer).putBoolean(KEY_CONFIGURED, true).apply()
            }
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
                    // Retrying forever is the right answer to a campus whose server is briefly down, and
                    // the wrong answer to an address that was mistyped on the remote: that page never
                    // comes back. Ask the network which one this is, and fix it if we can.
                    healUnreachableServer()
                }
            }
        }
    }

    private fun loadKioskPlayer(serverBaseUrl: String, screenId: String) {
        val normalized = withScheme(normalizeServerUrl(serverBaseUrl))
        lastBaseServerUrl = normalized
        val deviceKey = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_DEVICE_KEY, "") ?: ""

        // No Screen ID yet is a normal state, not an error: opened without ?tv= the player shows a
        // pairing code and waits to be adopted in Screen Management, which hands back the id and key.
        val playerUrl = Uri.parse(normalized).buildUpon()
            .apply { if (screenId.isNotEmpty()) appendQueryParameter("tv", screenId) }
            .appendQueryParameter("kiosk", "1")
            .apply { if (deviceKey.isNotEmpty()) appendQueryParameter("key", deviceKey) }
            .build()
            .toString()

        // The signage-only player keeps its own layout; the loader page asks for a 1920 px viewport.
        webView.settings.useWideViewPort = false
        webView.settings.loadWithOverviewMode = false
        hasLoadError = false
        errorOverlay.visibility = View.GONE
        currentLoadedUrl = playerUrl
        webView.loadUrl(playerUrl)

        // The DYPIU OS home screen only exists when the web bundle is installed on the server
        // (deploy/setup-os.sh). Asking first used to be impossible, so a TV pointed at a server without
        // it sat on a 503 page. Now the signage always shows immediately, and the OS screen takes over
        // only if the server actually answers.
        if (osMode) probeDypiuOs()

        handler.removeCallbacks(otaPeriodicRunnable)
        handler.postDelayed(otaPeriodicRunnable, 5000L)
    }

    /** Asks the server once whether the DYPIU OS bundle is there, and switches to it when it is. */
    private fun probeDypiuOs() {
        val base = apiBase(lastBaseServerUrl) ?: return
        otaExecutor.execute {
            var answers = false
            try {
                val conn = (URL("$base/os/?platform=android").openConnection() as HttpURLConnection).apply {
                    connectTimeout = 3000
                    readTimeout = 3000
                }
                answers = conn.responseCode == 200
                conn.disconnect()
            } catch (_: Exception) {
                answers = false
            }
            handler.post {
                if (!osMode || isFinishing) return@post
                if (!answers) {
                    // Not what the tick box asked for, but the shortcuts that belong to the DYPIU OS
                    // home screen must not fire while the plain signage page is what is on screen.
                    // The stored preference is left alone, so a server that gets the bundle later is
                    // picked up by the next launch on its own.
                    osMode = false
                    return@post
                }
                if ((webView.url ?: "").startsWith(LOADER_URL)) return@post
                webView.settings.useWideViewPort = true
                webView.settings.loadWithOverviewMode = true
                currentLoadedUrl = LOADER_URL
                webView.loadUrl(LOADER_URL)
            }
        }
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
        getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().putString(KEY_SERVER_URL, normalizeServerUrl(url)).apply()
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

    /**
     * Decides whether the address this TV is saved on is simply wrong, and swaps in the address stamped
     * into the build when it is.
     *
     * The test is whether the name resolves at all. A server that is switched off or a Wi-Fi that has
     * dropped still resolves, because the name is registered and only the machine is missing — those TV
     * are right to keep waiting on the address they were given. A name nobody owns resolves nowhere, and
     * no amount of waiting will change that: the only fix is a different address, and a television has no
     * keyboard. So when the saved name is unknown to DNS while the build's own name is known, the saved
     * name was mistyped, and this build knows better.
     *
     * Deliberate setups are not touched. A campus machine written as an address (`http://10.74.44.246:5000`)
     * never needs DNS, so it is always treated as known; a campus with its own domain that really is
     * offline keeps its own setting, because the build's public host would be a different campus.
     */
    private fun healUnreachableServer() {
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val saved = normalizeServerUrl(prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL) ?: DEFAULT_SERVER_URL)
        val savedHost = Uri.parse(withScheme(saved)).host ?: return
        val defaultHost = Uri.parse(DEFAULT_SERVER_URL).host ?: return
        if (savedHost == defaultHost || healCheckFor == savedHost) return
        healCheckFor = savedHost
        otaExecutor.execute {
            val mistyped = try {
                InetAddress.getAllByName(savedHost).isEmpty()
            } catch (_: Exception) {
                true
            }
            val defaultAnswers = try {
                InetAddress.getAllByName(defaultHost).isNotEmpty()
            } catch (_: Exception) {
                false
            }
            if (!mistyped || !defaultAnswers) {
                // Either the campus is really down (keep waiting on it) or this build's own host cannot
                // be reached either (swapping would not help). Let the next failure ask again.
                healCheckFor = ""
                return@execute
            }
            prefs.edit()
                .putString(KEY_SERVER_URL, DEFAULT_SERVER_URL)
                .putBoolean(KEY_CONFIGURED, true)
                .apply()
            handler.post {
                android.widget.Toast.makeText(
                    this,
                    "The saved server address ($savedHost) does not exist. Now using $defaultHost.",
                    android.widget.Toast.LENGTH_LONG
                ).show()
                loadKioskPlayer(
                    DEFAULT_SERVER_URL,
                    prefs.getString(KEY_SCREEN_ID, DEFAULT_SCREEN_ID) ?: DEFAULT_SCREEN_ID
                )
            }
        }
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
