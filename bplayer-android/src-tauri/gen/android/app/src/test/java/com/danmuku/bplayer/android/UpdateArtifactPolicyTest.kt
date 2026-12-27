package com.danmuku.bplayer.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Locks the update-manifest contract with the canonical Android artifact naming:
 * - release builds read only `asset` and accept only Bplayer-v<ver>-android-arm64.apk;
 * - debug builds read only `debug` and accept only Bplayer-Debug-v<ver>-android-arm64.apk;
 * - name and download URL must match exactly (same product, version tag, platform, arch, extension).
 *
 * The names themselves are generated from scripts/android-artifact-naming.mjs; the Node check
 * `npm run check:android-naming` fails if the generated AndroidArtifactNaming drifts from it.
 */
class UpdateArtifactPolicyTest {
  private val version = "0.2.9"
  private val release = UpdateArtifactPolicy.expected(version, debug = false)
  private val debug = UpdateArtifactPolicy.expected(version, debug = true)
  private val releaseUrl =
    "https://github.com/tiny-andr/android-danmuku-video-player/releases/download/v0.2.9/Bplayer-v0.2.9-android-arm64.apk"
  private val debugUrl =
    "https://github.com/tiny-andr/android-danmuku-video-player/releases/download/v0.2.9/Bplayer-Debug-v0.2.9-android-arm64.apk"

  @Test
  fun releaseTrackUsesFormalProductAndAssetField() {
    assertEquals("asset", release.manifestField)
    assertEquals("Bplayer-v0.2.9-android-arm64.apk", release.name)
    assertEquals(releaseUrl, release.url)
  }

  @Test
  fun debugTrackUsesIndependentlyNamedProductAndDebugField() {
    assertEquals("debug", debug.manifestField)
    assertEquals("Bplayer-Debug-v0.2.9-android-arm64.apk", debug.name)
    assertEquals(debugUrl, debug.url)
  }

  @Test
  fun tracksNeverShareProductNameFieldOrUrl() {
    assertNotEquals(release.manifestField, debug.manifestField)
    assertNotEquals(release.name, debug.name)
    assertNotEquals(release.url, debug.url)
    assertFalse(UpdateArtifactPolicy.acceptsName(debug.name, release))
    assertFalse(UpdateArtifactPolicy.acceptsName(release.name, debug))
    assertFalse(UpdateArtifactPolicy.acceptsUrl(debug.url, release))
    assertFalse(UpdateArtifactPolicy.acceptsUrl(release.url, debug))
  }

  @Test
  fun githubAlphabeticalOrderPutsDebugFirstAndTheSkeletonStaysFixed() {
    // GitHub sorts assets by file name; "Bplayer-Debug-…" precedes "Bplayer-v…" because 'D' < 'v'.
    // That is expected: neither name reorders fields or appends a debug suffix after the version.
    assertTrue(debug.name < release.name)
    assertEquals("Bplayer", AndroidArtifactNaming.RELEASE_PRODUCT)
    assertEquals("Bplayer-Debug", AndroidArtifactNaming.DEBUG_PRODUCT)
    assertEquals("android", AndroidArtifactNaming.PLATFORM_TAG)
    assertEquals("arm64", AndroidArtifactNaming.ARCH_TAG)
    assertEquals("apk", AndroidArtifactNaming.EXTENSION)
  }

  @Test
  fun acceptsOnlyTheExactCanonicalName() {
    assertTrue(UpdateArtifactPolicy.acceptsName(release.name, release))
    assertTrue(UpdateArtifactPolicy.acceptsName(debug.name, debug))

    val rejectedForRelease = listOf(
      // 已发布的旧命名，带额外 debug 字段或缺少 v / 平台架构顺序
      "Bplayer-Android-0.2.9.apk",
      "Bplayer-Android-debug-0.2.9.apk",
      "Bplayer-v0.2.9-android-arm64-debug.apk",
      "Bplayer-v0.2.9-android-arm64-Debug.apk",
      "Bplayer-v0.2.9-android-arm64-release.apk",
      "Bplayer-v0.2.9-android-arm64.apk ",
      " Bplayer-v0.2.9-android-arm64.apk",
      "bplayer-v0.2.9-android-arm64.apk",
      // 版本/平台/架构写法不合规或与产物真实 ABI 不符
      "Bplayer-0.2.9-android-arm64.apk",
      "Bplayer-v0.2.9-Android-arm64.apk",
      "Bplayer-v0.2.9-android-arm64-v8a.apk",
      "Bplayer-v0.2.9-android-Arm64.apk",
      "Bplayer-v0.2.9-android-universal.apk",
      "Bplayer-v0.2.9-android-x86_64.apk",
      "Bplayer-v0.2.9-win-arm64.apk",
      "Bplayer-v0.2.9-android-arm64.aab",
      "Bplayer-v0.2.9-android-arm64.apk.sha256",
      "Bplayer-v0.2.10-android-arm64.apk",
      "Bplayer-v0.2.9.1-android-arm64.apk",
      "",
    )
    for (name in rejectedForRelease) {
      assertFalse("release must reject <$name>", UpdateArtifactPolicy.acceptsName(name, release))
    }

    val rejectedForDebug = listOf(
      release.name,
      "Bplayer-Android-debug-0.2.9.apk",
      "Bplayer-Android-debug-apk",
      "Bplayer-debug-v0.2.9-android-arm64.apk",
      "Bplayer-Debut-v0.2.9-android-arm64.apk",
      "Bplayer-Debug-0.2.9-android-arm64.apk",
      "Bplayer-Debug-v0.2.9-Android-arm64.apk",
      "Bplayer-Debug-v0.2.9-android-arm64-v8a.apk",
      "Bplayer-Debug-v0.2.9-android-universal.apk",
      "Bplayer-Debug-v0.2.9-android-x86_64.apk",
      "Bplayer-Debug-v0.2.9-android-arm64-debug.apk",
      "Bplayer-Debug-v0.2.9-android-arm64.apk ",
      "Bplayer-Debug-v0.2.8-android-arm64.apk",
      "Bplayer-Debug-v0.2.9-android-arm64.aab",
      "",
    )
    for (name in rejectedForDebug) {
      assertFalse("debug must reject <$name>", UpdateArtifactPolicy.acceptsName(name, debug))
    }
  }

