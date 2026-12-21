#!/usr/bin/env node
// Stage built APKs into a stable, versioned layout under <project>/dist/ and
// write the static update manifest (latest.json) consumed by UpdateChecker.
//
// Gradle writes app-universal-{debug,release}.apk into a deep build/ tree with
// fixed names and no version, so the file that actually gets published leaves no
// trace locally. This copies each one to a name that sorts correctly and carries
// the version, then hashes both files and records them in latest.json. The
// release upload reads the APKs and latest.json from dist/.
//
// Naming rule: the debug artifact must sort AFTER the release artifact, because
// GitHub lists release assets alphabetically. "Bplayer-Android-0.2.0.apk" and
// "Bplayer-Android-debug-0.2.0.apk" differ at the character after "Android-":
// '0' (0x30) < 'd' (0x64), so the release build lands first. Keeping version
// first and "debug" second is what preserves that order.
//
// Manifest shape: { version, notes, publishedAt, asset: {name,size,sha256,url}, debug: {...} }
// notes comes from BPLAYER_RELEASE_NOTES (empty when unset).

import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const repository = 'tiny-andr/android-danmuku-video-player';

const outputRoot = join(root, 'src-tauri/gen/android/app/build/outputs/apk/universal');
const dist = join(root, 'dist');

const artifacts = [
  {
    label: 'release',
    from: join(outputRoot, 'release/app-universal-release.apk'),
    to: `Bplayer-Android-${version}.apk`,
  },
  {
    label: 'debug',
    from: join(outputRoot, 'debug/app-universal-debug.apk'),
    to: `Bplayer-Android-debug-${version}.apk`,
  },
];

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
  return {
    name: artifact.to,
    size: statSync(path).size,
    sha256: sha256File(path),
    url: `https://github.com/${repository}/releases/download/v${version}/${artifact.to}`,
  };
}

const byLabel = Object.fromEntries(artifacts.map((artifact) => [artifact.label, artifact]));
const manifest = {
  version,
  notes: process.env.BPLAYER_RELEASE_NOTES || '',
  publishedAt: new Date().toISOString(),
  asset: manifestEntry(byLabel.release),
  debug: manifestEntry(byLabel.debug),
};
const manifestPath = join(dist, 'latest.json');
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(`latest.json written: ${manifestPath}`);
