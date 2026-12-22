package com.danmuku.bplayer.android

import android.content.Context
import android.webkit.WebView
import org.json.JSONObject
import java.io.Closeable
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * Android 宿主胶水：按 TestHookPolicy 决定是否启动 TestControlServer，并把页面分发经
 * evaluateJavascript 投给 `window.__bplayerTest.dispatch`，等待页面通过 AndroidUI.testHookReply 回包。
 *
 * 禁止把页面回包当作代码执行：complete 只做 id 匹配、长度限制与 future.complete。
 */
internal class TestHookHost(
  @Suppress("unused") private val context: Context,
  private val webViewProvider: () -> WebView?,
  private val nativeState: () -> JSONObject
) : Closeable {
  private var server: TestControlServer? = null
  @Volatile private var closed = false
  private val pending = ConcurrentHashMap<String, CompletableFuture<String>>()

  val isActive: Boolean get() = !closed && server?.isRunning == true

  @Synchronized
  fun startIfAllowed(hooksBuilt: Boolean, token: String?, port: Int?): Boolean {
    if (closed) return false
    if (server?.isRunning == true) return true
    val config = TestHookPolicy.parseGating(hooksBuilt, token, port) ?: return false
    val created = TestControlServer(
      config.port,
      config.token,
      health = { TestHookPolicy.healthResult(BuildConfig.VERSION_NAME, buildKind()) },
      nativeState = nativeState,
      dispatch = { name, argsJson -> dispatch(name, argsJson) }
    )
    val started = runCatching { created.startServer() }.isSuccess
    if (!started) {
      // 端口占用/启动异常：静默不启用，不影响正常启动。
      runCatching { created.close() }
      server = null
      return false
    }
    server = created
    return true
  }

  private fun buildKind(): String = (if (BuildConfig.DEBUG) "debug " else "") + BuildConfig.BUILD_STAMP

  /**
   * 在页面执行一个动作并同步等待页面 promise settle。返回页面信封 JSON；
   * 超时或关闭返回 null（由 TestControlServer 映射为 504 ACTION_TIMEOUT）。
   */
  fun dispatch(name: String, argsJson: String): String? {
    if (closed || server?.isRunning != true) return TestHookPolicy.errorJson("NOT_READY", "测试口未启动")
    val webView = try { webViewProvider() } catch (_: Throwable) { null }
      ?: return TestHookPolicy.errorJson("NOT_READY", "WebView 尚未就绪")
    val id = UUID.randomUUID().toString()
    val future = CompletableFuture<String>()
    pending[id] = future
    if (closed) {
      pending.remove(id)
      return TestHookPolicy.errorJson("NOT_READY", "测试口正在关闭")
    }
    val idLiteral = JSONObject.quote(id)
    val nameLiteral = JSONObject.quote(name)
    val argsLiteral = JSONObject.quote(argsJson)
    val expression = "(function(){var f=window.__bplayerTest;if(!f||!f.dispatch){" +
      "window.AndroidUI&&window.AndroidUI.testHookReply($idLiteral,JSON.stringify({ok:false,error:{code:\"NOT_READY\",message:\"page test facade not loaded\"}}));return;}" +
      "f.dispatch($idLiteral,$nameLiteral,$argsLiteral);})()"
    val posted = try {
      webView.post {
        try {
          webView.evaluateJavascript(expression, null)
        } catch (_: Throwable) {
          complete(id, TestHookPolicy.errorJson("NOT_READY", "WebView 不可用"))
        }
      }
    } catch (_: Throwable) {
      false
    }
    if (!posted) {
      pending.remove(id)
      return TestHookPolicy.errorJson("NOT_READY", "WebView 尚未就绪")
    }
    return try {
      future.get(ACTION_TIMEOUT_SECONDS, TimeUnit.SECONDS)
    } catch (_: TimeoutException) {
      pending.remove(id)
      null
    } catch (_: InterruptedException) {
      pending.remove(id)
      Thread.currentThread().interrupt()
      null
    } catch (_: Throwable) {
      pending.remove(id)
      null
    }
  }

  /** 页面经 AndroidUI.testHookReply 回包：id 必须在挂起表里，payload 有上限。 */
  fun complete(id: String, payload: String): Boolean {
    val future = pending.remove(id) ?: return false
    if (payload.length > MAX_RESPONSE_CHARS) {
      future.complete(TestHookPolicy.errorJson("RESPONSE_TOO_LARGE", "页面响应超过上限"))
      return false
    }
    future.complete(payload)
    return true
  }

  @Synchronized
  override fun close() {
    if (closed) return
    closed = true
    val current = server
    server = null
    runCatching { current?.close() }
    val waiting = pending.values.toList()
    pending.clear()
    waiting.forEach { it.complete(null) }
  }

  private companion object {
    const val ACTION_TIMEOUT_SECONDS = 15L
    const val MAX_RESPONSE_CHARS = 262144
  }
}
