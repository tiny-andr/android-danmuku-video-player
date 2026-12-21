package com.danmuku.bplayer.android.mpv

import android.app.Activity
import android.content.Context
import android.graphics.SurfaceTexture
import android.os.Build
import android.util.Log
import android.view.Surface
import android.view.TextureView
import android.view.Display
import dev.jdtech.mpv.MPVLib

/**
 * Texture that libmpv renders into.
 *
 * TextureView rather than SurfaceView on purpose: the Tauri WebView composites on its own
 * SurfaceControl layer which always wins against a SurfaceView's media sublayer (measured:
 * `vo-configured=yes`, surface attached, hardware decoding running, screen still black; only
 * `setZOrderOnTop` made the picture appear, and that would cover the danmaku). A TextureView is
 * an ordinary View, so it composites in normal View order — added at index 0 it sits under the
 * transparent WebView and the picture shows through.
 */
class MPVView(context: Context) : TextureView(context), TextureView.SurfaceTextureListener {

    private var mpv: MPVLib? = null
    private var surface: Surface? = null
    private var pendingFile: String? = null
    private var pendingStart = -1.0

    @Volatile var surfaceCreates = 0
    @Volatile var attaches = 0
    @Volatile var lastAttachValid = false
    @Volatile var lastError = ""

    var onEvent: ((Int) -> Unit)? = null
    var onEndFile: ((Int, Int) -> Unit)? = null

    val lib: MPVLib? get() = mpv

    private val observer = object : MPVLib.EventObserver {
        override fun event(eventId: Int) {
            post {
                onEvent?.invoke(eventId)
                // 文件加载完成后才知道 container-fps；此时把内容帧率报给系统，切到匹配刷新率。
                if (eventId == MPVLib.MpvEvent.MPV_EVENT_FILE_LOADED) applyContentFrameRate(0)
            }
        }

        override fun eventEndFile(reason: Int, error: Int) {
            post { onEndFile?.invoke(reason, error) }
        }
    }

    fun initialize() {
        if (mpv != null) return
        val created = MPVLib.create(context.applicationContext)
        if (created == null) {
            lastError = "mpv_create failed"
            Log.e(TAG, lastError)
            return
        }
        mpv = created

        created.setOptionString("config", "no")
        created.setOptionString("idle", "yes")
        created.setOptionString("vo", "gpu")
        created.setOptionString("gpu-context", "android")
        created.setOptionString("opengl-es", "yes")
        created.setOptionString("hwdec", "mediacodec,mediacodec-copy")
        created.setOptionString("ao", "audiotrack,opensles")
        created.setOptionString("keep-open", "yes")
        created.setOptionString("osd-level", "0")
        created.setOptionString("save-position-on-quit", "no")
        created.setOptionString("demuxer-max-bytes", (64L * 1024 * 1024).toString())
        created.setOptionString("audio-file-auto", "no")
        // 内嵌轨由 mpv 按容器 default 自动选，libass/PGS 直接画在画面上；外挂字幕等用户
        // 显式选择后再 sub-add。前端不再抽取 cue 文本。
        created.setOptionString("sub-auto", "fuzzy")
        // 字号交给 mpv 按窗口高度缩放（`sub-scale-by-window=yes`）。
        // 试过 `=no` + 前端反向补偿，实测 `sub-scale` 与画面缩放不是线性关系：
        // 横屏乘 1.96 会把字幕放大到占满屏幕，竖屏乘 3.62 反而正常。
        // 在那条关系被实测清楚之前，先不自己做补偿。
        created.setOptionString("sub-scale-by-window", "yes")
        created.setOptionString("image-subs-video-resolution", "no")
        // 字幕按视频画面矩形定位并裁剪在画面内（对齐 VLC 的 SpuAreaFitInside），
        // 不排进窗口 letterbox 黑边；sub-margin-y=0 去掉 libass 默认 34 的底边距，
        // 位置完全由 sub-pos 控制（纯文本 95 = 画面底边上方 5%；ASS/SSA 与位图 100 保留片源位置）。
        created.setOptionString("sub-use-margins", "no")
        created.setOptionString("sub-margin-y", "0")
        // 切换字幕轨时，mpv 默认会向后 seek 到上一个视频关键帧（因为字幕流的关键帧
        // 和视频关键帧不一定对齐）。PC 上文件在本地，这个 seek 瞬间完成，用户无感；
        // Android 上如果文件在 NAS/SMB，seek 会触发 buffering，视频卡住 1-3 秒。
        // `hr-seek=yes` 让 mpv 用高精度 seek（不强制对齐到关键帧），切换字幕时
        // 直接从当前位置继续，不向后 seek，视频不卡。
        created.setOptionString("hr-seek", "yes")
        created.init()

        created.requestLogMessages("warn")
        created.addObserver(observer)
        surfaceTextureListener = this
    }

    fun shutdown() {
        surfaceTextureListener = null
        mpv?.let {
            it.removeObserver(observer)
            try { it.setPropertyString("vo", "null") } catch (_: Throwable) {}
            try { it.detachSurface() } catch (_: Throwable) {}
            it.destroy()
        }
        mpv = null
        surface?.release()
        surface = null
    }

    fun open(path: String, startAt: Double = -1.0) {
        val lib = mpv ?: return
        pendingStart = startAt
        val live = surface
        if (live != null && live.isValid) {
            pendingFile = null
            lib.setPropertyString("vo", "gpu")
            lib.command(arrayOf("loadfile", path))
            applyPendingStart(lib)
        } else {
            pendingFile = path
        }
    }