  @Test
  fun acceptsOnlyTheMatchingRepositoryReleaseUrl() {
    assertTrue(UpdateArtifactPolicy.acceptsUrl(release.url, release))
    assertTrue(UpdateArtifactPolicy.acceptsUrl(debug.url, debug))

    val rejectedForRelease = listOf(
      "https://github.com/tiny-andr/android-danmuku-video-player/releases/download/v0.2.9/Bplayer-Android-0.2.9.apk",
      "https://github.com/tiny-andr/android-danmuku-video-player/releases/download/v0.2.9/Bplayer-Android-debug-0.2.9.apk",
      debug.url,
      releaseUrl.replace("/v0.2.9/", "/v0.2.8/"),
      releaseUrl.replace("/v0.2.9/", "/0.2.9/"),
      releaseUrl.replace("/v0.2.9/", "/latest/"),
      releaseUrl.replace("/v0.2.9/", "/v0.2.10/"),
      releaseUrl.replace("https://", "http://"),
      releaseUrl.replace("android-arm64.apk", "android-universal.apk"),
      releaseUrl.replace("android-arm64.apk", "android-arm64-v8a.apk"),
      "$releaseUrl?download=1",
      "$releaseUrl#fragment",
      "https://github.com/someone-else/android-danmuku-video-player/releases/download/v0.2.9/Bplayer-v0.2.9-android-arm64.apk",
      "https://ghfast.top/$releaseUrl",
      "",
    )
    for (url in rejectedForRelease) {
      assertFalse("release must reject <$url>", UpdateArtifactPolicy.acceptsUrl(url, release))
    }

    val rejectedForDebug = listOf(
      release.url,
      "https://github.com/tiny-andr/android-danmuku-video-player/releases/download/v0.2.9/Bplayer-Android-debug-0.2.9.apk",
      debugUrl.replace("/v0.2.9/", "/v0.2.8/"),
      debugUrl.replace("Bplayer-Debug-", "Bplayer-"),
      debugUrl.replace("https://", "http://"),
      "$debugUrl?download=1",
      "https://ghproxy.net/$debugUrl",
      "",
    )
    for (url in rejectedForDebug) {
      assertFalse("debug must reject <$url>", UpdateArtifactPolicy.acceptsUrl(url, debug))
    }
  }

  @Test
  fun artifactVersionIsBareThreePartSemver() {
    assertTrue(UpdateArtifactPolicy.acceptsVersion("0.2.9"))
    assertTrue(UpdateArtifactPolicy.acceptsVersion("12.34.56"))
    val rejected = listOf("", "v0.2.9", "0.2", "0.2.9.1", "0.2.9-debug", "0.2.9-beta", "0.2.x", " 0.2.9")
    for (candidate in rejected) {
      assertFalse("version must be rejected: <$candidate>", UpdateArtifactPolicy.acceptsVersion(candidate))
      var threw = false
      try {
        UpdateArtifactPolicy.expected(candidate, debug = false)
      } catch (_: IllegalArgumentException) {
        threw = true
      }
      assertTrue("expected() must refuse to derive a name for <$candidate>", threw)
    }
    assertEquals("Bplayer-v1.0.0-android-arm64.apk", UpdateArtifactPolicy.expected("1.0.0", debug = false).name)
    assertEquals("Bplayer-Debug-v1.0.0-android-arm64.apk", UpdateArtifactPolicy.expected("1.0.0", debug = true).name)
  }
}
