package com.danmuku.bplayer.android

import fi.iki.elonen.NanoHTTPD
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

/**
 * 本地回环测试控制面（bplayer-test-hook v1）。
 *
 * 只做鉴权、路由、JSON 信封与串行化，不含任何产品业务逻辑：动作经 [dispatch] 交给页面门面执行。
 * 仅监听 127.0.0.1；Host/Origin/令牌任一不对即拒绝；所有页面分发共用一把锁串行执行。
 * 这里不 import android.*，JVM 单测可以真实起回环 HTTP 黑盒验证。
 */
internal class TestControlServer(
  port: Int,
  private val token: String,
  private val health: () -> JSONObject,
  private val nativeState: () -> JSONObject,
  private val dispatch: (name: String, argsJson: String) -> String?
) : NanoHTTPD("127.0.0.1", port) {
  private val dispatchLock = ReentrantLock()

  fun startServer() {
    start(SOCKET_READ_TIMEOUT, true)
  }

  fun close() {
    stop()
  }

  val isRunning: Boolean get() = isAlive

  override fun useGzipWhenAccepted(response: Response): Boolean = false

  override fun serve(session: IHTTPSession): Response {
    return try {
      handle(session)
    } catch (_: Throwable) {
      // 兜底：不输出堆栈、不回显请求体，避免把内部细节或令牌带进响应。
      error("INTERNAL", "服务器内部错误")
    }
  }

  private fun handle(session: IHTTPSession): Response {
    // 1) Host / Origin：任何 Origin 头都拒绝（防浏览器/WebView 跨站打回环）。
    val host = session.headers["host"]
    if (session.headers.containsKey("origin") || host != "127.0.0.1:$listeningPort") {
      return error("FORBIDDEN", "不允许的请求来源")
    }
    // 2) 令牌：未知路由无令牌也先 401。
    val provided = session.headers["x-bplayer-test-token"]
    if (!TestHookPolicy.authorize(token, provided)) {
      return error("UNAUTHORIZED", "缺少或错误的测试令牌")
    }
    // 3) 路由与 4) 方法。
    val method = session.method?.name ?: ""
    val path = session.uri ?: ""
    return when (TestHookPolicy.route(method, path)) {
      TestHookPolicy.RouteDecision.NOT_FOUND -> error("NOT_FOUND", "未知的测试端点")
      TestHookPolicy.RouteDecision.METHOD_NOT_ALLOWED -> {
        val response = error("METHOD_NOT_ALLOWED", "请求方法不允许")
        TestHookPolicy.allowedMethod(path)?.let { response.addHeader("Allow", it) }
        response
      }
      TestHookPolicy.RouteDecision.HEALTH -> healthResponse()
      TestHookPolicy.RouteDecision.STATE -> stateResponse()
      TestHookPolicy.RouteDecision.ACTION -> actionResponse(session)
    }
  }

  private fun healthResponse(): Response {
    val result = try {
      health()
    } catch (_: Throwable) {
      return error("INTERNAL", "健康信息不可用")
    }
    return respond(200, TestHookPolicy.okJson(result))
  }

  private fun stateResponse(): Response = withDispatch("state", "{}") { inner ->
    val envelope = parseEnvelope(inner) ?: return@withDispatch error("INTERNAL", "页面返回了无效响应")
    if (!envelope.optBoolean("ok", false)) return@withDispatch envelopeError(envelope)
    val page = envelope.optJSONObject("result") ?: JSONObject()
    val result = JSONObject()
      .put("apiVersion", 1)
      .put("native", nativeState())
      .put("page", page)
    respond(200, TestHookPolicy.okJson(result))
  }

  private fun actionResponse(session: IHTTPSession): Response {
    val length = parseContentLength(session.headers["content-length"])
      ?: return error("BAD_REQUEST", "缺少或非法的 Content-Length")
    if (length > MAX_BODY_BYTES) return error("PAYLOAD_TOO_LARGE", "请求体超过上限")
    val bytes = readExactly(session.inputStream, length.toInt())
      ?: return error("BAD_REQUEST", "请求体不完整")
    val body = bytes.toString(Charsets.UTF_8)
    val parsed = try {
      JSONTokener(body).nextValue()
    } catch (_: Throwable) {
      return error("BAD_REQUEST", "请求体不是合法 JSON")
    }
    if (parsed !is JSONObject) return error("BAD_REQUEST", "请求体必须是 JSON 对象")
    val keys = parsed.keys()
    while (keys.hasNext()) {
      val key = keys.next()
      if (key != "name" && key != "args") return error("BAD_REQUEST", "请求体包含未知字段")
    }
    val nameValue = parsed.opt("name")
    if (nameValue !is String) return error("BAD_REQUEST", "缺少动作名 name")
    if (nameValue !in TestHookPolicy.ActionNames) return error("BAD_REQUEST", "未知动作")
    val argsValue = parsed.opt("args")
    val argsJson = when (argsValue) {
      null, JSONObject.NULL -> "{}"
      is JSONObject -> argsValue.toString()
      else -> return error("BAD_REQUEST", "args 必须是 JSON 对象")
    }
    return withDispatch(nameValue, argsJson) { inner ->
      val envelope = parseEnvelope(inner) ?: return@withDispatch error("INTERNAL", "页面返回了无效响应")
      if (!envelope.optBoolean("ok", false)) return@withDispatch envelopeError(envelope)
      respond(200, envelope.toString())
    }
  }

  /** 所有页面分发走同一把锁；拿不到锁 20 s 后返回 409 BUSY，dispatch 返回 null 视为超时。 */
  private fun withDispatch(name: String, argsJson: String, handler: (String) -> Response): Response {
    var locked = false
    try {
      locked = dispatchLock.tryLock(LOCK_WAIT_SECONDS, TimeUnit.SECONDS)
      if (!locked) return error("BUSY", "测试口正在处理其他动作")
      val inner = try {
        dispatch(name, argsJson)
      } catch (_: Throwable) {
        return error("INTERNAL", "页面动作执行失败")
      }
      if (inner == null) return error("ACTION_TIMEOUT", "页面动作超时")
      return handler(inner)
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
      return error("INTERNAL", "服务器内部错误")
    } finally {
      if (locked) dispatchLock.unlock()
    }
  }

  private fun parseEnvelope(text: String): JSONObject? = try {
    JSONTokener(text).nextValue() as? JSONObject
  } catch (_: Throwable) {
    null
  }

  private fun envelopeError(envelope: JSONObject): Response {
    val err = envelope.optJSONObject("error")
    val code = err?.optString("code")?.takeIf { it.isNotEmpty() } ?: "INTERNAL"
    val message = err?.optString("message")?.takeIf { it.isNotEmpty() } ?: "页面动作失败"
    val status = TestHookPolicy.statusForError(code)
    return respond(status, TestHookPolicy.errorJson(code, message))
  }

  private fun parseContentLength(header: String?): Long? {
    val raw = header?.trim() ?: return null
    if (!raw.matches(Regex("[0-9]{1,18}"))) return null
    return raw.toLongOrNull()
  }

  private fun readExactly(input: InputStream, length: Int): ByteArray? {
    val out = ByteArrayOutputStream(length)
    val buffer = ByteArray(4096)
    var remaining = length
    while (remaining > 0) {
      val count = try {
        input.read(buffer, 0, minOf(buffer.size, remaining))
      } catch (_: IOException) {
        return null
      }
      if (count <= 0) return null
      out.write(buffer, 0, count)
      remaining -= count
    }
    return out.toByteArray()
  }

  private fun error(code: String, message: String): Response =
    respond(TestHookPolicy.statusForError(code), TestHookPolicy.errorJson(code, message))

  private fun respond(status: Int, json: String): Response {
    val response = newFixedLengthResponse(Status(status), MIME_JSON, json)
    response.addHeader("Cache-Control", "no-store")
    response.addHeader("X-Content-Type-Options", "nosniff")
    return response
  }

  private class Status(private val code: Int) : Response.IStatus {
    // NanoHTTPD 的状态行直接拼 getDescription()（枚举的 description 自带 "401 Unauthorized"），
    // 自定义 IStatus 也必须把数字状态码带上，否则会写出 "HTTP/1.1 Unauthorized"。
    override fun getDescription(): String = "$code " + when (code) {
      200 -> "OK"
      400 -> "Bad Request"
      401 -> "Unauthorized"
      403 -> "Forbidden"
      404 -> "Not Found"
      405 -> "Method Not Allowed"
      409 -> "Conflict"
      413 -> "Payload Too Large"
      500 -> "Internal Server Error"
      503 -> "Service Unavailable"
      504 -> "Gateway Timeout"
      else -> "Error"
    }

    override fun getRequestStatus(): Int = code
  }

  private companion object {
    const val MIME_JSON = "application/json; charset=utf-8"
    const val MAX_BODY_BYTES = 65536L
    const val LOCK_WAIT_SECONDS = 20L
  }
}
