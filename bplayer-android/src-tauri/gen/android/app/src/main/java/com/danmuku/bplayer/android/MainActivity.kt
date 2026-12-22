package com.danmuku.bplayer.android

import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.Context
import android.database.ContentObserver
import android.media.AudioManager
import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.graphics.Color
import android.util.Log
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.Toast
import org.json.JSONObject
import android.os.Build
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.danmuku.bplayer.android.mpv.AndroidMpv
import com.danmuku.bplayer.android.mpv.MPVView
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : TauriActivity() {
  private var webView: WebView? = null
  private var network: AndroidNetwork? = null
  private var thumbnails: AndroidThumbnails? = null
  private var playbackAudio: PlaybackAudioFocus? = null
  private var mpvView: MPVView? = null
  // AndroidAudioNative (the ffmpeg-kit transcode bridge) is parked: libmpv decodes audio
  // in-process, so there is no worker to talk to. See build.gradle.kts sourceSets.exclude.
  private var updateChecker: UpdateChecker? = null
  private var testHook: TestHookHost? = null
  private var immersive = false
  private var playbackActive = false
  private var keepScreenOn = true
  private var foreground = false
  private var playbackShape = "home"
  private var playbackOrientationOverride = ""
  @Volatile private var playbackBrightness = -1f
  private val audio by lazy { getSystemService(Context.AUDIO_SERVICE) as AudioManager }
  private val rotationObserver = object : ContentObserver(Handler(Looper.getMainLooper())) {
    override fun onChange(selfChange: Boolean) { applyPlaybackOrientation() }
  }

  private fun applyPlaybackOrientation() {
    val autoRotate = Settings.System.getInt(contentResolver, Settings.System.ACCELEROMETER_ROTATION, 0) != 0
    // 大屏（折叠机展开内屏、平板）绝不能主动请求横屏方向：荣耀折叠屏 VER-AN10 展开态
    // （Android 17，屏幕 2156x2344）请求 LANDSCAPE 后系统不旋转整块屏，而是把应用窗口裁成
    // 2156x1983 的「横向兼容窗口」，底部 361px 露出系统 Taskbar/桌面壁纸。窗口一变矮，
    // mpv 只能在变矮的 surface 里居中：视频在 1983 高的窗口里上下黑边各约 385px，下面再
    // 多出 361px 灰块——看起来就是画面偏上、底部一大坨空白。实测 USER_LANDSCAPE /
    // SENSOR_LANDSCAPE 请求横屏时同样会被裁矮；LANDSCAPE 就是本应用回归里的直接触发器。
    // 大屏改为 playbackShape 一律只跟随系统（USER，自动旋转开着时仍会随传感器转成真横屏）。
    // 展开内屏接近方形，宽视频在完整窗口里本来就已占满屏宽、上下黑边对称，和 VLC 一样；
    // 不再强迫系统横屏，也就不会出现兼容窗口。大屏手动「横屏」也走 USER，再由前端
    // __softLandscape 兜底做软横屏（video-rotate）；显式 PORTRAIT 只保留给手动「竖屏」。
    val largeScreen = resources.configuration.smallestScreenWidthDp >= 600
    requestedOrientation = when {
      playbackShape == "home" -> ActivityInfo.SCREEN_ORIENTATION_USER
      playbackOrientationOverride == "landscape" ->
        if (largeScreen) ActivityInfo.SCREEN_ORIENTATION_USER else ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
      playbackOrientationOverride == "portrait" -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
      !autoRotate -> ActivityInfo.SCREEN_ORIENTATION_LOCKED
      largeScreen -> ActivityInfo.SCREEN_ORIENTATION_USER
      playbackShape == "landscape" -> ActivityInfo.SCREEN_ORIENTATION_USER_LANDSCAPE
      playbackShape == "portrait" -> ActivityInfo.SCREEN_ORIENTATION_USER_PORTRAIT
      else -> ActivityInfo.SCREEN_ORIENTATION_USER
    }
  }

  // 文件浏览和播放都直接走文件路径，依赖「所有文件访问权限」。这个权限是特殊的
  // 应用访问权限（MANAGE_EXTERNAL_STORAGE），没有运行时授权弹窗：新装应用默认关闭，
  // 只能由用户在系统设置页里手动打开。所以必须在打开浏览器前主动检测并引导，
  // 否则新用户看到的是一个空白目录，会以为软件坏了。
  private fun storageAccessGranted(): Boolean =
    if (Build.VERSION.SDK_INT >= 30) {
      Environment.isExternalStorageManager()
    } else {
      checkSelfPermission(android.Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
    }

  private fun requestStorageAccess() {
    // 提示停留时间统一按 60% 缩短（用户 2026-11-17 要求）。原生 Toast 只有两档，
    // LONG≈3.5s、SHORT≈2s（≈57%），取 SHORT；读不完也不影响后续步骤——
    // 跳转前还有一次同样的提示，返回首页后常驻的权限横幅会继续引导。
    Toast.makeText(this, "请允许「所有文件访问权限」，返回本应用后再次点击即可浏览", Toast.LENGTH_SHORT).show()
    val packageUri = Uri.fromParts("package", packageName, null)
    val primary = if (Build.VERSION.SDK_INT >= 30) {
      Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, packageUri)
    } else {
      Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri)
    }
    try {
      startActivity(primary)
    } catch (error: Exception) {
      // 少数机型没有应用专属页，退到全量列表页，再不济交给应用详情。
      runCatching { startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)) }
        .onFailure {
          runCatching {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, packageUri))
          }
        }
    }
  }

  private fun clearViewKeepScreenOn(view: android.view.View) {
    if (view.keepScreenOn) view.keepScreenOn = false
    if (view is android.view.ViewGroup) {
      for (index in 0 until view.childCount) clearViewKeepScreenOn(view.getChildAt(index))
    }
  }

  private fun applyKeepScreenOn() {
    val enabled = foreground && playbackActive && keepScreenOn
    val flag = android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
    if (!enabled) clearViewKeepScreenOn(window.decorView)
    if ((window.attributes.flags and flag != 0) != enabled) {
      if (enabled) window.addFlags(flag) else window.clearFlags(flag)
    }
  }

  /** 只接受自家页面（http://tauri.localhost）发来的调用，口径与 AndroidNetwork / UpdateChecker 一致。 */
  private fun trustedPage(): Boolean = BridgeOrigin.isTrusted(webView)

  private fun controls(): String {
    val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
    val min = if (Build.VERSION.SDK_INT >= 28) audio.getStreamMinVolume(AudioManager.STREAM_MUSIC) else 0
    val systemBrightness = Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, 128) / 255f
    return JSONObject().put("brightness", if (playbackBrightness >= 0f) playbackBrightness else systemBrightness)
      .put("volume", audio.getStreamVolume(AudioManager.STREAM_MUSIC)).put("maxVolume", max).put("minVolume", min).toString()
  }
  private val networkPermissionWaiters = mutableListOf<(Boolean) -> Unit>()
  private val networkPermissionLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
    val waiting = networkPermissionWaiters.toList()
    networkPermissionWaiters.clear()
    waiting.forEach { it(granted) }
  }

  private fun ensureNetworkPermission(callback: (Boolean) -> Unit) {
    runOnUiThread {
      if (isFinishing || isDestroyed) {
        callback(false)
      } else if (Build.VERSION.SDK_INT < 37 || checkSelfPermission("android.permission.ACCESS_LOCAL_NETWORK") == PackageManager.PERMISSION_GRANTED) {
        callback(true)
      } else if (networkPermissionWaiters.size >= 64) {
        callback(false)
      } else {
        networkPermissionWaiters.add(callback)
        if (networkPermissionWaiters.size == 1) {
          try { networkPermissionLauncher.launch("android.permission.ACCESS_LOCAL_NETWORK") }
          catch (_: Exception) {
            val waiting = networkPermissionWaiters.toList()
            networkPermissionWaiters.clear()
            waiting.forEach { it(false) }
          }
        }
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // enableEdgeToEdge() 在 super 之前调用，Tauri/WryActivity 的 onCreate 之后可能重置
    // decorFits，这里再钉一次：内容是 edge-to-edge 的，否则底部系统条区域会被当成布局边界。
    WindowCompat.setDecorFitsSystemWindows(window, false)
    window.decorView.viewTreeObserver.addOnGlobalLayoutListener { applyKeepScreenOn() }
    contentResolver.registerContentObserver(Settings.System.getUriFor(Settings.System.ACCELEROMETER_ROTATION), false, rotationObserver)
    applyPlaybackOrientation()
    installCrashLogger()
    // 测试口：只在 debug 构建且启动 Intent 显式带合法 bplayerTestToken 时开启回环 HTTP；
    // 默认关闭、静默失败，不影响正常启动。只在 onCreate 读取 Intent（onNewIntent 不重读）。
    testHook = TestHookHost(
      applicationContext,
      { webView },
      { JSONObject().put("foreground", foreground).put("playbackActive", playbackActive) }
    ).also {
      it.startIfAllowed(
        BuildConfig.TEST_HOOKS,
        intent?.getStringExtra("bplayerTestToken"),
        if (intent?.hasExtra("bplayerTestPort") == true) intent.getIntExtra("bplayerTestPort", -1) else null
      )
    }

    // 返回键交给网页决定：关闭文件浏览器 / 收起播放列表 / 退出播放页，最后才退出应用。
    // 网页的 window.__aAndroidBack 恒返回 true（退出应用是 JS 自己调 AndroidUI.exitApp），
    // 所以 true 只代表「网页接住了这次返回键」；null / false（页面未就绪 / 桥未注入）、
    // evaluateJavascript 抛异常、或 2 秒内回调始终不来时，才由原生 finish() 兜底。
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() { dispatchBackToWeb() }
    })
  }

  /**
   * 把返回键交给网页，并兜住「网页没接住」的几种情况。每次按键独立计时：结果回调一到就撤销
   * 超时，网页只是慢一点不会被 2 秒兜底误杀；finish() 用 CAS 保证每次按键最多执行一次。
   */
  private fun dispatchBackToWeb() {
    val w = webView
    if (w == null) {
      finish()
      return
    }
    val settled = AtomicBoolean(false)
    val handler = Handler(Looper.getMainLooper())
    val timeout = Runnable { if (settled.compareAndSet(false, true)) finish() }
    handler.postDelayed(timeout, BACK_DISPATCH_TIMEOUT_MS)
    try {
      // 表达式在 __aAndroidBack 未定义时返回 false，页面没就绪时回调拿到 null。
      w.evaluateJavascript("window.__aAndroidBack ? window.__aAndroidBack() : false") { result ->
        handler.removeCallbacks(timeout)
        if (settled.compareAndSet(false, true) && result != "true") finish()
      }
    } catch (_: Exception) {
      // WebView 已销毁 / 桥不可用：等不到回调，等同于网页没接住。
      handler.removeCallbacks(timeout)
      if (settled.compareAndSet(false, true)) finish()
    }
  }

  /**
   * This device's logcat is encrypted end to end, so an uncaught exception leaves no trace we can
   * read back over adb. Dump it to the app's external files dir instead.
   */
  private fun installCrashLogger() {
    val prev = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      try {
        java.io.File(getExternalFilesDir(null), "crash.txt")
          .writeText("thread=" + thread.name + "\n" + Log.getStackTraceString(error))
      } catch (_: Throwable) {
      }
      prev?.uncaughtException(thread, error)
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    network?.close()
    network = AndroidNetwork(applicationContext, webView, ::ensureNetworkPermission)
    webView.addJavascriptInterface(network!!, "AndroidNetwork")
    thumbnails?.close()
    val thumbnailSources = NetworkThumbnailSources(applicationContext)
    thumbnails = AndroidThumbnails(applicationContext, webView, thumbnailSources::open)
    webView.addJavascriptInterface(thumbnails!!, "AndroidThumbnails")
    playbackAudio?.close()
    playbackAudio = PlaybackAudioFocus(applicationContext, webView)
    webView.addJavascriptInterface(playbackAudio!!, "AndroidPlaybackAudio")
    // 应用内升级：检查 GitHub Release → 镜像下载 → sha256 校验 → 调起系统安装器。
    updateChecker?.close()
    updateChecker = UpdateChecker(applicationContext, this, webView)
    webView.addJavascriptInterface(updateChecker!!, "AndroidUpdate")
    // 播放页 JS 通过它控制系统栏；只暴露最小能力。所有方法只接受自家页面（http://tauri.localhost）
    // 发来的调用，与 AndroidNetwork / AndroidThumbnails / UpdateChecker 的 trustedPage 口径一致，
    // 外部网页即使被加载进 WebView 也不能驱动这些原生动作。
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun setImmersive(on: Boolean) {
        if (!trustedPage()) return
        runOnUiThread { applyImmersive(on) }
      }

      @JavascriptInterface
      fun exitApp() {
        if (!trustedPage()) return
        runOnUiThread { finish() }
      }

      /** 调试用：一次性读出手动覆盖、实际请求的方向、以及系统当前配置。 */
      @JavascriptInterface
      fun orientationState(): String {
        if (!trustedPage()) return ""
        val accel = Settings.System.getInt(contentResolver, Settings.System.ACCELEROMETER_ROTATION, 0)
        return "override=$playbackOrientationOverride" +
            " shape=$playbackShape" +
            " requested=$requestedOrientation" +
            " config=${resources.configuration.orientation}" +
            " autoRotate=$accel" +
            " sw=${resources.configuration.smallestScreenWidthDp}"
      }

      @JavascriptInterface
      fun setPlaybackOrientation(direction: String) {
        if (!trustedPage()) return
        if (direction !in setOf("", "portrait", "landscape")) return
        runOnUiThread {
          playbackOrientationOverride = direction
          applyPlaybackOrientation()
        }
      }

      @JavascriptInterface
      fun setVideoOrientation(width: Int, height: Int) {
        if (!trustedPage()) return
        runOnUiThread {
          if (width <= 0 || height <= 0) {
            playbackShape = "home"
            playbackOrientationOverride = ""
            playbackBrightness = -1f
            window.attributes = window.attributes.apply { screenBrightness = -1f }
          } else if (playbackShape == "home") {
            // 只有本次播放会话的第一条视频按画面形状决定默认方向。切集不重算：
            // MR.BONE 第 3 集 3840×2160、第 4 集 2160×2160，每集按形状重选会让屏幕
            // 在横竖之间来回转（用户 2026-12-14 要求「怎么开始播的就怎么播下去」）。
            playbackShape = if (width > height) "landscape" else "portrait"
          }
          applyPlaybackOrientation()
        }
      }

      @JavascriptInterface
      fun setPlaybackActive(on: Boolean) {
        if (!trustedPage()) return
        runOnUiThread {
          playbackActive = on
          applyKeepScreenOn()
        }
      }

      @JavascriptInterface
      fun setKeepScreenOn(on: Boolean) {
        if (!trustedPage()) return
        runOnUiThread {
          keepScreenOn = on
          applyKeepScreenOn()
        }
      }

      @JavascriptInterface
      fun getPlaybackControls(): String = if (!trustedPage()) "{}" else controls()

      @JavascriptInterface
      fun setPlaybackBrightness(value: Float) {
        if (!trustedPage()) return
        if (!value.isFinite()) return
        runOnUiThread {
          playbackBrightness = value.coerceIn(0.05f, 1f)
          window.attributes = window.attributes.apply { screenBrightness = playbackBrightness }
        }
      }

      @JavascriptInterface
      fun setPlaybackVolume(index: Int) {
        if (!trustedPage()) return
        val max = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        val min = if (Build.VERSION.SDK_INT >= 28) audio.getStreamMinVolume(AudioManager.STREAM_MUSIC) else 0
        runCatching { audio.setStreamVolume(AudioManager.STREAM_MUSIC, index.coerceIn(min, max), 0) }
      }

      @JavascriptInterface
      fun hasAllFilesAccess(): Boolean = if (!trustedPage()) false else storageAccessGranted()

      @JavascriptInterface
      fun requestAllFilesAccess() {
        if (!trustedPage()) return
        runOnUiThread { requestStorageAccess() }
      }

      // 首页要在界面上标出这是调试包，不然 debug 和正式包装在一起时分不清。
      // 带上构建时间戳：两种包共用同一个 versionName，没有它就分不出手机上装的是哪次构建。
      @JavascriptInterface
      fun buildKind(): String = if (!trustedPage()) "" else (if (BuildConfig.DEBUG) "debug " else "") + BuildConfig.BUILD_STAMP

      /** 测试口是否已启动（仅 debug 且带合法 token 时为 true）；页面门面据此门控全部动作。 */
      @JavascriptInterface
      fun testHookActive(): Boolean {
        if (!trustedPage()) return false
        return testHook?.isActive == true
      }

      /** 页面门面回包：只转发到挂起 id 表，不执行任何页面回传内容。 */
      @JavascriptInterface
      fun testHookReply(id: String, payload: String) {
        if (!trustedPage()) return
        testHook?.complete(id, payload)
      }

      /**
       * The video lives in its own surface below the page, so it has to be hidden explicitly
       * whenever the app leaves the playback stage (home, file browser) — otherwise the last
       * decoded frame keeps showing through the transparent page.
       */
      @JavascriptInterface
      fun setVideoVisible(on: Boolean) {
        if (!trustedPage()) return
        runOnUiThread {
          mpvView?.visibility = if (on) View.VISIBLE else View.GONE
          // 离开播放页时把窗口帧率复位，别让 48/120Hz 之类的播放偏好留在首页。
          if (!on) mpvView?.resetFrameRate()
        }
      }
    }, "AndroidUI")
    setupMpv(webView)
  }

  /**
   * libmpv renders into a SurfaceView placed at the bottom of the window; the WebView above it is
   * transparent so the danmaku layer composites straight over the video. The video never enters
   * the WebView renderer, which is what makes 4K HEVC / DTS / PGS free instead of needing the old
   * transcode-and-MSE detour.
   */
  private fun setupMpv(webView: WebView) {
    webView.setBackgroundColor(Color.TRANSPARENT)
    webView.post {
      if (mpvView != null) return@post
      val content = findViewById<ViewGroup>(android.R.id.content) ?: return@post
      val view = MPVView(this)
      // TextureView throws on setBackgroundColor (it has no drawable background), so no red
      // diagnostic fill here — its own surface content is the only thing it shows.
      view.initialize()
      // Index 0 keeps it under the WebView; a SurfaceView's default sublayer is already below
      // window content, so no setZOrderOnTop here (that would cover the danmaku).
      content.addView(view, 0, ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
      mpvView = view
      webView.addJavascriptInterface(AndroidMpv(view, webView), "AndroidMpv")
    }
  }

  override fun onStart() {
    super.onStart()
    foreground = true
    applyKeepScreenOn()
    playbackAudio?.onStart()
  }

  override fun onStop() {
    foreground = false
    applyKeepScreenOn()
    playbackAudio?.onStop()
    super.onStop()
  }

  override fun onDestroy() {
    testHook?.close()
    testHook = null
    contentResolver.unregisterContentObserver(rotationObserver)
    playbackBrightness = -1f
    window.attributes = window.attributes.apply { screenBrightness = -1f }
    mpvView?.shutdown()
    mpvView = null
    webView?.removeJavascriptInterface("AndroidNetwork")
    webView?.removeJavascriptInterface("AndroidThumbnails")
    thumbnails?.close()
    thumbnails = null
    webView?.removeJavascriptInterface("AndroidPlaybackAudio")
    playbackAudio?.close()
    playbackAudio = null
    webView?.removeJavascriptInterface("AndroidUpdate")
    updateChecker?.close()
    updateChecker = null
    network?.close()
    network = null
    networkPermissionWaiters.clear()
    webView = null
    super.onDestroy()
  }

  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    webView?.let { view ->
      view.post {
        if (!isDestroyed) {
          view.requestLayout()
          view.invalidate()
        }
      }
    }
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    // 从后台回来、或状态栏被系统恢复时，按当前状态重新收紧
    if (hasFocus && immersive) applyImmersive(true)
  }

  private fun applyImmersive(on: Boolean) {
    immersive = on
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    if (on) {
      controller.systemBarsBehavior =
        WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      controller.hide(WindowInsetsCompat.Type.systemBars())
      applyLegacyImmersive(true)
    } else {
      controller.show(WindowInsetsCompat.Type.systemBars())
      applyLegacyImmersive(false)
    }
  }

  // 荣耀折叠屏（MagicOS）开了桌面任务栏（secure is_taskbar_switch_open=1）时，只调
  // WindowInsetsController.hide(systemBars()) 不够：系统仍按「任务栏 + 导航栏」缩小窗口的
  // appBounds，播放页底部会露出约 141 CSS px 的系统条（实测窗口 2156x1983，屏幕 2156x2344，
  // 同机系统设置窗口是全屏 2156x2344，且它的 vsysui 带 IMMERSIVE 位）。补上旧式
  // systemUiVisibility 位后 appBounds 才回到全屏。
  @Suppress("DEPRECATION")
  private fun applyLegacyImmersive(on: Boolean) {
    window.decorView.systemUiVisibility = if (on) {
      View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
        View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
        View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
        View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
        View.SYSTEM_UI_FLAG_FULLSCREEN or
        View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
    } else {
      View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
        View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
        View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
    }
  }

  private companion object {
    /** 返回键交网页后的兜底时长；正常路径的 evaluateJavascript 回调是毫秒级的。 */
    const val BACK_DISPATCH_TIMEOUT_MS = 2000L
  }
}
