package com.danmuku.bplayer.android.mpv

import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Matrix
import android.net.Uri
import android.webkit.JavascriptInterface
import android.webkit.WebView
import dev.jdtech.mpv.MPVLib
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

/**
 * JS bridge for the libmpv player.
 *
 * Everything is synchronous on purpose: the danmaku layer reads the clock from a rAF loop, and a
 * request/reply round trip per frame would add latency for no benefit. `@JavascriptInterface`
 * calls are plain JNI calls, and mpv's property getters are thread safe, so the JavaBridge thread
 * is a fine caller.
 *
 * Times are seconds (mpv native unit). Callers stop polling once [ready] is false.
 */
class AndroidMpv(private val view: MPVView, private val webView: WebView) {

    /** 内容边界采样只允许一路在跑（截图 + 解码是异步的），结果回来之前重复请求直接丢弃。 */
    private val sampling = AtomicBoolean(false)

    init {
        view.onEndFile = { reason, error ->
            webView.evaluateJavascript("window.__mpvEndFile&&window.__mpvEndFile($reason,$error)", null)
        }
        view.onEvent = { id ->
            if (id == MPVLib.MpvEvent.MPV_EVENT_FILE_LOADED) {
                webView.evaluateJavascript("window.__mpvFileLoaded&&window.__mpvFileLoaded()", null)
            }
        }
    }

    /**
     * 只接受自家页面（http://tauri.localhost）发来的调用，口径与 AndroidNetwork / AndroidThumbnails /
     * UpdateChecker 的 trustedPage 一致。外部网页即使被加载进 WebView，也拿不到「加载任意本地文件 /
     * 网络地址」和「读媒体元信息」这几个能力。热路径的只读 getter（timePos/volume…）故意不查来源：
     * 每帧读一次 URL 不划算，而且它们不泄露也不越权。
     */
    private fun trustedPage(): Boolean = com.danmuku.bplayer.android.BridgeOrigin.isTrusted(webView)

    @JavascriptInterface
    fun ready(): Boolean = view.lib != null

    @JavascriptInterface
    fun open(path: String, startAt: Double): Boolean {
        if (!trustedPage()) return false
        val lib = view.lib ?: return false
        view.open(path, startAt)
        return true
    }

    @JavascriptInterface
    fun timePos(): Double = view.lib?.getPropertyDouble("time-pos") ?: 0.0

    @JavascriptInterface
    fun duration(): Double = view.lib?.getPropertyDouble("duration") ?: 0.0

    @JavascriptInterface
    fun paused(): Boolean = view.lib?.getPropertyBoolean("pause") ?: true

    @JavascriptInterface
    fun eof(): Boolean = view.lib?.getPropertyBoolean("eof-reached") ?: false

    @JavascriptInterface
    fun playing(): Boolean = view.lib?.getPropertyBoolean("pause")?.not() ?: false

    @JavascriptInterface
    fun buffering(): Boolean = view.lib?.getPropertyBoolean("paused-for-cache") ?: false

    @JavascriptInterface
    fun play() {
        view.lib?.setPropertyBoolean("pause", false)
    }

    @JavascriptInterface
    fun pause() {
        view.lib?.setPropertyBoolean("pause", true)
    }

    @JavascriptInterface
    fun seekTo(seconds: Double) {
        if (!seconds.isFinite()) return
        view.lib?.command(arrayOf("seek", seconds.toString(), "absolute"))
    }

    @JavascriptInterface
    fun setRate(value: Double) {
        if (!value.isFinite() || value <= 0.0) return
        view.lib?.setPropertyDouble("speed", value)
    }

    @JavascriptInterface
    fun rate(): Double = view.lib?.getPropertyDouble("speed") ?: 1.0

    /** 0..100, mpv's own scale. */
    @JavascriptInterface
    fun setVolume(value: Double) {
        if (!value.isFinite()) return
        view.lib?.setPropertyDouble("volume", value.coerceIn(0.0, 100.0))
    }

    @JavascriptInterface
    fun volume(): Double = view.lib?.getPropertyDouble("volume") ?: 100.0

    @JavascriptInterface
    fun setMute(on: Boolean) {
        view.lib?.setPropertyBoolean("mute", on)
    }

    @JavascriptInterface
    fun muted(): Boolean = view.lib?.getPropertyBoolean("mute") ?: false

    /** Raw mpv `track-list` JSON; the front end owns the shape it needs. */
    @JavascriptInterface
    fun tracks(): String = if (!trustedPage()) "[]" else view.lib?.getPropertyString("track-list") ?: "[]"

    @JavascriptInterface
    fun vid(): Int = view.lib?.getPropertyInt("vid") ?: 0

    @JavascriptInterface
    fun aid(): Int = view.lib?.getPropertyInt("aid") ?: 0

