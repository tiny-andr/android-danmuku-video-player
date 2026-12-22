package com.danmuku.bplayer.android

import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TestHookPolicyTest {
  private val validToken = "0123456789abcdef0123456789abcdef"

  @Test fun parseGatingRequiresHooksBuilt() {
    assertNull(TestHookPolicy.parseGating(false, validToken, 9333))
    val config = TestHookPolicy.parseGating(true, validToken, 9333)
    assertNotNull(config)
    assertEquals(validToken, config!!.token)
    assertEquals(9333, config.port)
  }

  @Test fun parseGatingRejectsMalformedTokens() {
    listOf(null, "", "abc", "0".repeat(31), "g".repeat(32), "0".repeat(129), "0".repeat(32) + " ").forEach { token ->
      assertNull("token should be rejected: $token", TestHookPolicy.parseGating(true, token, 9333))
    }
    assertNotNull(TestHookPolicy.parseGating(true, "0".repeat(32), 9333))
    assertNotNull(TestHookPolicy.parseGating(true, "a".repeat(128), 9333))
    assertNotNull(TestHookPolicy.parseGating(true, "ABCDEF0123456789abcdef0123456789", 9333))
  }

  @Test fun parseGatingDefaultsAndValidatesPort() {
    assertEquals(9333, TestHookPolicy.parseGating(true, validToken, null)!!.port)
    assertNull(TestHookPolicy.parseGating(true, validToken, 1023))
    assertNull(TestHookPolicy.parseGating(true, validToken, 65536))
    assertNull(TestHookPolicy.parseGating(true, validToken, -1))
    assertEquals(1024, TestHookPolicy.parseGating(true, validToken, 1024)!!.port)
    assertEquals(9333, TestHookPolicy.parseGating(true, validToken, 9333)!!.port)
    assertEquals(65535, TestHookPolicy.parseGating(true, validToken, 65535)!!.port)
  }

  @Test fun authorizeComparesTokensInConstantLengthForm() {
    assertTrue(TestHookPolicy.authorize(validToken, validToken))
    assertTrue(TestHookPolicy.authorize(validToken.uppercase(), validToken))
    assertFalse(TestHookPolicy.authorize(validToken, null))
    assertFalse(TestHookPolicy.authorize(validToken, ""))
    assertFalse(TestHookPolicy.authorize(validToken, "f".repeat(32)))
    assertFalse(TestHookPolicy.authorize(validToken, "0".repeat(31)))
    assertFalse(TestHookPolicy.authorize(validToken, "0".repeat(33)))
    assertFalse(TestHookPolicy.authorize(validToken, validToken + "0"))
    assertFalse(TestHookPolicy.authorize(validToken, validToken.uppercase() + "x"))
  }

  @Test fun routesKnownPathsAndMethods() {
    assertEquals(TestHookPolicy.RouteDecision.HEALTH, TestHookPolicy.route("GET", "/v1/health"))
    assertEquals(TestHookPolicy.RouteDecision.STATE, TestHookPolicy.route("GET", "/v1/state"))
    assertEquals(TestHookPolicy.RouteDecision.ACTION, TestHookPolicy.route("POST", "/v1/action"))
    assertEquals(TestHookPolicy.RouteDecision.METHOD_NOT_ALLOWED, TestHookPolicy.route("GET", "/v1/action"))
    assertEquals(TestHookPolicy.RouteDecision.METHOD_NOT_ALLOWED, TestHookPolicy.route("POST", "/v1/health"))
    assertEquals(TestHookPolicy.RouteDecision.METHOD_NOT_ALLOWED, TestHookPolicy.route("POST", "/v1/state"))
    assertEquals(TestHookPolicy.RouteDecision.METHOD_NOT_ALLOWED, TestHookPolicy.route("PUT", "/v1/state"))
    assertEquals(TestHookPolicy.RouteDecision.NOT_FOUND, TestHookPolicy.route("GET", "/v1/nope"))
    assertEquals(TestHookPolicy.RouteDecision.NOT_FOUND, TestHookPolicy.route("GET", "/v1/health/"))
    assertEquals(TestHookPolicy.RouteDecision.NOT_FOUND, TestHookPolicy.route("GET", "/"))
    assertEquals(TestHookPolicy.RouteDecision.NOT_FOUND, TestHookPolicy.route("GET", "/v1/health?x=1"))
  }

  @Test fun mapsErrorCodesToHttpStatus() {
    assertEquals(401, TestHookPolicy.statusForError("UNAUTHORIZED"))
    assertEquals(403, TestHookPolicy.statusForError("FORBIDDEN"))
    assertEquals(404, TestHookPolicy.statusForError("NOT_FOUND"))
    assertEquals(405, TestHookPolicy.statusForError("METHOD_NOT_ALLOWED"))
    assertEquals(400, TestHookPolicy.statusForError("BAD_REQUEST"))
    assertEquals(413, TestHookPolicy.statusForError("PAYLOAD_TOO_LARGE"))
    assertEquals(409, TestHookPolicy.statusForError("BUSY"))
    assertEquals(503, TestHookPolicy.statusForError("NOT_READY"))
    assertEquals(504, TestHookPolicy.statusForError("ACTION_TIMEOUT"))
    assertEquals(400, TestHookPolicy.statusForError("UNKNOWN_ACTION"))
    assertEquals(400, TestHookPolicy.statusForError("INVALID_ARGS"))
    assertEquals(400, TestHookPolicy.statusForError("UNKNOWN_LAYER"))
    assertEquals(409, TestHookPolicy.statusForError("NOT_INTERACTABLE"))
    assertEquals(409, TestHookPolicy.statusForError("PLAYER_NOT_READY"))
    assertEquals(403, TestHookPolicy.statusForError("TEST_MODE_DISABLED"))
    assertEquals(500, TestHookPolicy.statusForError("INTERNAL"))
    assertEquals(500, TestHookPolicy.statusForError("RESPONSE_TOO_LARGE"))
    assertEquals(500, TestHookPolicy.statusForError("SOMETHING_ELSE"))
  }

  @Test fun errorEnvelopeIsStructuredAndDoesNotEchoToken() {
    val json = TestHookPolicy.errorJson("UNAUTHORIZED", "缺少或错误的测试令牌")
    val parsed = JSONObject(JSONTokener(json))
    assertFalse(parsed.getBoolean("ok"))
    val error = parsed.getJSONObject("error")
    assertEquals("UNAUTHORIZED", error.getString("code"))
    assertEquals("缺少或错误的测试令牌", error.getString("message"))
    assertFalse(json.contains(validToken))
    assertFalse(json.contains("\"token\""))
    val escaped = JSONObject(JSONTokener(TestHookPolicy.errorJson("BAD_REQUEST", "bad \"quote\"\nline")))
    assertEquals("bad \"quote\"\nline", escaped.getJSONObject("error").getString("message"))
  }

  @Test fun healthEnvelopeIsWrappedWithVersion() {
    val result = TestHookPolicy.healthResult("0.2.9", "debug 1222-0210")
    assertEquals("bplayer-test-hook", result.getString("service"))
    assertEquals(1, result.getInt("apiVersion"))
    assertEquals("0.2.9", result.getString("appVersion"))
    assertEquals("debug 1222-0210", result.getString("buildKind"))
    val parsed = JSONObject(JSONTokener(TestHookPolicy.okJson(result)))
    assertTrue(parsed.getBoolean("ok"))
    assertEquals(1, parsed.getJSONObject("result").getInt("apiVersion"))
  }
}

