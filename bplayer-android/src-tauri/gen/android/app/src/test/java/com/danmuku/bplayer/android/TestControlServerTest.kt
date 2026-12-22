package com.danmuku.bplayer.android

import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class TestControlServerTest {
  private val token = "0123456789abcdef0123456789abcdef"

  private data class Reply(val status: Int, val headers: Map<String, String>, val body: String) {
    fun json(): JSONObject = JSONObject(JSONTokener(body))
    fun errorCode(): String = json().getJSONObject("error").getString("code")
  }

  private fun start(
    dispatch: (String, String) -> String?,
    health: () -> JSONObject = { TestHookPolicy.healthResult("0.2.9", "debug 1222-0210") },
    nativeState: () -> JSONObject = { JSONObject().put("foreground", true).put("playbackActive", false) }
  ): TestControlServer {
    val server = TestControlServer(0, token, health, nativeState, dispatch)
    server.startServer()
    return server
  }

  private fun raw(
    port: Int,
    method: String,
    path: String,
    headers: Map<String, String> = emptyMap(),
    body: ByteArray? = null,
    includeHost: Boolean = true
  ): Reply {
    Socket("127.0.0.1", port).use { socket ->
      socket.soTimeout = 8000
      val out = socket.getOutputStream()
      val all = LinkedHashMap<String, String>()
      if (includeHost) all["Host"] = "127.0.0.1:$port"
      all["Connection"] = "close"
      all.putAll(headers)
      val head = StringBuilder()
      head.append("$method $path HTTP/1.1\r\n")
      for ((key, value) in all) head.append("$key: $value\r\n")
      if (body != null) head.append("Content-Length: ${body.size}\r\n")
      head.append("\r\n")
      out.write(head.toString().toByteArray(Charsets.UTF_8))
      if (body != null) out.write(body)
      out.flush()
      val input = BufferedInputStream(socket.getInputStream())
      val bytes = ByteArrayOutputStream()
      val buffer = ByteArray(4096)
      while (true) {
        val n = try { input.read(buffer) } catch (_: IOException) { -1 }
        if (n < 0) break
        bytes.write(buffer, 0, n)
      }
      val raw = bytes.toString(Charsets.UTF_8.name())
      val split = raw.indexOf("\r\n\r\n")
      assertTrue("response has headers: ${raw.take(120)}", split >= 0)
      val lines = raw.substring(0, split).split("\r\n")
      val status = lines.first().split(" ")[1].toInt()
      val responseHeaders = lines.drop(1).associate {
        val at = it.indexOf(':')
        it.substring(0, at).trim().lowercase() to it.substring(at + 1).trim()
      }
      return Reply(status, responseHeaders, raw.substring(split + 4))
    }
  }

  private fun jsonBody(text: String): ByteArray = text.toByteArray(Charsets.UTF_8)

  @Test fun healthRequiresTokenAndReturnsVersion() {
    val server = start(dispatch = { _, _ -> null })
    try {
      val unauthorized = raw(server.listeningPort, "GET", "/v1/health")
      assertEquals(401, unauthorized.status)
      assertEquals("UNAUTHORIZED", unauthorized.errorCode())
      val ok = raw(server.listeningPort, "GET", "/v1/health", mapOf("X-BPlayer-Test-Token" to token))
      assertEquals(200, ok.status)
      assertEquals("application/json; charset=utf-8", ok.headers["content-type"])
      assertEquals("no-store", ok.headers["cache-control"])
      val json = ok.json()
      assertTrue(json.getBoolean("ok"))
      val result = json.getJSONObject("result")
      assertEquals("bplayer-test-hook", result.getString("service"))
      assertEquals(1, result.getInt("apiVersion"))
      assertEquals("0.2.9", result.getString("appVersion"))
      assertEquals("debug 1222-0210", result.getString("buildKind"))
    } finally {
      server.close()
    }
  }

  @Test fun rejectsWrongTokenWithoutLeakingEitherToken() {
    val server = start(dispatch = { _, _ -> null })
    try {
      val sameLength = "f".repeat(token.length)
      val differentLength = "abc123"
      val short = raw(server.listeningPort, "GET", "/v1/health", mapOf("X-BPlayer-Test-Token" to sameLength))
      val other = raw(server.listeningPort, "GET", "/v1/health", mapOf("X-BPlayer-Test-Token" to differentLength))
      assertEquals(401, short.status)
      assertEquals(401, other.status)
      assertEquals("UNAUTHORIZED", short.errorCode())
      assertEquals("UNAUTHORIZED", other.errorCode())
      assertFalse(short.body.contains(token))
      assertFalse(short.body.contains(sameLength))
      assertFalse(other.body.contains(token))
      assertFalse(other.body.contains(differentLength))
      assertFalse(short.body.contains("X-BPlayer-Test-Token"))
    } finally {
      server.close()
    }
  }

  @Test fun rejectsOriginHeaderAndForeignHost() {
    val server = start(dispatch = { _, _ -> null })
    try {
      val port = server.listeningPort
      val auth = mapOf("X-BPlayer-Test-Token" to token)
      val evilOrigin = raw(port, "GET", "/v1/health", auth + ("Origin" to "http://evil.example"))
      assertEquals(403, evilOrigin.status)
      assertEquals("FORBIDDEN", evilOrigin.errorCode())
      val ownOrigin = raw(port, "GET", "/v1/health", auth + ("Origin" to "http://tauri.localhost"))
      assertEquals(403, ownOrigin.status)
      assertEquals("FORBIDDEN", ownOrigin.errorCode())
      val noTokenOrigin = raw(port, "GET", "/v1/health", mapOf("Origin" to "null"))
      assertEquals(403, noTokenOrigin.status)
      val foreignHost = raw(port, "GET", "/v1/health", auth + ("Host" to "evil.example"))
      assertEquals(403, foreignHost.status)
      assertEquals("FORBIDDEN", foreignHost.errorCode())
      val localhostName = raw(port, "GET", "/v1/health", auth + ("Host" to "localhost:$port"))
      assertEquals(403, localhostName.status)
      val wrongPort = raw(port, "GET", "/v1/health", auth + ("Host" to "127.0.0.1:${port + 1}"))
      assertEquals(403, wrongPort.status)
    } finally {
      server.close()
    }
  }

  @Test fun dispatchesAuthorizedStateAndAction() {
    val calls = mutableListOf<Pair<String, String>>()
    val server = start(dispatch = { name, args ->
      synchronized(calls) { calls.add(name to args) }
      if (name == "state") JSONObject().put("ok", true).put("result", JSONObject().put("testMode", true).put("page", "/index.html")).toString()
      else JSONObject().put("ok", true).put("result", JSONObject().put("paused", true)).toString()
    })
    try {
      val port = server.listeningPort
      val auth = mapOf("X-BPlayer-Test-Token" to token)
      val state = raw(port, "GET", "/v1/state", auth)
      assertEquals(200, state.status)
      val stateJson = state.json()
      assertTrue(stateJson.getBoolean("ok"))
      val stateResult = stateJson.getJSONObject("result")
      assertEquals(1, stateResult.getInt("apiVersion"))
      assertTrue(stateResult.getJSONObject("native").getBoolean("foreground"))
      assertFalse(stateResult.getJSONObject("native").getBoolean("playbackActive"))
      assertTrue(stateResult.getJSONObject("page").getBoolean("testMode"))

      val action = raw(port, "POST", "/v1/action", auth + ("Content-Type" to "application/json"), jsonBody("{\"name\":\"pause\",\"args\":{}}"))
      assertEquals(200, action.status)
      val actionJson = action.json()
      assertTrue(actionJson.getBoolean("ok"))
      assertTrue(actionJson.getJSONObject("result").getBoolean("paused"))
      assertEquals(listOf("state" to "{}", "pause" to "{}"), calls)
    } finally {
      server.close()
    }
  }

  @Test fun mapsPageErrorCodesToHttpStatus() {
    val payloads = mapOf(
      "back" to TestHookPolicy.errorJson("NOT_FOUND", "missing"),
      "pause" to TestHookPolicy.errorJson("NOT_INTERACTABLE", "blocked"),
      "play" to TestHookPolicy.errorJson("UNKNOWN_ACTION", "unknown"),
      "seek" to TestHookPolicy.errorJson("INTERNAL", "boom"),
      "next" to null
    )
    val server = start(dispatch = { name, _ -> payloads[name] })
    try {
      val port = server.listeningPort
      val auth = mapOf("X-BPlayer-Test-Token" to token)
      fun call(name: String): Reply = raw(port, "POST", "/v1/action", auth, jsonBody("{\"name\":\"$name\",\"args\":{}}"))
      val notFound = call("back")
      assertEquals(404, notFound.status); assertEquals("NOT_FOUND", notFound.errorCode())
      val notInteractable = call("pause")
      assertEquals(409, notInteractable.status); assertEquals("NOT_INTERACTABLE", notInteractable.errorCode())
      val unknown = call("play")
      assertEquals(400, unknown.status); assertEquals("UNKNOWN_ACTION", unknown.errorCode())
      val internal = call("seek")
      assertEquals(500, internal.status); assertEquals("INTERNAL", internal.errorCode())
      val timeout = call("next")
      assertEquals(504, timeout.status); assertEquals("ACTION_TIMEOUT", timeout.errorCode())
      assertFalse(timeout.body.contains("Exception"))
    } finally {
      server.close()
    }
  }

  @Test fun rejectsMalformedAndOversizedJson() {
    val calls = AtomicInteger()
    val server = start(dispatch = { _, _ -> calls.incrementAndGet(); JSONObject().put("ok", true).put("result", JSONObject()).toString() })
    try {
      val port = server.listeningPort
      val auth = mapOf("X-BPlayer-Test-Token" to token)
      fun post(body: ByteArray): Reply = raw(port, "POST", "/v1/action", auth + ("Content-Type" to "application/json"), body)
      val cases = listOf(
        "not-json",
        "[]",
        "{}",
        "{\"args\":{}}",
        "{\"name\":123,\"args\":{}}",
        "{\"name\":\"eval\",\"args\":{}}",
        "{\"name\":\"pause\",\"args\":{},\"extra\":1}",
        "{\"name\":\"pause\",\"args\":\"oops\"}",
        "{\"name\":\"pause\",\"args\":[]}"
      )
      for (text in cases) {
        val reply = post(jsonBody(text))
        assertEquals("body=$text", 400, reply.status)
        assertEquals("body=$text", "BAD_REQUEST", reply.errorCode())
      }
      assertEquals(0, calls.get())
      val huge = ByteArray(65537) { ' '.code.toByte() }
      val tooLarge = post(huge)
      assertEquals(413, tooLarge.status)
      assertEquals("PAYLOAD_TOO_LARGE", tooLarge.errorCode())
      assertEquals(0, calls.get())
      val noLength = raw(port, "POST", "/v1/action", auth)
      assertEquals(400, noLength.status)
      assertEquals("BAD_REQUEST", noLength.errorCode())
      assertEquals(0, calls.get())
    } finally {
      server.close()
    }
  }

  @Test fun unknownRouteAndMethodReturnExplicitErrors() {
    val server = start(dispatch = { name, _ -> JSONObject().put("ok", true).put("result", JSONObject().put("name", name)).toString() })
    try {
      val port = server.listeningPort
      val auth = mapOf("X-BPlayer-Test-Token" to token)
      val unknown = raw(port, "GET", "/v1/nope", auth)
      assertEquals(404, unknown.status); assertEquals("NOT_FOUND", unknown.errorCode())
      val unknownNoToken = raw(port, "GET", "/v1/nope")
      assertEquals(401, unknownNoToken.status); assertEquals("UNAUTHORIZED", unknownNoToken.errorCode())
      val getAction = raw(port, "GET", "/v1/action", auth)
      assertEquals(405, getAction.status); assertEquals("METHOD_NOT_ALLOWED", getAction.errorCode())
      assertEquals("POST", getAction.headers["allow"])
      val postHealth = raw(port, "POST", "/v1/health", auth, jsonBody("{}"))
      assertEquals(405, postHealth.status); assertEquals("METHOD_NOT_ALLOWED", postHealth.errorCode())
      assertEquals("GET", postHealth.headers["allow"])
      val postState = raw(port, "POST", "/v1/state", auth, jsonBody("{}"))
      assertEquals(405, postState.status)
      assertEquals("GET", postState.headers["allow"])
    } finally {
      server.close()
    }
  }

  @Test fun serializesConcurrentDispatches() {
    val current = AtomicInteger()
    val maxConcurrent = AtomicInteger()
    val server = start(dispatch = { _, _ ->
      val now = current.incrementAndGet()
      maxConcurrent.accumulateAndGet(now) { a, b -> maxOf(a, b) }
      try {
        Thread.sleep(80)
        JSONObject().put("ok", true).put("result", JSONObject().put("paused", true)).toString()
      } finally {
        current.decrementAndGet()
      }
    })
    try {
      val port = server.listeningPort
      val auth = mapOf("X-BPlayer-Test-Token" to token)
      val threads = 4
      val ready = CountDownLatch(threads)
      val go = CountDownLatch(1)
      val statuses = java.util.Collections.synchronizedList(mutableListOf<Int>())
      val executor = Executors.newFixedThreadPool(threads)
      repeat(threads) {
        executor.submit {
          ready.countDown()
          go.await(5, TimeUnit.SECONDS)
          val reply = raw(port, "POST", "/v1/action", auth, jsonBody("{\"name\":\"pause\",\"args\":{}}"))
          statuses.add(reply.status)
        }
      }
      assertTrue(ready.await(5, TimeUnit.SECONDS))
      go.countDown()
      executor.shutdown()
      assertTrue(executor.awaitTermination(15, TimeUnit.SECONDS))
      assertEquals(listOf(200, 200, 200, 200), statuses.sorted())
      assertEquals(1, maxConcurrent.get())
    } finally {
      server.close()
    }
  }

  @Test fun failedBindIsReportedAsException() {
    val first = start(dispatch = { _, _ -> null })
    try {
      val second = TestControlServer(first.listeningPort, token, { JSONObject() }, { JSONObject() }) { _, _ -> null }
      assertThrows(IOException::class.java) { second.startServer() }
      assertFalse(second.isRunning)
    } finally {
      first.close()
    }
    assertFalse(first.isRunning)
  }

  @Test fun closesAndRefusesConnections() {
    val server = start(dispatch = { _, _ -> null })
    val port = server.listeningPort
    assertTrue(server.isRunning)
    server.close()
    assertFalse(server.isRunning)
    assertThrows(IOException::class.java) {
      Socket("127.0.0.1", port).use { socket ->
        socket.soTimeout = 1000
        socket.getOutputStream().write("GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n".toByteArray())
        socket.getOutputStream().flush()
        socket.getInputStream().read()
      }
    }
  }
}