    @JavascriptInterface
    fun sid(): Int = view.lib?.getPropertyInt("sid") ?: 0

    @JavascriptInterface
    fun setVid(id: Int) {
        view.lib?.setPropertyString("vid", if (id <= 0) "no" else id.toString())
    }

    @JavascriptInterface
    fun setAid(id: Int) {
        view.lib?.setPropertyString("aid", if (id <= 0) "no" else id.toString())
    }

    @JavascriptInterface
    fun setSid(id: Int) {
        view.lib?.setPropertyString("sid", if (id <= 0) "no" else id.toString())
    }

    /**
     * 恢复「按容器 default 自动选字幕」。`sid` 是黏性 option：上一部显式选过的轨道号
     * （或 `no`）会被下一部文件原样套用，换片不重置的话，字幕语言偏好和自动挂载都
     * 会被上一部的选择顶掉——连播时表现为「这一集没有字幕」。
     */
    @JavascriptInterface
    fun setSidAuto() {
        view.lib?.setPropertyString("sid", "auto")
    }

    @JavascriptInterface
    fun addSub(path: String, select: Boolean): Boolean {
        if (!trustedPage()) return false
        val lib = view.lib ?: return false
        val args = if (select) arrayOf("sub-add", path, "select") else arrayOf("sub-add", path, "auto")
        lib.command(args)
        return true
    }

    @JavascriptInterface
    fun addAudio(path: String, select: Boolean): Boolean {
        if (!trustedPage()) return false
        val lib = view.lib ?: return false
        val args = if (select) arrayOf("audio-add", path, "select") else arrayOf("audio-add", path, "auto")
        lib.command(args)
        return true
    }

    /** Seconds; positive delays the subtitles. */
    @JavascriptInterface
    fun setSubDelay(seconds: Double) {
        if (!seconds.isFinite()) return
        view.lib?.setPropertyDouble("sub-delay", seconds)
    }

    @JavascriptInterface
    fun setSubScale(scale: Double) {
        if (!scale.isFinite() || scale <= 0.0) return
        view.lib?.setPropertyDouble("sub-scale", scale)
    }

    @JavascriptInterface
    fun setSubVisible(on: Boolean) {
        view.lib?.setPropertyString("sub-visibility", if (on) "yes" else "no")
    }

    /**
     * 字幕文字颜色 `#RRGGBB`。只接受 6 位十六进制：mpv 的颜色解析器对非法值会静默
     * 落回默认色，前端因此看不出自己的 bug，所以这里先拒绝掉。
     */
    @JavascriptInterface
    fun setSubColor(color: String) {
        if (!HEX_COLOR.matches(color)) return
        view.lib?.setPropertyString("sub-color", color.uppercase())
    }

    /** 描边宽度，单位和 `sub-font-size` 相同（mpv 默认 3.0）；0 = 不描边。 */
    @JavascriptInterface
    fun setSubBorder(size: Double) {
        if (!size.isFinite()) return
        view.lib?.setPropertyDouble("sub-border-size", size.coerceIn(0.0, 10.0))
    }

    /**
     * 字幕样式的真实生效值，供 CDP 断言「设置有没有下发」。
     * 单独一个方法而不是塞进 [debug]：debug 的字段被真机探针按 `key=value` 解析，
     * 往里加段会破坏既有输出。
     */
    @JavascriptInterface
    fun subStyle(): String {
        if (!trustedPage()) return "blocked"
        val lib = view.lib ?: return "no-mpv"
        fun read(key: String): String = runCatching { lib.getPropertyString(key) ?: "-" }.getOrDefault("-")
        return "sub-delay=" + read("sub-delay") +
            " sub-scale=" + read("sub-scale") +
            " sub-pos=" + read("sub-pos") +
            " sub-visibility=" + read("sub-visibility") +
            " sub-color=" + read("sub-color") +
            " sub-border-size=" + read("sub-border-size")
    }

    /**
     * 字幕纵向位置，百分比基准是**窗口高度**（mpv 的 sub-pos 语义），不是视频画面高度。
     * 竖屏 letterbox 时画面底边只到窗口的六成左右，前端必须按实际画面矩形算出字幕底边
     * 对应的窗口百分比再传进来，不能直接拿 100 当「画面底边」。
     */
    @JavascriptInterface
    fun setSubPos(percent: Double) {
        if (!percent.isFinite()) return
        view.lib?.setPropertyDouble("sub-pos", percent.coerceIn(0.0, 100.0))
    }

