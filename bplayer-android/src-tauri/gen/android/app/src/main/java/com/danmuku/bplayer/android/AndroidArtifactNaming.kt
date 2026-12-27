package com.danmuku.bplayer.android

// GENERATED FILE - DO NOT EDIT BY HAND.
// Source of truth: bplayer-android/scripts/android-artifact-naming.mjs
// Regenerate: cd bplayer-android && npm run android:naming
// `npm run check:android-naming` fails when this file drifts from the generator.
//
// Skeleton: <product>-v<version>-android-arm64.apk
// release -> Bplayer-v<version>-android-arm64.apk (latest.json "asset")
// debug   -> Bplayer-Debug-v<version>-android-arm64.apk (latest.json "debug")
// The debug channel is an independently named product, not a suffix on the release name.
// GitHub sorts the debug asset before the formal one; the skeleton stays fixed and
// release notes / README link the formal package explicitly.
internal object AndroidArtifactNaming {
  const val PLATFORM_TAG: String = "android"
  const val ARCH_TAG: String = "arm64"
  const val EXTENSION: String = "apk"
  const val RELEASE_PRODUCT: String = "Bplayer"
  const val DEBUG_PRODUCT: String = "Bplayer-Debug"
  const val RELEASE_MANIFEST_FIELD: String = "asset"
  const val DEBUG_MANIFEST_FIELD: String = "debug"

  /** Product name of the APK a build type ships and updates as. */
  fun product(debug: Boolean): String = if (debug) DEBUG_PRODUCT else RELEASE_PRODUCT

  /** latest.json object key read only by that build type. */
  fun manifestField(debug: Boolean): String = if (debug) DEBUG_MANIFEST_FIELD else RELEASE_MANIFEST_FIELD

  /** The only APK file name accepted for this build type and manifest version. */
  fun apkFileName(version: String, debug: Boolean): String =
    product(debug) + "-v" + version + "-" + PLATFORM_TAG + "-" + ARCH_TAG + "." + EXTENSION
}
