#!/usr/bin/env node
// Single source of truth for Android release artifact naming (release + debug).
//
// Fixed skeleton (packaging-installation-standards, all platforms):
//   <product>-v<version>-<platform>-<architecture>.<extension>
//
// This project ships two independently named products:
//   release -> Bplayer-v<version>-android-arm64.apk        (latest.json "asset")
//   debug   -> Bplayer-Debug-v<version>-android-arm64.apk  (latest.json "debug")
//
// Both APKs are arm64-only (abiFilters = arm64-v8a, and the built APK contains only
// lib/arm64-v8a), so the architecture tag is arm64 -- never universal or the raw ABI name.
//
// GitHub lists release assets alphabetically, so "Bplayer-Debug-..." comes before
// "Bplayer-v...". That order is a display detail, not a reason to move fields around or
// invent an extra "debug" field after the version: release notes / README link the formal
// package explicitly. UpdateChecker only accepts the exact canonical name of its own track
// ("asset" for release builds, "debug" for debug builds) and the matching download URL.
//
// scripts/stage-apk.mjs imports this module for dist file names and latest.json
// names/URLs. Kotlin cannot import JavaScript, so its copy of the constants and the format
// function is generated from here into AndroidArtifactNaming.kt: regenerate with
// `npm run android:naming`; `npm run check:android-naming` fails when the copy drifts.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ANDROID_PLATFORM_TAG = 'android';
export const ANDROID_ARCH_TAG = 'arm64';
export const ANDROID_EXTENSION = 'apk';
export const ANDROID_REPOSITORY = 'tiny-andr/android-danmuku-video-player';

/** Generated Kotlin twin, relative to bplayer-android/. */
export const KOTLIN_NAMING_RELATIVE_PATH =
  'src-tauri/gen/android/app/src/main/java/com/danmuku/bplayer/android/AndroidArtifactNaming.kt';

// Product names keep their own case and may only use letters/digits separated by "." or "-".
// Versions here are the bare x.y.z from the single version source; the "v" belongs to the
// file name only.
const PRODUCT_PATTERN = /^[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * The two distribution tracks. `manifestField` is the latest.json object key each build
 * type reads; it is a manifest schema key, not part of any file name. The debug channel is
 * an independently named product ("Bplayer-Debug"), which is why no debug suffix is needed
 * after the version.
 */
export const ANDROID_TRACKS = Object.freeze({
  release: Object.freeze({
    key: 'release',
    manifestField: 'asset',
    product: 'Bplayer',
    buildType: 'release',
    gradleApk: 'release/app-universal-release.apk',
  }),
  debug: Object.freeze({
    key: 'debug',
    manifestField: 'debug',
    product: 'Bplayer-Debug',
    buildType: 'debug',
    gradleApk: 'debug/app-universal-debug.apk',
  }),
});

/** Stable order used for staging and manifest fields: formal package first. */
export const ANDROID_TRACK_KEYS = Object.freeze(Object.keys(ANDROID_TRACKS));

export function assertAndroidProductName(product) {
  if (typeof product !== 'string' || !PRODUCT_PATTERN.test(product)) {
    throw new Error(`invalid Android product name for an artifact file: ${JSON.stringify(product)}`);
  }
  return product;
}

export function assertAndroidArtifactVersion(version) {
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    throw new Error(
      `invalid Android artifact version (expected MAJOR.MINOR.PATCH without a leading "v"): ${JSON.stringify(version)}`,
    );
  }
  return version;
}

export function androidTrack(track) {
  if (typeof track !== 'string' || !Object.hasOwn(ANDROID_TRACKS, track)) {
    throw new Error(`unknown Android artifact track: ${JSON.stringify(track)}`);
  }
  return ANDROID_TRACKS[track];
}

/** The only artifact file name for a product/version pair. */
export function androidApkName(product, version) {
  assertAndroidProductName(product);
  assertAndroidArtifactVersion(version);
  return `${product}-v${version}-${ANDROID_PLATFORM_TAG}-${ANDROID_ARCH_TAG}.${ANDROID_EXTENSION}`;
}

/** Canonical APK file name of a distribution track (release | debug). */
export function androidTrackApkName(track, version) {
  return androidApkName(androidTrack(track).product, version);
}

/** GitHub Release download URL for a canonical artifact name under tag v<version>. */
export function androidReleaseAssetUrl(version, name, repository = ANDROID_REPOSITORY) {
  assertAndroidArtifactVersion(version);
  return `https://github.com/${repository}/releases/download/v${version}/${name}`;
}