    /**
     * 软旋转视频画面。Android 16/17 在 sw>=600dp 的屏幕上会直接丢弃
     * setRequestedOrientation（平板无法再改设备方向），所以「横屏观看」只能由
     * 播放器自己把画面转 90°，窗口保持竖持。旋转后宽高互换，必须反向缩放才能
     * 铺满；否则会按原始宽高比被裁掉一大块。
     */
    @JavascriptInterface
    fun setVideoRotation(degrees: Int) {
        if (!trustedPage()) return
        view.post {
            // 交给 mpv 自己转，而不是对 TextureView 套 Matrix：
            // 用 Matrix 转出来的是「已经把画面 contain 进竖窗口的位图」再旋转，
            // 旋转后比例仍是竖长条，还得反算缩放，很容易算歪（实测缩成方块）。
            // video-rotate 让 mpv 先转画面再按新宽高做 contain，天然铺满宽度。
            val normalized = ((degrees % 360) + 360) % 360
            view.lib?.setPropertyInt("video-rotate", normalized)
            view.setTransform(null)
        }
    }

    @JavascriptInterface
    fun stop() {
        if (!trustedPage()) return
        view.lib?.command(arrayOf("stop"))
    }

    /**
     * 烧录黑边的内容边界检测：截一帧「只有画面」的图 —— mpv 的 `screenshot-to-file … video`
     * 不带 subtitles / window 标志，所以既没有 libass / PGS 字幕，也没有窗口 letterbox，
     * 正是「帧里真正有什么」。解码后从顶/底往中间数连续全黑行，得到内容在帧里的上下比例，
     * 经 `window.__bplayerContentBounds(token, top, bottom)` 回推前端（top / bottom 为 null
     * 表示整帧全黑或截不到帧，前端保持原值）。
     *
     * 截图是 mpv 异步落盘的，所以这里立刻返回；同一时刻只允许一路采样，结果回来之前再来的
     * 请求直接丢弃（前端本来就按秒节流）。`token` 由前端按「当前是第几部片」给，上一部片
     * 迟到的结果靠它作废。
     */
    @JavascriptInterface
    fun sampleContentBounds(token: Int): Boolean {
        if (!trustedPage()) return false
        val lib = view.lib ?: return false
        if (!sampling.compareAndSet(false, true)) return false
        val file = File(view.context.cacheDir, "content-bounds.jpg")
        try { file.delete() } catch (_: Throwable) {}
        try {
            lib.command(arrayOf("screenshot-to-file", file.absolutePath, "video"))
        } catch (_: Throwable) {
            sampling.set(false)
            return false
        }
        Thread {
            // sampling 必须在 finally 里复位：readContentBounds 里任何异常（解码失败、
            // getPixels 越界等）一旦逃出去，标志就永久卡在 true，之后每次采样都在
            // compareAndSet 这一步直接返回 false，这台设备上就再也采不到黑边了。
            var bounds: Pair<Double, Double>? = null
            try {
                bounds = readContentBounds(file)
            } catch (_: Throwable) {
                bounds = null
            } finally {
                try { file.delete() } catch (_: Throwable) {}
                sampling.set(false)
            }
            val payload = if (bounds == null) "null,null" else bounds.first.toString() + "," + bounds.second.toString()
            view.post {
                webView.evaluateJavascript(
                    "window.__bplayerContentBounds&&window.__bplayerContentBounds($token,$payload)", null
                )
            }
        }.start()
        return true
    }

