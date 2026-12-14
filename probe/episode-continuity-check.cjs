const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 切集/播放页行为回归（npm run check:episode，纯 Node）。
//
// 防的回归：
//   1) 换一集时把方向重置回 home —— 锁竖屏的手机上手动按「横屏」看片，切下一集会
//      先转回竖屏再开始播放。方向必须保持，只有退出播放才复位系统策略。
//   2) 原生侧在非 home 场景清掉用户的方向覆盖 —— 手动选择必须一直有效到退出播放。
//   3) 点进度条/双击跳转时左上角又弹「跳转到 XX:XX」—— 用户 2026-12-14 要求去掉。
//   4) 切集时按新一集的宽高重选横竖屏 —— 16:9 一集接方形/竖屏一集会让屏幕来回转
//      （MR.BONE 第 3 集 3840×2160、第 4 集 2160×2160）。形状只在本次会话第一条视频定一次。

const root = path.join(__dirname, '..');
const shell = fs.readFileSync(path.join(root, 'bplayer-android/ui/android-shell.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'bplayer-android/ui/index.html'), 'utf8');
const activity = fs.readFileSync(path.join(
  root,
  'bplayer-android/src-tauri/gen/android/app/src/main/java/com/danmuku/bplayer/android/MainActivity.kt'
), 'utf8');

/** 从源码里抠出一个 `function name(...) {...}` 的完整文本（跳过字符串与注释）。 */
function extractFn(text, name) {
  const at = text.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('找不到 ' + name + '()');
  const open = text.indexOf('{', at);
  let depth = 0;
  let mode = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (mode) {
      if (ch === '\\') { i++; continue; }
      if (mode === 'line') { if (ch === '\n') mode = null; continue; }
      if (mode === 'block') { if (ch === '*' && text[i + 1] === '/') { mode = null; i++; } continue; }
      if ((mode === 'sq' && ch === "'") || (mode === 'dq' && ch === '"') || (mode === 'bt' && ch === '`')) mode = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { mode = 'line'; i++; continue; }
    if (ch === '/' && text[i + 1] === '*') { mode = 'block'; i++; continue; }
    if (ch === "'") { mode = 'sq'; continue; }
    if (ch === '"') { mode = 'dq'; continue; }
    if (ch === '`') { mode = 'bt'; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return text.slice(at, i + 1); }
  }
  throw new Error('函数 ' + name + ' 的大括号不配平');
}

let assertions = 0;
function ok(value, message) { assertions++; assert.equal(value, true, message); }
function notOk(value, message) { assertions++; assert.equal(value, false, message); }

/** 从 Kotlin 源码里抠出一个函数的完整文本（`fun name(` 起，按大括号配平）。 */
function extractKotlinFn(text, name) {
  const at = text.indexOf('fun ' + name + '(');
  if (at < 0) throw new Error('找不到 ' + name + '()');
  const open = text.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') { depth--; if (depth === 0) return text.slice(at, i + 1); }
  }
  throw new Error('函数 ' + name + ' 的大括号不配平');
}

// ---- 1) 切集开始加载：不得重置方向 ----
const begin = extractFn(shell, 'beginLoading');
notOk(/setVideoOrientation\s*\(\s*0\s*,\s*0\s*\)/.test(begin), 'beginLoading 不能再把方向重置回 home');
notOk(/setPlaybackOrientation/.test(begin), 'beginLoading 不能主动改方向覆盖');
ok(/window\.AndroidPlayerTools\.begin\(path\)/.test(begin), 'beginLoading 仍要初始化播放会话');

// ---- 2) 退出播放：照旧复位方向与覆盖 ----
const exit = extractFn(shell, 'exitPlaying');
ok(/setVideoOrientation\s*\(\s*0\s*,\s*0\s*\)/.test(exit), 'exitPlaying 必须恢复系统方向策略');
ok(/setPlaybackActive\(false\)/.test(exit), 'exitPlaying 仍要结束播放会话');

// ---- 3) 换集链路：desktopLoadVideo → AndroidPlayback.begin → beginLoading ----
ok(/begin: beginLoading/.test(shell), 'AndroidPlayback.begin 必须落到 beginLoading');
ok(/window\.AndroidPlayback\.begin\(path/.test(html), 'desktopLoadVideo 必须走 AndroidPlayback.begin');
ok(/desktopLoadVideo\(ep\.path, null, next\)/.test(html), '__BplayerNext 必须用 desktopLoadVideo 换集');

// ---- 4) 原生只在退出播放（尺寸 0 → home）时清掉方向覆盖，且全文件只有这一处清空 ----
ok(/if \(width <= 0 \|\| height <= 0\)\s*\{\s*playbackShape = "home"\s*playbackOrientationOverride = ""/.test(activity),
  'playbackOrientationOverride 只能在退出播放（尺寸 0 → home）时清空');
const clears = activity
  .replace(/private var playbackOrientationOverride = ""\s*/, '') // 字段声明不算一次清空
  .match(/playbackOrientationOverride = ""/g) || [];
ok(clears.length === 1, '原生只有一处清空方向覆盖（退出播放），实际 ' + clears.length + ' 处');
ok(/fun setPlaybackOrientation\(direction: String\)[\s\S]{0,400}?playbackOrientationOverride = direction/.test(activity),
  '顶部横屏/竖屏按钮仍要写入用户覆盖');

// ---- 4b) 画面形状只在本次会话第一条视频定一次，切集不重选 ----
const shapeFn = extractKotlinFn(activity, 'setVideoOrientation');
ok(/else if \(playbackShape == "home"\)/.test(shapeFn),
  'setVideoOrientation 必须用「形状还是 home」作为定形的唯一前提（切集时不得重算）');
ok(/else if \(playbackShape == "home"\)[\s\S]*?playbackShape = if \(width > height\) "landscape" else "portrait"/.test(shapeFn),
  '首条视频按宽高选横/竖屏');
const shapeWrites = shapeFn.match(/playbackShape = [^=]/g) || [];
ok(shapeWrites.length === 2,
  'setVideoOrientation 里 playbackShape 只允许两处赋值（退出复位 home / 首条视频定形），实际 ' + shapeWrites.length);
ok(/if \(width <= 0 \|\| height <= 0\)[\s\S]{0,160}?playbackShape = "home"/.test(shapeFn),
  '退出播放（尺寸 0）必须把形状复位成 home，下一次播放才能重新选方向');
const enter = extractFn(shell, 'enterPlaying');
ok(/setVideoOrientation\(art\.video\.videoWidth, art\.video\.videoHeight\)/.test(enter),
  '进入播放页要把真实画面尺寸交给原生（会话开始时才有形状）');
ok(/art\.on\("video:loadedmetadata"[\s\S]{0,200}?setVideoOrientation\(art\.video\.videoWidth, art\.video\.videoHeight\)/.test(shell),
  'loadedmetadata 仍要上报真实尺寸');

// ---- 5) 跳转吐司已移除 ----
notOk(html.includes('跳转到'), 'index.html 不应再有「跳转到 XX:XX」的吐司文案');
notOk(/art\.on\('seek'[\s\S]{0,400}?toast\(/.test(html), 'seek 事件不能再弹左上角吐司');
ok(/art\.on\('video:ended'/.test(html), '播放结束事件必须保留');

console.log('Episode continuity: ' + assertions + ' assertions passed');
