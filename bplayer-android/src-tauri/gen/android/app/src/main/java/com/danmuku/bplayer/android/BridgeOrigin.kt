package com.danmuku.bplayer.android

import android.net.Uri
import android.os.Looper
import android.webkit.WebView
import java.util.concurrent.Callable
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

/**
 * 校验调用页来源：只信任本应用页面 `http://tauri.localhost`。
 *
 * 关键坑：`WebView.url` 必须在 UI 线程读，而 `@JavascriptInterface` 方法跑在 JavaBridge 线程，
 * 直接读会抛 `Error invoking xxx: Java exception was raised during method invocation`（实测
 * `AndroidUI.buildKind()` 当场炸）。所以这里把读取投到 UI 线程并同步取回，一般几毫秒返回；
 * 不做缓存——缓存会让「导航到外部页之后的第一call」漏放，等于没防住。
 */
internal object BridgeOrigin {
  fun isTrusted(webView: WebView?): Boolean {
    if (webView == null) return false
    val task = FutureTask(Callable { webView.url })
    if (Looper.myLooper() == Looper.getMainLooper()) {
      task.run()
    } else if (!webView.post(task)) {
      return false
    }
    val url = try {
      task.get(500, TimeUnit.MILLISECONDS)
    } catch (_: Exception) {
      return false
    }
    val uri = try {
      Uri.parse(url ?: return false)
    } catch (_: Exception) {
      return false
    }
    return uri.scheme == "http" && uri.host == "tauri.localhost" && (uri.port == -1 || uri.port == 80)
  }
}
