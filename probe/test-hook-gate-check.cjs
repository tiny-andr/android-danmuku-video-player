const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 测试口门禁静态检查（npm run check:test-hooks 的一环）。
// 只读源码，不依赖设备/构建：锁住 debug-only 编译字段、MainActivity 接线、trustedPage 守卫与 Manifest 零改动。

const root = path.join(__dirname, '..');
const app = path.join(root, 'bplayer-android/src-tauri/gen/android/app');
const gradlePath = path.join(app, 'build.gradle.kts');
const mainPath = path.join(app, 'src/main/java/com/danmuku/bplayer/android/MainActivity.kt');
const hostPath = path.join(app, 'src/main/java/com/danmuku/bplayer/android/TestHookHost.kt');
const manifestPath = path.join(app, 'src/main/AndroidManifest.xml');

const gradle = fs.readFileSync(gradlePath, 'utf8');
const main = fs.readFileSync(mainPath, 'utf8');
const manifest = fs.readFileSync(manifestPath, 'utf8');

/** 从 `marker` 之后的第一个 `{` 开始按大括号配对抠出代码块（跳过字符串与注释）。 */
function braceBlock(text, marker, label) {
  const at = text.indexOf(marker);
  assert.ok(at >= 0, `缺少代码块：${label} (${marker})`);
  const open = text.indexOf('{', at);
  assert.ok(open >= 0, `缺少左大括号：${label}`);
  let depth = 0;
  let mode = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (mode) {
      if (ch === '\\') { i++; continue; }
      if (mode === 'line') { if (ch === '\n') mode = null; continue; }
      if (mode === 'block') { if (ch === '*' && text[i + 1] === '/') { mode = null; i++; } continue; }
      if ((mode === 'sq' && ch === "'") || (mode === 'dq' && ch === '"')) mode = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { mode = 'line'; i++; continue; }
    if (ch === '/' && text[i + 1] === '*') { mode = 'block'; i++; continue; }
    if (ch === "'") { mode = 'sq'; continue; }
    if (ch === '"') { mode = 'dq'; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return text.slice(at, i + 1); }
  }
  assert.fail(`大括号不配平：${label}`);
}

// ---- 1. Gradle 编译期字段：默认 false，仅 debug 覆盖 true，release 不覆盖 ----
const defaultConfig = braceBlock(gradle, 'defaultConfig {', 'defaultConfig');
const debugType = braceBlock(gradle, 'getByName("debug") {', 'debug buildType');
const releaseType = braceBlock(gradle, 'getByName("release") {', 'release buildType');
assert.ok(defaultConfig.includes('buildConfigField("boolean", "TEST_HOOKS", "false")'),
  'defaultConfig 必须声明 buildConfigField("boolean", "TEST_HOOKS", "false")');
assert.ok(!defaultConfig.includes('"TEST_HOOKS", "true"'), 'defaultConfig 不能把 TEST_HOOKS 设为 true');
assert.ok(debugType.includes('buildConfigField("boolean", "TEST_HOOKS", "true")'),
  'debug buildType 必须覆盖 buildConfigField("boolean", "TEST_HOOKS", "true")');
assert.ok(!releaseType.includes('TEST_HOOKS'), 'release buildType 不得覆盖 TEST_HOOKS（保持 false）');
assert.equal((gradle.match(/"TEST_HOOKS"/g) || []).length, 2, 'TEST_HOOKS 只能出现 defaultConfig(false) 与 debug(true) 两处');

