const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// Android 发布产物命名契约检查（npm run check:android-naming）。
// 规则：<产品名称>-v<版本号>-<平台>-<架构>.<扩展名>，全平台同一骨架。
//   正式包：Bplayer-v<ver>-android-arm64.apk         （latest.json 的 asset 轨道）
//   debug ：Bplayer-Debug-v<ver>-android-arm64.apk   （latest.json 的 debug 轨道；独立产品名，不是版本后的字段）
// 单一来源是 bplayer-android/scripts/android-artifact-naming.mjs：
//   - stage-apk.mjs 直接 import 它；
//   - Kotlin 的 AndroidArtifactNaming.kt 由它生成，本检查逐字节比对，漂移就红；
//   - 这里同时锁住输入校验、URL、禁止旧命名/排序改写。
// 加 --dist 时另外核对 bplayer-android/dist/latest.json 与真实 APK 的字节（名称/大小/SHA-256/URL）。

const root = path.join(__dirname, '..');
const androidRoot = path.join(root, 'bplayer-android');
const namingPath = path.join(androidRoot, 'scripts', 'android-artifact-naming.mjs');
const stagePath = path.join(androidRoot, 'scripts', 'stage-apk.mjs');

// 只接受技能规定的骨架：版本号必须带 v，平台/架构/扩展名位置固定，版本号之后不允许再出现别的字段。
const SKELETON = /^(?<product>[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)-v(?<version>\d+\.\d+\.\d+)-(?<platform>[a-z0-9]+)-(?<arch>[a-z0-9]+)\.(?<extension>[A-Za-z0-9]+)$/;

function parseArtifactName(name) {
  const match = SKELETON.exec(name);
  return match ? match.groups : null;
}

// Android 单架构产物只接受 android + arm64 + .apk；Bplayer/Bplayer-Debug 都必须是真实 arm64 包。
function isCanonicalAndroidApk(name, product, version) {
  const parsed = parseArtifactName(name);
  return Boolean(parsed)
    && parsed.product === product
    && parsed.version === version
    && parsed.platform === 'android'
    && parsed.arch === 'arm64'
    && parsed.extension === 'apk';
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

async function main() {
  const naming = await import(pathToFileURL(namingPath).href);
  const pkg = readJson(path.join(androidRoot, 'package.json'));
  const version = pkg.version;
  assert.match(version, /^\d+\.\d+\.\d+$/, 'package.json 的版本必须是 x.y.z（文件名里的 v 不进版本元数据）');

  // 1) 轨道与固定标签
  assert.deepEqual(naming.ANDROID_TRACK_KEYS, ['release', 'debug'], '轨道顺序固定为正式包在前、debug 在后（清单字段顺序）');
  assert.equal(naming.ANDROID_TRACKS.release.product, 'Bplayer', '正式产品名应为 Bplayer');
  assert.equal(naming.ANDROID_TRACKS.release.manifestField, 'asset');
  assert.equal(naming.ANDROID_TRACKS.debug.product, 'Bplayer-Debug', 'debug 渠道是独立产品名 Bplayer-Debug');
  assert.equal(naming.ANDROID_TRACKS.debug.manifestField, 'debug');
  assert.equal(naming.ANDROID_PLATFORM_TAG, 'android', 'Android 平台标签是小写 android');
  assert.equal(naming.ANDROID_ARCH_TAG, 'arm64', '两份 APK 都只含 lib/arm64-v8a，架构标签是 arm64');
  assert.equal(naming.ANDROID_EXTENSION, 'apk');
  assert.notEqual(naming.ANDROID_TRACKS.release.product, naming.ANDROID_TRACKS.debug.product, '两个渠道不能共用产品名');

  // 2) 当前版本的规范名：精确字面量锁住，防止函数被改成别的骨架顺序
  const releaseName = `Bplayer-v${version}-android-arm64.apk`;
  const debugName = `Bplayer-Debug-v${version}-android-arm64.apk`;
  assert.equal(naming.androidApkName('Bplayer', version), releaseName);
  assert.equal(naming.androidApkName('Bplayer-Debug', version), debugName);
  assert.equal(naming.androidTrackApkName('release', version), releaseName);
  assert.equal(naming.androidTrackApkName('debug', version), debugName);

  // 3) 产物名严格符合骨架；产品在版本号前，版本号后只有 -android-arm64.apk
  for (const [track, product, name] of [['release', 'Bplayer', releaseName], ['debug', 'Bplayer-Debug', debugName]]) {
    assert.match(name, /^[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*-v\d+\.\d+\.\d+-android-arm64\.apk$/);
    const parsed = parseArtifactName(name);
    assert.ok(parsed, `${track} 产物名必须能按骨架解析：${name}`);
    assert.equal(parsed.product, product);
    assert.equal(parsed.version, version);
    assert.equal(parsed.platform, 'android');
    assert.equal(parsed.arch, 'arm64');
    assert.equal(parsed.extension, 'apk');
    assert.ok(!/-Android-/.test(name), '平台标签不得写成大写 Android，也不得夹在版本前');
    assert.ok(!/-v\d+\.\d+\.\d+-.*(?:debug|Debug|release|Release|final|final2?|Setup|Portable)\.apk$/.test(name), '版本号后不得加 debug/release/final 等额外字段');
  }
  // 旧命名与各种“为排序加字段”的写法连骨架都解析不了
  for (const bad of [
    `Bplayer-Android-${version}.apk`,
    `Bplayer-Android-debug-${version}.apk`,
    `Bplayer-Android-${version}-debug.apk`,
    `Bplayer-v${version}-android-arm64-debug.apk`,
    `Bplayer-v${version}-debug-android-arm64.apk`,
    `Bplayer-v${version}-android-arm64-release.apk`,
    `Bplayer-v${version}-android-arm64-v8a.apk`,
    `Bplayer-Android-v${version}.apk`,
    `Bplayer-${version}-android-arm64.apk`,
    `Bplayer-v${version}-Android-arm64.apk`,
    `Bplayer-v${version}-android-arm64-release-debug.apk`,
  ]) {
    assert.equal(parseArtifactName(bad), null, `不合规的名字不应通过骨架校验：${bad}`);
  }
  // 骨架成立但平台标签/架构/格式/产品配错的，同样不是本项目的规范 Android 产物名
  for (const bad of [
    `Bplayer-v${version}-android-armv7.apk`,
    `Bplayer-v${version}-android-universal.apk`,
    `Bplayer-v${version}-android-x86_64.apk`,
    `Bplayer-v${version}-win-arm64.apk`,
    `Bplayer-v${version}-android-arm64.aab`,
    `Bplayer-v${version}-android-arm64.zip`,
    `Bplayer-Debug-v${version}-android-universal.apk`,
    `Bplayer-Debug-v${version}-android-arm64-v8a.apk`,
    `Bplayer-Debug-v${version}-android-arm64-debug.apk`,
  ]) {
    assert.equal(isCanonicalAndroidApk(bad, 'Bplayer', version), false, `不应被认作 Bplayer 正式产物：${bad}`);
    assert.equal(isCanonicalAndroidApk(bad, 'Bplayer-Debug', version), false, `不应被认作 Bplayer-Debug 产物：${bad}`);
  }
  assert.equal(isCanonicalAndroidApk(releaseName, 'Bplayer', version), true);
  assert.equal(isCanonicalAndroidApk(debugName, 'Bplayer-Debug', version), true);
  // 跨轨：正式包名不能当 debug 产物，debug 产品名也不能混进正式轨道
  assert.equal(isCanonicalAndroidApk(debugName, 'Bplayer', version), false);
  assert.equal(isCanonicalAndroidApk(releaseName, 'Bplayer-Debug', version), false);

  // 4) GitHub 按文件名字母序：Bplayer-Debug-… 在 Bplayer-v… 之前（'D' < 'v'）。
  //    这是允许的展示顺序；不为排序破坏骨架，正式包靠发布说明/README 的明确链接指引。
  assert.deepEqual([releaseName, debugName].sort(), [debugName, releaseName], '字母序应为 debug 在前、正式包在后');
  assert.ok(debugName < releaseName);

  // 5) latest.json 条目：name 与 url 都由同一函数派生
  const releaseEntry = naming.androidManifestEntry('release', version, { size: 11, sha256: 'a'.repeat(64) });
  const debugEntry = naming.androidManifestEntry('debug', version, { size: 22, sha256: 'b'.repeat(64) });
  assert.deepEqual(releaseEntry, {
    name: releaseName,
    size: 11,
    sha256: 'a'.repeat(64),
    url: `https://github.com/tiny-andr/android-danmuku-video-player/releases/download/v${version}/${releaseName}`,
  });
  assert.deepEqual(debugEntry, {
    name: debugName,
    size: 22,
    sha256: 'b'.repeat(64),
    url: `https://github.com/tiny-andr/android-danmuku-video-player/releases/download/v${version}/${debugName}`,
  });
  assert.deepEqual(Object.keys(releaseEntry), ['name', 'size', 'sha256', 'url'], 'latest.json 轨道字段形状保持不变');
  assert.equal(naming.androidReleaseAssetUrl(version, releaseName), releaseEntry.url);
  assert.equal(naming.androidReleaseAssetUrl(version, debugName), debugEntry.url);
  // URL 同名文件必须和产物名逐字符一致（不能是旧名、跨轨名或改名后的别名）
  assert.equal(new URL(releaseEntry.url).pathname.split('/').pop(), releaseEntry.name);
  assert.equal(new URL(debugEntry.url).pathname.split('/').pop(), debugEntry.name);

  // 6) 输入校验：不合规的产品名/版本/轨道直接抛错，绝不静默产出怪名字
  for (const badProduct of ['Bplayer Android', 'Bplayer_Android', 'Bplayer/debug', 'Bplayer..Debug', '-Bplayer', 'Bplayer-', '', 'Bplayer-Debug!', null, undefined]) {
    assert.throws(() => naming.androidApkName(badProduct, version), `产品名应被拒绝：${String(badProduct)}`);
  }
  for (const badVersion of [`v${version}`, '0.2', `${version}-debug`, `${version}.1`, `${version}.0`, '', ' 0.2.9', '0.2.x', null, undefined]) {
    assert.throws(() => naming.androidApkName('Bplayer', badVersion), `版本应被拒绝：${String(badVersion)}`);
  }
  for (const badTrack of ['beta', 'Release', 'toString', 'constructor', '__proto__', '', null, undefined]) {
    assert.throws(() => naming.androidTrackApkName(badTrack, version), `轨道应被拒绝：${String(badTrack)}`);
  }
  assert.throws(() => naming.androidReleaseAssetUrl(`v${version}`, releaseName), 'URL tag 不能重复带 v');

  // 7) Kotlin 孪生文件必须和生成器逐字节一致（防止应用内校验与打包脚本各写一套名字）
  const kotlinPath = path.join(androidRoot, naming.KOTLIN_NAMING_RELATIVE_PATH);
  const expectedKotlin = naming.renderAndroidArtifactNamingKotlin();
  const actualKotlin = fs.readFileSync(kotlinPath, 'utf8');
  assert.equal(actualKotlin, expectedKotlin, `AndroidArtifactNaming.kt 与命名模块不同步：运行 npm run android:naming 重新生成`);
  for (const literal of ['"Bplayer"', '"Bplayer-Debug"', '"android"', '"arm64"', '"apk"', '"asset"', '"debug"']) {
    assert.ok(expectedKotlin.includes(literal), `生成的 Kotlin 缺少常量 ${literal}`);
  }
  assert.ok(!actualKotlin.includes('\r\n'), '生成的 Kotlin 应保持 LF，避免无意义的换行漂移');

  // 8) stage-apk.mjs 必须从命名模块取名字，不能偷偷写死旧名或自行拼字符串
  const stageSource = fs.readFileSync(stagePath, 'utf8');
  assert.ok(stageSource.includes("from './android-artifact-naming.mjs'"), 'stage-apk.mjs 必须 import 单一命名模块');
  for (const symbol of ['androidTrackApkName', 'androidManifestEntry', 'ANDROID_TRACK_KEYS']) {
    assert.ok(stageSource.includes(symbol), `stage-apk.mjs 应使用命名模块导出的 ${symbol}`);
  }
  assert.ok(!/Bplayer-(?:Android|Debug)-/.test(stageSource.replace(/\/\/[^\n]*/g, '')), 'stage-apk.mjs 代码里不应再出现手写的产物名字面量');
  assert.ok(!/`Bplayer.*\$\{version\}/.test(stageSource), 'stage-apk.mjs 不应自行拼版本化的文件名');

  // 9) 版本单一来源：只读核对，不改任何版本文件（package-lock 是历史锁定文件，不参与产物命名）
  const tauriConf = readJson(path.join(androidRoot, 'src-tauri', 'tauri.conf.json'));
  assert.equal(tauriConf.version, version, 'tauri.conf.json version 应与 package.json 一致');
  const cargoToml = fs.readFileSync(path.join(androidRoot, 'src-tauri', 'Cargo.toml'), 'utf8');
  const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml);
  assert.ok(cargoVersion, 'Cargo.toml 应声明版本');
  assert.equal(cargoVersion[1], version, 'Cargo.toml version 应与 package.json 一致');
  const cargoLock = fs.readFileSync(path.join(androidRoot, 'src-tauri', 'Cargo.lock'), 'utf8');
  const lockBlock = /name = "bplayer-android"\r?\nversion = "([^"]+)"/.exec(cargoLock);
  assert.ok(lockBlock, 'Cargo.lock 应有 bplayer-android 包版本');
  assert.equal(lockBlock[1], version, 'Cargo.lock 的 bplayer-android 版本应与 package.json 一致');

  // 10) 可选：核对真实 dist 清单与 APK 字节（node probe/android-artifact-naming-check.cjs --dist）
  if (process.argv.includes('--dist')) {
    const dist = path.join(androidRoot, 'dist');
    const manifest = readJson(path.join(dist, 'latest.json'));
    assert.equal(manifest.version, version, 'latest.json version 应与 package.json 一致');
    assert.deepEqual(Object.keys(manifest), ['version', 'notes', 'publishedAt', 'asset', 'debug'], 'latest.json 顶层形状保持不变');
    assert.ok(!Number.isNaN(Date.parse(manifest.publishedAt)), 'publishedAt 应为可解析的 ISO 时间');
    for (const [track, product] of [['release', 'Bplayer'], ['debug', 'Bplayer-Debug']]) {
      const config = naming.ANDROID_TRACKS[track];
      const entry = manifest[config.manifestField];
      assert.ok(entry && typeof entry === 'object', `latest.json 缺少 ${config.manifestField} 轨道`);
      const expected = naming.androidManifestEntry(track, version);
      assert.equal(entry.name, expected.name);
      assert.equal(entry.url, expected.url);
      const parsed = parseArtifactName(entry.name);
      assert.ok(parsed, `latest.json ${track} name 不符合骨架：${entry.name}`);
      assert.equal(parsed.product, product);
      assert.equal(parsed.version, version);
      assert.equal(parsed.platform, 'android');
      assert.equal(parsed.arch, 'arm64');
      assert.equal(parsed.extension, 'apk');
      assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${track} sha256 应为 64 位小写 hex`);
      const file = path.join(dist, entry.name);
      assert.ok(fs.existsSync(file), `dist 缺少 latest.json 声明的文件：${entry.name}`);
      const stat = fs.statSync(file);
      assert.equal(entry.size, stat.size, `${track} 清单 size 与文件字节数不一致`);
      assert.ok(entry.size > 0);
      assert.equal(entry.sha256, sha256File(file), `${track} 清单 sha256 与文件内容不一致`);
    }
    console.log(`[dist] latest.json + 两个 APK 的 name/size/sha256/url 已核对（version ${version}）`);
  }

  console.log(`Android artifact naming OK: release=${releaseName} debug=${debugName} (github alpha order: debug first)`);
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