    /** 读回上一条命令写出的截图，返回内容顶边 / 底边占帧高的比例；截不到帧或整帧全黑时返回 null。 */
    private fun readContentBounds(file: File): Pair<Double, Double>? {
        // mpv 异步写文件：等它出现且大小稳定（最多约 1.5 秒），别读到写了一半的图。
        var lastSize = -1L
        var stable = 0
        val deadline = System.currentTimeMillis() + 1500
        while (System.currentTimeMillis() < deadline) {
            val size = if (file.exists()) file.length() else -1L
            if (size > 0 && size == lastSize) {
                if (++stable >= 3) break
            } else {
                stable = 0
                lastSize = size
            }
            try { Thread.sleep(40) } catch (_: InterruptedException) { return null }
        }
        if (!file.exists() || file.length() <= 0L) return null
        val probe = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, probe)
        if (probe.outHeight <= 0) return null
        // 只要 ~96 行的分辨率：按 2 的幂缩小，4K 帧也不会为这一次采样分配几十 MB。
        var sample = 1
        while (probe.outHeight / (sample * 2) >= CONTENT_ROWS) sample *= 2
        val options = BitmapFactory.Options().apply { inSampleSize = sample }
        val bitmap = BitmapFactory.decodeFile(file.absolutePath, options) ?: return null
        try {
            val width = bitmap.width
            val height = bitmap.height
            if (width <= 0 || height <= 0) return null
            val row = IntArray(width)
            fun rowHasContent(y: Int): Boolean {
                bitmap.getPixels(row, 0, width, 0, y, width, 1)
                for (x in 0 until width) {
                    val pixel = row[x]
                    if (Color.red(pixel) > CONTENT_ROW_LUMA || Color.green(pixel) > CONTENT_ROW_LUMA ||
                        Color.blue(pixel) > CONTENT_ROW_LUMA
                    ) return true
                }
                return false
            }
            var top = 0
            while (top < height && !rowHasContent(top)) top++
            var bottom = height
            while (bottom > top && !rowHasContent(bottom - 1)) bottom--
            if (top >= bottom) return null // 整帧全黑：这一帧不提供信息
            return Pair(top.toDouble() / height, bottom.toDouble() / height)
        } finally {
            bitmap.recycle()
        }
    }

    /**
     * 画面宽度。`width` 要等 VO 配置完才有值：7.5 GB 的 4K 片首帧解码慢，这段时间里它
     * 一直是 0，而前端的「进入播放页」判据要求 videoWidth 非零 —— 结果就是声音已经在放、
     * 画面还挂着「正在缓冲视频…」。按 `width → video-params/w → dwidth` 依次回退，
     * 后两个在解码器初始化后就有值，比 VO 早得多。
     */
    @JavascriptInterface
    fun videoWidth(): Int = firstPositive("width", "video-params/w", "dwidth")

    @JavascriptInterface
    fun videoHeight(): Int = firstPositive("height", "video-params/h", "dheight")

    private fun firstPositive(vararg keys: String): Int {
      val lib = view.lib ?: return 0
      for (key in keys) {
        val value = runCatching { lib.getPropertyInt(key) }.getOrNull() ?: 0
        if (value > 0) return value
      }
      return 0
    }

    @JavascriptInterface
    fun hwdec(): String = view.lib?.getPropertyString("hwdec-current") ?: ""

    @JavascriptInterface
    fun mediaTitle(): String = if (!trustedPage()) "" else view.lib?.getPropertyString("media-title") ?: ""

    /** Picture-path diagnostic: is the video output configured against our surface? */
    @JavascriptInterface
    fun debug(): String {
        if (!trustedPage()) return "blocked"
        val lib = view.lib ?: return "no-mpv"
        val vo = lib.getPropertyString("vo") ?: "-"
        val configured = lib.getPropertyString("vo-configured") ?: "-"
        val size = lib.getPropertyString("android-surface-size") ?: "-"
        val hw = lib.getPropertyString("hwdec-current") ?: "-"
        val dropped = lib.getPropertyInt("vo-drop-frame-count") ?: -1
        return "vo=" + vo + " configured=" + configured + " size=" + size +
            " hwdec=" + hw + " dropped=" + dropped +
            " surfaceCreates=" + view.surfaceCreates + " attaches=" + view.attaches +
            " attachValid=" + view.lastAttachValid
    }

    /**
     * mpv 原生统计快照，供真机排查丢帧 / 卡顿（前端 `__bplayerMpvStats()` / 统计浮层用）。
     *
     * 全部用 [getPropertyString] 读：mpv 的帧计数是 int64，走 [getPropertyInt] 可能拿不到
     * （返回 null —— `debug()` 里的 vo-drop-frame-count 因此一直是 -1）。数字交给前端按需
     * Number()；读不到的值给空串，前端显示成 "-"。
     */
    @JavascriptInterface
    fun stats(): String {
        if (!trustedPage()) return "{}"
        val lib = view.lib ?: return "{}"
        fun read(key: String): String =
            try { lib.getPropertyString(key) ?: "" } catch (_: Throwable) { "" }
        val keys = arrayOf(
            "vo-drop-frame-count", "decoder-frame-drop-count", "vo-delayed-frame-count",
            "mistimed-frame-count", "display-fps", "container-fps", "estimated-vf-fps",
            "video-bitrate", "audio-bitrate", "demuxer-cache-duration", "cache-speed",
            "paused-for-cache", "hwdec-current", "video-params/pixelformat",
            "video-params/w", "video-params/h", "time-pos", "duration", "file-size"
        )
        val sb = StringBuilder("{")
        for ((index, key) in keys.withIndex()) {
            if (index > 0) sb.append(',')
            val value = read(key)
            sb.append('"').append(key).append("\":\"")
                .append(value.replace("\\", "\\\\").replace("\"", "\\\""))
                .append('"')
        }
        sb.append('}')
        return sb.toString()
    }

    companion object {
        private val HEX_COLOR = Regex("^#[0-9a-fA-F]{6}$")
        /** 缩略图行数：行分辨率约 1%，够把烧录黑边量出来。 */
        private const val CONTENT_ROWS = 96
        /** 一行里最亮的通道值超过它才算有内容（烧录黑边是纯黑）。 */
        private const val CONTENT_ROW_LUMA = 30
    }
}