// ---- 2. TestHookHost 存在且按策略启动 ----
assert.ok(fs.existsSync(hostPath), '缺少 TestHookHost.kt');
const host = fs.readFileSync(hostPath, 'utf8');
assert.ok(host.includes('TestHookPolicy.parseGating('), 'TestHookHost 必须用 TestHookPolicy.parseGating 判定启动');
assert.ok(host.includes('healthResult('), 'TestHookHost 的 health 必须返回 service/apiVersion/appVersion/buildKind');
assert.ok(host.includes('BuildConfig.BUILD_STAMP'), 'buildKind 必须带 BUILD_STAMP');
assert.ok(host.includes('"debug "'), 'debug 包 buildKind 必须以 "debug " 开头');
assert.ok(host.includes('TimeUnit.SECONDS') && host.includes('15'), '页面动作超时必须为 15 s');
assert.ok(host.includes('262144'), 'complete 必须限制响应长度 ≤ 262144');
assert.ok(host.includes('RESPONSE_TOO_LARGE'), '超限响应必须回 RESPONSE_TOO_LARGE 错误信封');
assert.ok(!/evaluateJavascript\([^)]*payload/.test(host), 'Kotlin 不得直接执行页面回传内容');

// ---- 3. MainActivity 接线 ----
const onCreate = braceBlock(main, 'override fun onCreate(', 'onCreate');
assert.ok(onCreate.includes('TestHookHost('), 'onCreate 必须构造 TestHookHost');
assert.ok(onCreate.includes('BuildConfig.TEST_HOOKS'), 'onCreate 必须传 BuildConfig.TEST_HOOKS');
assert.ok(onCreate.includes('bplayerTestToken'), 'onCreate 必须读取 bplayerTestToken extra');
assert.ok(onCreate.includes('bplayerTestPort'), 'onCreate 必须读取 bplayerTestPort extra');
assert.ok(onCreate.includes('startIfAllowed('), 'onCreate 必须调用 startIfAllowed');

const onDestroy = braceBlock(main, 'override fun onDestroy(', 'onDestroy');
assert.ok(onDestroy.includes('testHook?.close()'), 'onDestroy 必须调用 testHook?.close()');
assert.ok(onDestroy.indexOf('testHook?.close()') < onDestroy.indexOf('super.onDestroy()'),
  'onDestroy 必须先关闭测试口再 super.onDestroy()');

// ---- 4. AndroidUI 桥：两个方法都必须先 trustedPage() ----
const activeBody = braceBlock(main, 'fun testHookActive()', 'testHookActive');
assert.ok(/trustedPage\(\)/.test(activeBody), 'testHookActive 必须先校验 trustedPage()');
assert.ok(activeBody.indexOf('trustedPage()') < activeBody.indexOf('testHook?.'),
  'testHookActive 必须在访问 testHook 之前校验 trustedPage()');
const replyBody = braceBlock(main, 'fun testHookReply(', 'testHookReply');
assert.ok(/trustedPage\(\)/.test(replyBody), 'testHookReply 必须先校验 trustedPage()');
assert.ok(replyBody.indexOf('trustedPage()') < replyBody.indexOf('testHook?.'),
  'testHookReply 必须在访问 testHook 之前校验 trustedPage()');
const uiInterfaceAt = main.indexOf('}, "AndroidUI")');
assert.ok(uiInterfaceAt > 0, '找不到 AndroidUI 桥注册');
assert.ok(main.indexOf('fun testHookActive()') > 0 && main.indexOf('fun testHookActive()') < uiInterfaceAt,
  'testHookActive 必须注册在 AndroidUI 对象内');
assert.ok(main.indexOf('fun testHookReply(') > 0 && main.indexOf('fun testHookReply(') < uiInterfaceAt,
  'testHookReply 必须注册在 AndroidUI 对象内');
// 启动只在 onCreate 读 Intent：onNewIntent 不得重读 token
assert.ok(!main.includes('override fun onNewIntent'), '不得在 onNewIntent 重读测试口 Intent');

// ---- 5. Manifest 不含任何测试口痕迹 ----
assert.ok(!/TestHook|TestControl|bplayerTest/.test(manifest), 'AndroidManifest.xml 不得出现 TestHook/TestControl/bplayerTest');
assert.ok(!/manifestPlaceholders[^\n]*bplayerTest/.test(gradle), 'build.gradle.kts 不得把测试口写进 Manifest placeholder');

console.log('Test hook gate: passed');
