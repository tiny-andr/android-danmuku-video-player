const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 「加载中 / 缓冲中」指示判定的回归检查（npm run check:buffer）。
// 做法：从 android-native-player.js 里把纯函数 bufferIndicatorStep 抠出来跑断言，
// 测的是真实代码而不是副本 —— 改了判定逻辑检查立刻跟着变。
//
// 防的回归（2026-12-13 真机实测）：
//   * 旧代码用 `Math.abs(time - lastPush.time) > 0.25` 判「在动」，而状态轮询正好 250ms。
//     正常 1x 播放每格媒体时间推进 ≈0.25s（24p 是 0.208/0.209），永远不满足 >0.25，
//     被当成卡住，连续 6 格就误弹「加载中」。实测本地 1080p 每 25s 误闪 5 次、4K60 误闪 1 次，
//     而媒体时钟全程平顺（最大偏差 81/122ms）—— 纯误报。
//   * 反过来，媒体时间真的冻住 ≥1.5s（网络 seek / 卡读）必须照样弹「加载中」，不能修过头。
//   * 暂停 / 片尾 / 时长未知时不该弹任何东西。

const src = fs.readFileSync(path.join(__dirname, '../bplayer-android/ui/android-native-player.js'), 'utf8');

/** 从源码里抠出一个 `function name(...) {...}` 的完整文本（跳过字符串与注释）。 */
function extractFn(text, name) {
  const at = text.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('android-native-player.js 里找不到 ' + name + '()：判定没有被抽成可测的纯函数');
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

const body = extractFn(src, 'bufferIndicatorStep');
const { bufferIndicatorStep } = vm.runInNewContext(body + '\n;({ bufferIndicatorStep: bufferIndicatorStep })');

const BASE = 1000000; // 用大一点的墙钟起点，避免 bufferSince=0 被当成「未开始」

/** 顺序喂一串采样，返回每次要显示的东西（'buffer' | 'stall' | null）。 */
function run(seq) {
  let state = { bufferSince: 0, lastMoveTime: -1, lastMoveWall: 0 };
  const shows = [];
  for (const s of seq) {
    const r = bufferIndicatorStep(state, s);
    state = { bufferSince: r.bufferSince, lastMoveTime: r.lastMoveTime, lastMoveWall: r.lastMoveWall };
    shows.push({ now: s.now, show: r.show });
  }
  return shows;
}

/** 生成一段平滑播放采样：每 stepMs 采一次，媒体时间按 deltas 循环推进。 */
function smooth(deltas, stepMs, totalMs) {
  const seq = [];
  let t = 100; // 起始媒体时间
  let w = 0;
  let i = 0;
  while (w <= totalMs) {
    seq.push({ now: BASE + w, time: t, paused: false, eof: false, duration: 3600, caching: false });
    t += deltas[i % deltas.length];
    w += stepMs;
    i++;
  }
  return seq;
}

function assertNoStall(shows, label) {
  const bad = shows.filter((s) => s.show !== null);
  assert.equal(bad.length, 0, label + ' 不该显示任何指示，实际出现了：' + JSON.stringify(bad.slice(0, 5)));
}

let assertions = 0;
function equal(actual, expected, message) { assertions++; assert.equal(actual, expected, message); }
function ok(cond, message) { assertions++; assert.ok(cond, message); }

// ---- 1) 本地 1080p 24p：250ms 轮询、每格恰好 0.25 / 0.208s（旧 bug 就死在这）----
assertNoStall(run(smooth([0.25, 0.25, 0.25, 0.208, 0.25], 250, 30000)), '1080p 24p 平滑播放');

// ---- 2) 4K60：每格 0.233 / 0.25 / 0.25 ----
assertNoStall(run(smooth([0.233, 0.25, 0.25, 0.233], 250, 30000)), '4K60 平滑播放');

// ---- 3) 完美实时但对齐到了 0.25 边界 ----
assertNoStall(run(smooth([0.25], 250, 20000)), '严格 0.25/格 播放');

// ---- 4) 采样间隔抖动（240~320ms），媒体推进等量 ----（不能让定时器抖动误判）
{
  const steps = [240, 260, 250, 300, 200, 320, 250, 255];
  const seq = [];
  let t = 50, w = 0, i = 0;
  const total = 30000;
  while (w <= total) {
    seq.push({ now: BASE + w, time: t, paused: false, eof: false, duration: 3600, caching: false });
    const dt = steps[i % steps.length];
    t += dt / 1000;
    w += dt;
    i++;
  }
  assertNoStall(run(seq), '采样抖动 + 等量推进');
}

// ---- 5) 真的冻住：媒体时间不动 3s，画面在播 → 1.5s 后必须弹「加载中」----
{
  const seq = [];
  for (let w = 0; w <= 3000; w += 250) {
    seq.push({ now: BASE + w, time: 500, paused: false, eof: false, duration: 3600, caching: false });
  }
  const shows = run(seq);
  const firstStall = shows.find((s) => s.show === 'stall');
  ok(!!firstStall, '真的卡住必须弹「加载中」');
  const delay = firstStall.now - BASE;
  ok(delay >= 1500 && delay <= 1750, '「加载中」应在 1.5s 左右才出现，实际 ' + delay + 'ms');
}

// ---- 6) paused-for-cache：持续 1s → 400ms 后弹「缓冲中」----
{
  const seq = [];
  for (let w = 0; w <= 1000; w += 250) {
    seq.push({ now: BASE + w, time: 0, paused: false, eof: false, duration: 3600, caching: true });
  }
  const shows = run(seq);
  const firstBuf = shows.find((s) => s.show === 'buffer');
  ok(!!firstBuf, 'paused-for-cache 必须弹「缓冲中」');
  ok(firstBuf.now - BASE >= 400 && firstBuf.now - BASE <= 750, '「缓冲中」应在 400ms 左右出现');
  equal(shows.some((s) => s.show === 'stall'), false, '缓冲中不当成加载中');
}

// ---- 7) 暂停 / 片尾 / 时长未知：时钟不动是应该的，不该弹任何指示 ----
{
  const paused = [];
  for (let w = 0; w <= 5000; w += 250) {
    paused.push({ now: BASE + w, time: 500, paused: true, eof: false, duration: 3600, caching: false });
  }
  assertNoStall(run(paused), '暂停中');

  const ended = [];
  for (let w = 0; w <= 5000; w += 250) {
    ended.push({ now: BASE + w, time: 3600, paused: false, eof: true, duration: 3600, caching: false });
  }
  assertNoStall(run(ended), '片尾');

  const nodur = [];
  for (let w = 0; w <= 5000; w += 250) {
    nodur.push({ now: BASE + w, time: 0, paused: false, eof: false, duration: 0, caching: false });
  }
  assertNoStall(run(nodur), '时长未知');
}

// ---- 8) 慢放但仍在走（0.1s/格）：不算卡住 ----
assertNoStall(run(smooth([0.1], 250, 20000)), '慢速推进不算卡住');

// ---- 接线断言 ----
ok(src.includes('MOVE_EPSILON = 0.03'), '判定必须用 30ms 阈值，不能用 0.25');
ok(/updateBufferIndicator\(time, paused, eof, duration\)/.test(src), 'pushState 必须按新签名调用判定');
ok(src.includes('resetIndicator()'), 'open/close 必须复位判定状态');
ok(src.includes('__bplayerToggleStats'), '必须暴露统计浮层开关（真机排查用）');
ok(src.includes('bufferIndicatorStep(indicator'), '运行时必须走被单测的同一套纯函数');

console.log('Buffer indicator: ' + assertions + ' assertions passed');
