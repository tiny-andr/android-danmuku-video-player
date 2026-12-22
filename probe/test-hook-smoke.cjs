#!/usr/bin/env node
'use strict';

// 设备端到端冒烟（bplayer-test-hook v1）：只通过语义 HTTP 动作 + 状态轮询驱动，不按坐标、不注入触摸。
// 前置：probe/test-hook-run.ps1 -Mode smoke 已启动 debug 包、带 token、adb forward 到本机端口；
// 环境变量：BPLAYER_TEST_URL、BPLAYER_TEST_TOKEN、BPLAYER_TEST_VIDEO（设备上的夹具路径）。

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createClient, EXIT } = require('./bplayer-test-client.cjs');

const VIDEO = process.env.BPLAYER_TEST_VIDEO || '';
if (!VIDEO) {
  console.error('usage: BPLAYER_TEST_VIDEO=/sdcard/.../smoke.mp4 required (run via probe/test-hook-run.ps1 -Mode smoke -Video <devicePath>)');
  process.exit(EXIT.USAGE);
}

const BASE_URL = process.env.BPLAYER_TEST_URL || 'http://127.0.0.1:9333';
const TOKEN = process.env.BPLAYER_TEST_TOKEN || '';
const VIDEO_NAME = VIDEO.slice(VIDEO.lastIndexOf('/') + 1);
const VIDEO_DIR = VIDEO.lastIndexOf('/') > 0 ? VIDEO.slice(0, VIDEO.lastIndexOf('/')) : '';

function rawHealth(headers) {
  return new Promise((resolve, reject) => {
    const target = new URL('/v1/health', BASE_URL);
    const req = http.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      method: 'GET',
      path: '/v1/health',
      headers: Object.assign({ Accept: 'application/json' }, headers),
      agent: false,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (error) { json = null; }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error('raw health request timeout')));
    req.on('error', reject);
    req.end();
  });
}

function focusLine() {
  const args = [];
  if (process.env.ANDROID_SERIAL) args.push('-s', process.env.ANDROID_SERIAL);
  args.push('shell', 'dumpsys', 'window');
  const result = spawnSync(process.env.ADB || 'adb', args, { encoding: 'utf8', timeout: 10000 });
  if (result.error) throw new Error('dumpsys window 失败：' + result.error.message);
  if (result.status !== 0) throw new Error('dumpsys window 退出码 ' + result.status);
  const line = String(result.stdout || '').split(/\r?\n/).find((entry) => entry.includes('mCurrentFocus'));
  if (!line) throw new Error('dumpsys window 输出里找不到 mCurrentFocus');
  return line.trim();
}

