package com.danmuku.bplayer.android

/**
 * Pure policy for the static update manifest (`latest.json`):
 * - which object key each build type reads (release -> `asset`, debug -> `debug`, never cross-track);
 * - which artifact file name that track must carry for the manifest version;
 * - which download URL points at exactly that file under tag `v<version>`.
 *
 * Names and the manifest keys come from [AndroidArtifactNaming], the generated twin of
 * `scripts/android-artifact-naming.mjs`; the download URL layout matches
 * `androidReleaseAssetUrl` in that module. No Android imports here, so the JVM unit test
 * (`UpdateArtifactPolicyTest`) locks the contract without a device.
 */
internal object UpdateArtifactPolicy {
  private const val REPOSITORY = "tiny-andr/android-danmuku-video-player"
  private val ARTIFACT_VERSION_PATTERN = Regex("^\\d+\\.\\d+\\.\\d+$")

  /** What the build type must find in the manifest for [version]; [manifestField] is the JSON object key. */
  data class Expected(val manifestField: String, val name: String, val url: String)

  /** Artifact names only carry a bare MAJOR.MINOR.PATCH version; the file-name "v" is added here. */
  fun acceptsVersion(version: String): Boolean = ARTIFACT_VERSION_PATTERN.matches(version)

  fun expected(version: String, debug: Boolean): Expected {
    require(acceptsVersion(version)) { "artifact version must be MAJOR.MINOR.PATCH without a leading v: $version" }
    val name = AndroidArtifactNaming.apkFileName(version, debug)
    return Expected(
      manifestField = AndroidArtifactNaming.manifestField(debug),
      name = name,
      url = "https://github.com/$REPOSITORY/releases/download/v$version/$name",
    )
  }

  /** The manifest `name` must be exactly the canonical file name of this track: no aliases, no padding. */
  fun acceptsName(candidate: String, expected: Expected): Boolean = candidate == expected.name

  /** The manifest `url` must be exactly the repository Release URL for that same file and version tag. */
  fun acceptsUrl(candidate: String, expected: Expected): Boolean = candidate == expected.url
}