    private fun applyPendingStart(lib: MPVLib) {
        val at = pendingStart
        pendingStart = -1.0
        if (at > 0.0) lib.command(arrayOf("seek", at.toString(), "absolute"))
    }

    /**
     * 让屏幕刷新率跟随片源帧率，消除「固定刷新率 ≠ 帧率整数倍」造成的帧间距抖动（judder）。
     *
     * 症状：屏 50Hz 播 23.976fps，50/23.976 = 2.085 不是整数倍，每帧被显示 2 或 3 个刷新
     * 周期，节奏忽长忽短，肉眼像「小丢帧」，但 mpv 的 vo/decoder/迟到/错时帧计数全是 0
     * （解码没丢，丢的是显示节奏）。解决：把窗口的「首选显示模式」钉到与片源帧率成整数倍
     * 的那一档（OPD2407 上 24p → 48Hz，60fps → 60Hz），用 preferredDisplayModeId 强制切换。
     *
     * container-fps 在 FILE_LOADED 时偶尔还没就绪，最多重试 2 次。仅 Android 11+ 生效。
     */
    private fun applyContentFrameRate(retry: Int) {
        if (Build.VERSION.SDK_INT < 30) return
        val lib = mpv ?: return
        val fps: Double = runCatching { lib.getPropertyDouble("container-fps") }.getOrNull() ?: 0.0
        if (!fps.isFinite() || fps <= 0.0) {
            if (retry < 2) postDelayed({ applyContentFrameRate(retry + 1) }, 400)
            return
        }
        val activity = context as? Activity ?: return
        val mode = activity.display?.let { chooseModeFor(it, fps) }
        activity.runOnUiThread {
            try {
                if (mode != null) {
                    activity.window.attributes = activity.window.attributes.apply {
                        preferredDisplayModeId = mode.modeId
                        preferredRefreshRate = mode.refreshRate
                    }
                }
            } catch (_: Throwable) {
            }
            // 双保险：也向系统报一次内容帧率（部分 ROM 只认这条）。
            try {
                surface?.setFrameRate(
                    fps.toFloat(),
                    Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE,
                    Surface.CHANGE_FRAME_RATE_ALWAYS
                )
            } catch (_: Throwable) {
            }
        }
    }

    /**
     * 在屏幕支持的刷新率里，挑一个与片源帧率成整数倍（误差 < 0.5%）的档位：
     *   - 优先取「≥40Hz 且刷新率最低」的一档（24p → 48Hz，比 120/144Hz 抖动周期长得多、
     *     也更省电；60fps → 60Hz；25fps → 50Hz）；
     *   - 没有 ≥40Hz 的整数倍时，退回任意整数倍里刷新率最低的一档；
     *   - 一个整数倍都没有（罕见）则返回 null，保持系统默认。
     */
    private fun chooseModeFor(display: Display, fps: Double): Display.Mode? {
        var bestLow: Display.Mode? = null
        var bestAny: Display.Mode? = null
        for (mode in display.supportedModes) {
            val rate = mode.refreshRate.toDouble()
            if (rate <= 0.0) continue
            val multiple = Math.round(rate / fps)
            if (multiple < 1L) continue
            val error = Math.abs(rate / (multiple * fps) - 1.0)
            if (error > 0.005) continue
            if (bestAny == null || rate < bestAny.refreshRate.toDouble()) bestAny = mode
            if (rate >= 40.0 && (bestLow == null || rate < bestLow.refreshRate.toDouble())) bestLow = mode
        }
        return bestLow ?: bestAny
    }

    /** 退出播放时把窗口刷新率偏好复位成默认，别把 48Hz 之类的偏好带到首页/其它界面。 */
    fun resetFrameRate() {
        if (Build.VERSION.SDK_INT < 30) return
        val activity = context as? Activity ?: return
        activity.runOnUiThread {
            try {
                activity.window.attributes = activity.window.attributes.apply {
                    preferredDisplayModeId = 0
                    preferredRefreshRate = 0f
                }
            } catch (_: Throwable) {
            }
            try {
                surface?.setFrameRate(
                    0f,
                    Surface.FRAME_RATE_COMPATIBILITY_DEFAULT,
                    Surface.CHANGE_FRAME_RATE_ALWAYS
                )
            } catch (_: Throwable) {
            }
        }
    }

    // ---- TextureView.SurfaceTextureListener ----

    override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
        surfaceCreates++
        val lib = mpv ?: return
        try {
            st.setDefaultBufferSize(width.coerceAtLeast(1), height.coerceAtLeast(1))
            val s = Surface(st)
            surface?.release()
            surface = s
            lastAttachValid = s.isValid
            lib.attachSurface(s)
            attaches++
            lib.setPropertyString("vo", "gpu")
            lib.setPropertyString("android-surface-size", "${width}x$height")
            val file = pendingFile
            pendingFile = null
            if (file != null) {
                lib.command(arrayOf("loadfile", file))
                applyPendingStart(lib)
                applyContentFrameRate(0)
            }
        } catch (e: Throwable) {
            lastError = e.message ?: e.toString()
            Log.e(TAG, "surface attach failed", e)
        }
    }

    override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) {
        try {
            mpv?.setPropertyString("android-surface-size", "${width}x$height")
        } catch (_: Throwable) {}
    }

    override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
        mpv?.let {
            try { it.setPropertyString("vo", "null") } catch (_: Throwable) {}
            try { it.detachSurface() } catch (_: Throwable) {}
        }
        surface?.release()
        surface = null
        return true
    }

    override fun onSurfaceTextureUpdated(st: SurfaceTexture) {}

    companion object {
        private const val TAG = "BplayerMpv"
    }
}