/** A latest.json track entry: name and URL both derive from the track's canonical name. */
export function androidManifestEntry(track, version, { size = 0, sha256 = '', repository = ANDROID_REPOSITORY } = {}) {
  const name = androidTrackApkName(track, version);
  return { name, size, sha256, url: androidReleaseAssetUrl(version, name, repository) };
}

function kotlinString(value) {
  return JSON.stringify(value);
}

/** Kotlin twin of the constants + androidApkName(); emitted verbatim to AndroidArtifactNaming.kt. */
export function renderAndroidArtifactNamingKotlin() {
  const release = ANDROID_TRACKS.release;
  const debug = ANDROID_TRACKS.debug;
  return (
    [
      'package com.danmuku.bplayer.android',
      '',
      '// GENERATED FILE - DO NOT EDIT BY HAND.',
      '// Source of truth: bplayer-android/scripts/android-artifact-naming.mjs',
      '// Regenerate: cd bplayer-android && npm run android:naming',
      '// `npm run check:android-naming` fails when this file drifts from the generator.',
      '//',
      `// Skeleton: <product>-v<version>-${ANDROID_PLATFORM_TAG}-${ANDROID_ARCH_TAG}.${ANDROID_EXTENSION}`,
      `// release -> ${release.product}-v<version>-${ANDROID_PLATFORM_TAG}-${ANDROID_ARCH_TAG}.${ANDROID_EXTENSION} (latest.json "${release.manifestField}")`,
      `// debug   -> ${debug.product}-v<version>-${ANDROID_PLATFORM_TAG}-${ANDROID_ARCH_TAG}.${ANDROID_EXTENSION} (latest.json "${debug.manifestField}")`,
      '// The debug channel is an independently named product, not a suffix on the release name.',
      '// GitHub sorts the debug asset before the formal one; the skeleton stays fixed and',
      '// release notes / README link the formal package explicitly.',
      'internal object AndroidArtifactNaming {',
      `  const val PLATFORM_TAG: String = ${kotlinString(ANDROID_PLATFORM_TAG)}`,
      `  const val ARCH_TAG: String = ${kotlinString(ANDROID_ARCH_TAG)}`,
      `  const val EXTENSION: String = ${kotlinString(ANDROID_EXTENSION)}`,
      `  const val RELEASE_PRODUCT: String = ${kotlinString(release.product)}`,
      `  const val DEBUG_PRODUCT: String = ${kotlinString(debug.product)}`,
      `  const val RELEASE_MANIFEST_FIELD: String = ${kotlinString(release.manifestField)}`,
      `  const val DEBUG_MANIFEST_FIELD: String = ${kotlinString(debug.manifestField)}`,
      '',
      '  /** Product name of the APK a build type ships and updates as. */',
      '  fun product(debug: Boolean): String = if (debug) DEBUG_PRODUCT else RELEASE_PRODUCT',
      '',
      '  /** latest.json object key read only by that build type. */',
      '  fun manifestField(debug: Boolean): String = if (debug) DEBUG_MANIFEST_FIELD else RELEASE_MANIFEST_FIELD',
      '',
      '  /** The only APK file name accepted for this build type and manifest version. */',
      '  fun apkFileName(version: String, debug: Boolean): String =',
      '    product(debug) + "-v" + version + "-" + PLATFORM_TAG + "-" + ARCH_TAG + "." + EXTENSION',
      '}',
      '',
    ].join('\n')
  );
}

function main(argv) {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(here, '..');
  const target = join(root, KOTLIN_NAMING_RELATIVE_PATH);
  if (argv.includes('--write-kotlin')) {
    const source = renderAndroidArtifactNamingKotlin();
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, source, 'utf8');
    console.log(`wrote ${target}`);
    return 0;
  }
  if (argv.includes('--check-kotlin')) {
    let current = '';
    try {
      current = readFileSync(target, 'utf8');
    } catch {
      console.error(`missing generated Kotlin naming file: ${target}`);
      return 1;
    }
    if (current !== renderAndroidArtifactNamingKotlin()) {
      console.error(`generated Kotlin naming file is stale: ${target}`);
      console.error('run "npm run android:naming" in bplayer-android and rebuild both APKs');
      return 1;
    }
    console.log('AndroidArtifactNaming.kt is in sync with android-artifact-naming.mjs');
    return 0;
  }
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const track of ANDROID_TRACK_KEYS) {
    console.log(`${track}\t${androidTrackApkName(track, version)}`);
  }
  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
