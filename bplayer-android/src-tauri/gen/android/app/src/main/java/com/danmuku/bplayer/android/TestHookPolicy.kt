package com.danmuku.bplayer.android

import org.json.JSONObject
import java.security.MessageDigest

/**
 * 测试口（bplayer-test-hook v1）的纯策略层：启动门禁、令牌认证、路由/方法判定、错误码到 HTTP 状态映射。
 *
 * 这里刻意不 import 任何 android.* 类，JVM 单测可以直接跑；真正的 HTTP/WebView 粘合在
 * TestControlServer / TestHookHost。安全默认：未编译测试口、无令牌、令牌格式不对、端口越界一律不启动。
 */
internal data class TestHookConfig(val token: String, val port: Int)

internal object TestHookPolicy {
  val TokenRegex = Regex("^[0-9a-fA-F]{32,128}$")
  const val DEFAULT_PORT = 9333

  enum class RouteDecision { HEALTH, STATE, ACTION, NOT_FOUND, METHOD_NOT_ALLOWED }

  /** 页面门面 v1 支持的 9 个动作（内部 state 不暴露给 POST /v1/action）。 */
  val ActionNames = listOf("back", "loadVideo", "play", "pause", "seek", "next", "openLayer", "closeLayer", "click")

  private val tokenPattern = TokenRegex

  /**
   * 编译期（hooksBuilt = BuildConfig.TEST_HOOKS）与启动期参数的双层门禁。
   * 任一条件不满足返回 null：不启动监听、不改正常启动流程。
   */
  fun parseGating(hooksBuilt: Boolean, token: String?, port: Int?): TestHookConfig? {
    if (!hooksBuilt) return null
    if (token == null || !tokenPattern.matches(token)) return null
    val actualPort = port ?: DEFAULT_PORT
    if (actualPort !in 1024..65535) return null
    return TestHookConfig(token, actualPort)
  }

  /**
   * 令牌比较：双方先做 SHA-256 再 MessageDigest.isEqual。摘要等长，比较耗时不随令牌长度/前缀命中变化；
   * 令牌约定为十六进制（大小写不敏感）。
   */
  fun authorize(expectedToken: String, providedToken: String?): Boolean {
    if (providedToken == null) return false
    val digest = MessageDigest.getInstance("SHA-256")
    val expected = digest.digest(expectedToken.lowercase().toByteArray(Charsets.UTF_8))
    val provided = digest.digest(providedToken.lowercase().toByteArray(Charsets.UTF_8))
    return MessageDigest.isEqual(expected, provided)
  }

  fun route(method: String, path: String): RouteDecision {
    val verb = method.uppercase()
    return when (path) {
      "/v1/health" -> if (verb == "GET") RouteDecision.HEALTH else RouteDecision.METHOD_NOT_ALLOWED
      "/v1/state" -> if (verb == "GET") RouteDecision.STATE else RouteDecision.METHOD_NOT_ALLOWED
      "/v1/action" -> if (verb == "POST") RouteDecision.ACTION else RouteDecision.METHOD_NOT_ALLOWED
      else -> RouteDecision.NOT_FOUND
    }
  }

  fun allowedMethod(path: String): String? = when (path) {
    "/v1/health", "/v1/state" -> "GET"
    "/v1/action" -> "POST"
    else -> null
  }

  fun statusForError(code: String): Int = when (code) {
    "UNAUTHORIZED" -> 401
    "FORBIDDEN" -> 403
    "NOT_FOUND" -> 404
    "METHOD_NOT_ALLOWED" -> 405
    "BAD_REQUEST", "UNKNOWN_ACTION", "INVALID_ARGS", "UNKNOWN_LAYER" -> 400
    "PAYLOAD_TOO_LARGE" -> 413
    "BUSY", "NOT_INTERACTABLE", "PLAYER_NOT_READY" -> 409
    "NOT_READY" -> 503
    "ACTION_TIMEOUT" -> 504
    "TEST_MODE_DISABLED" -> 403
    else -> 500
  }

  fun errorJson(code: String, message: String): String =
    JSONObject().put("ok", false).put("error", JSONObject().put("code", code).put("message", message)).toString()

  fun okJson(result: JSONObject): String = JSONObject().put("ok", true).put("result", result).toString()

  fun healthResult(appVersion: String, buildKind: String): JSONObject = JSONObject()
    .put("service", "bplayer-test-hook")
    .put("apiVersion", 1)
    .put("appVersion", appVersion)
    .put("buildKind", buildKind)
}