(async () => {
  const client = createClient({});
  assert.ok(TOKEN.length > 0, '缺少 BPLAYER_TEST_TOKEN（应由 test-hook-run.ps1 注入）');

  // 1. 健康检查
  const health = await client.health();
  assert.equal(health.apiVersion, 1);
  assert.equal(health.service, 'bplayer-test-hook');
  assert.ok(String(health.buildKind).startsWith('debug '), 'smoke 必须跑在 debug 包上：' + health.buildKind);

  // 2. 原始 HTTP 未授权拒绝（响应体不得回显任何令牌）
  const wrongToken = TOKEN + (TOKEN.endsWith('00') ? 'ff' : '00');
  const noToken = await rawHealth({});
  const badToken = await rawHealth({ 'X-BPlayer-Test-Token': wrongToken });
  const badOrigin = await rawHealth({ 'X-BPlayer-Test-Token': TOKEN, Origin: 'http://evil.example' });
  const unauthorized = [noToken.status, badToken.status, badOrigin.status];
  assert.deepEqual(unauthorized, [401, 401, 403]);
  assert.equal(noToken.json && noToken.json.error && noToken.json.error.code, 'UNAUTHORIZED');
  assert.equal(badToken.json && badToken.json.error && badToken.json.error.code, 'UNAUTHORIZED');
  assert.equal(badOrigin.json && badOrigin.json.error && badOrigin.json.error.code, 'FORBIDDEN');
  for (const reply of [noToken, badToken, badOrigin]) {
    assert.ok(!reply.text.includes(TOKEN), '未授权响应体不得包含令牌');
    assert.ok(!reply.text.includes(wrongToken), '未授权响应体不得回显错误令牌');
  }

  // 3. 初始状态：门面已加载、首页、未播放；快照不得泄露媒体目录
  const initialState = await client.state();
  assert.equal(initialState.apiVersion, 1);
  assert.equal(initialState.page.testMode, true);
  assert.equal(initialState.page.page, '/index.html');
  assert.equal(initialState.page.playback.active, false);
  if (VIDEO_DIR) {
    assert.ok(!JSON.stringify(initialState).includes(VIDEO_DIR), '状态快照不得包含媒体目录路径');
  }

  // 4. 语义点击：设置打开/关闭（只按 data-testid 找元素并 click()）
  await client.action('click', { testId: 'btn-settings' });
  await client.waitFor((s) => s.page.layers.top === 'settingsMask');
  await client.action('click', { testId: 'settings-close' });
  await client.waitFor((s) => s.page.layers.top === null);

  // 5. 加载视频并等待起播出画面
  await client.action('loadVideo', { path: VIDEO });
  const loaded = await client.waitFor(
    (s) => s.page.playback.active && !s.page.playback.loading && s.page.playback.name === VIDEO_NAME,
    { timeoutMs: 30000 }
  );
  const playing = await client.waitFor(
    (s) => s.page.playback.time > 0.2 && s.page.playback.width > 0,
    { timeoutMs: 15000 }
  );
  assert.equal(playing.page.playback.paused, false);
  if (VIDEO_DIR) assert.ok(!JSON.stringify(playing).includes(VIDEO_DIR), '播放状态不得包含媒体目录路径');
  assert.ok(playing.page.playback.time > 0, '播放时间应大于 0');

  // 6. 暂停 / 跳转 / 继续播放
  await client.action('pause', {});
  await client.waitFor((s) => s.page.playback.paused === true, { timeoutMs: 15000 });
  await client.action('seek', { seconds: 0.5 });
  await client.waitFor((s) => s.page.playback.time >= 0.3 && s.page.playback.time <= 2.5, { timeoutMs: 15000 });
  await client.action('play', {});
  await client.waitFor((s) => s.page.playback.time > 0.6, { timeoutMs: 15000 });

  // 7. 浮层语义动作
  const opened = await client.action('openLayer', { id: 'playlist' });
  assert.equal(opened.top, 'playlist');
  await client.waitFor((s) => s.page.layers.top === 'playlist');
  const closed = await client.action('closeLayer', {});
  assert.equal(closed.top, null);
  await client.waitFor((s) => s.page.layers.top === null);

  // 8. 并发请求全部成功（服务端串行化分发）
  const concurrent = await Promise.all([
    client.state(),
    client.state(),
    client.action('openLayer', { id: 'playlist' }),
    client.action('closeLayer', {}),
  ]);
  assert.equal(concurrent[0].apiVersion, 1);
  assert.equal(concurrent[1].apiVersion, 1);
  assert.ok(concurrent[2] && typeof concurrent[2] === 'object');
  assert.ok(concurrent[3] && typeof concurrent[3] === 'object');
  const afterConcurrent = await client.state();
  if (afterConcurrent.page.layers.top !== null) {
    await client.action('closeLayer', {});
    await client.waitFor((s) => s.page.layers.top === null);
  }

  // 9. 焦点不变：dumpsys window 的 mCurrentFocus 在两次 btn-playlist 点击前后保持一致
  const focusBefore = focusLine();
  await client.action('click', { testId: 'btn-playlist' });
  await client.waitFor((s) => s.page.layers.top === 'playlist');
  const focusDuring = focusLine();
  await client.action('click', { testId: 'btn-playlist' });
  await client.waitFor((s) => s.page.layers.top === null);
  const focusAfter = focusLine();
  const focusUnchanged = focusBefore === focusDuring && focusDuring === focusAfter;
  assert.equal(focusUnchanged, true, 'click 动作不得改变窗口焦点');

  // 10. 返回键：退出播放页回首页，应用仍然存活可响应
  await client.action('back', {});
  await client.waitFor((s) => s.page.playback.active === false, { timeoutMs: 15000 });
  const finalState = await client.state();
  assert.equal(finalState.apiVersion, 1);

  const summary = {
    apiVersion: health.apiVersion,
    buildKind: health.buildKind,
    unauthorized: unauthorized.map(String),
    testMode: initialState.page.testMode,
    playback: {
      name: loaded.page.playback.name,
      time: playing.page.playback.time,
      width: playing.page.playback.width,
      height: playing.page.playback.height,
      paused: playing.page.playback.paused,
    },
    focusUnchanged,
    concurrency: true,
    backOk: true,
  };
  console.log('SMOKE_PASS ' + JSON.stringify(summary));
})().catch((error) => {
  console.error('SMOKE_FAIL ' + (error && error.message ? error.message : String(error)));
  process.exit(1);
});
