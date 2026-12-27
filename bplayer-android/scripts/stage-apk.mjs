#!/usr/bin/env node
// Stage built APKs into a stable, versioned layout under <project>/dist/ and
// write the static update manifest (latest.json) consumed by UpdateChecker.
//
// Gradle writes app-universal-{debug,release}.apk into a deep build/ tree with
// fixed names and no version, so the file that actually gets published leaves no
// trace locally. This copies each one to its canonical release name, then hashes
// both files and records them in latest.json. The release upload reads the APKs
// and latest.json from dist/.
//
// Every published name comes from scripts/android-artifact-naming.mjs (the single
// naming source shared with the generated Kotlin AndroidArtifactNaming):
//   release (latest.json "asset") -> Bplayer-v<version>-android-arm64.apk
//   debug   (latest.json "debug") -> Bplayer-Debug-v<version>-android-arm64.apk
// The debug channel is an independently named product, not a suffix after the
// version. GitHub lists "Bplayer-Debug-..." before "Bplayer-v..." alphabetically;
// that is expected, and release notes link the formal package explicitly.
//
// Manifest shape: { version, notes, publishedAt, asset: {name,size,sha256,url}, debug: {...} }
// notes comes from BPLAYER_RELEASE_NOTES (empty when unset).

import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANDROID_REPOSITORY,
  ANDROID_TRACKS,
  ANDROID_TRACK_KEYS,
  androidManifestEntry,
  androidTrackApkName,
} from './android-artifact-naming.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const outputRoot = join(root, 'src-tauri/gen/android/app/build/outputs/apk/universal');
const dist = join(root, 'dist');

const artifacts = ANDROID_TRACK_KEYS.map((key) => {
  const track = ANDROID_TRACKS[key];
  return {
    label: track.key,
    manifestField: track.manifestField,
    from: join(outputRoot, track.gradleApk),
    to: androidTrackApkName(track.key, version),
  };
});

mkdirSync(dist, { recursive: true });

const missing = [];
for (const artifact of artifacts) {
  if (!existsSync(artifact.from)) {
    missing.push(artifact);
    continue;
  }
  const target = join(dist, artifact.to);
  copyFileSync(artifact.from, target);
  const megabytes = (statSync(target).size / (1024 * 1024)).toFixed(1);
  console.log(`${artifact.to}  ${megabytes} MB`);
}

if (missing.length > 0) {
  console.error('');
  for (const artifact of missing) {
    console.error(`missing ${artifact.label} build: ${artifact.from}`);
  }
  console.error('run the build for that variant first, or use "npm run android:dist"');
  process.exit(1);
}

console.log(`\nstaged into ${dist}`);

function sha256File(path) {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead;
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function manifestEntry(artifact) {
  const path = join(dist, artifact.to);
  const entry = androidManifestEntry(artifact.label, version, {
    repository: ANDROID_REPOSITORY,
    size: statSync(path).size,
    sha256: sha256File(path),
  });
  if (entry.name !== artifact.to) {
    throw new Error(`manifest name ${entry.name} does not match staged file ${artifact.to}`);
  }
  return entry;
}

const byLabel = Object.fromEntries(artifacts.map((artifact) => [artifact.label, artifact]));
const tracks = Object.fromEntries(artifacts.map((artifact) => [artifact.manifestField, manifestEntry(artifact)]));
const manifest = {
  version,
  notes: process.env.BPLAYER_RELEASE_NOTES || '',
  publishedAt: new Date().toISOString(),
  ...tracks,
};
if (Object.keys(tracks).join(',') !== 'asset,debug' || !byLabel.release || !byLabel.debug) {
  throw new Error('latest.json tracks must be exactly "asset" (release) and "debug"');
}
const manifestPath = join(dist, 'latest.json');
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(`latest.json written: ${manifestPath}`);
