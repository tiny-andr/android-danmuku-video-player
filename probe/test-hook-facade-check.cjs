const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 页面语义门面（bplayer-test-hook v1）纯 Node 检查：vm 里加载真实 ui/bplayer-test-hook.js，
// 注入假 window/document 与假产品全局，验证门控、快照、9 个动作、错误码与回包协议。

const facadePath = path.join(__dirname, '../bplayer-android/ui/bplayer-test-hook.js');
const source = fs.readFileSync(facadePath, 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeElement(options = {}) {
  const el = {
    tagName: options.tagName || 'BUTTON',
    id: options.id || '',
    disabled: !!options.disabled,
    classes: options.classes || [],
    attrs: options.attrs || {},
    clicks: 0,
    width: options.width === undefined ? 120 : options.width,
    height: options.height === undefined ? 48 : options.height,
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
    getBoundingClientRect() { return { width: this.width, height: this.height, x: 0, y: 0, left: 0, top: 0, right: this.width, bottom: this.height }; },
    classList: { contains(name) { return el.classes.indexOf(name) >= 0; } },
    click() { el.clicks++; },
  };
  return el;
}

function load(options = {}) {
  const replies = [];
  const calls = { back: 0, next: 0, loadVideo: [] };
  const layers = new Set(options.layers || []);
  let top = options.top !== undefined ? options.top : null;
  const video = { currentTime: 1.25, duration: 30, paused: false, videoWidth: 1920, videoHeight: 1080, ended: false };
  const playback = { active: true, loading: false };
  const desktop = {
    currentPath: options.currentPath !== undefined ? options.currentPath : '/sdcard/Private/secret-name.mp4',
    loadVideo(path, extra) {
      calls.loadVideo.push([path, extra]);
      if (options.loadVideoThrows) return Promise.reject(new Error('cannot open ' + path));
      playback.active = true;
      desktop.currentPath = path;
      return Promise.resolve();
    },
  };
  const navigation = {
    open(id) { if (layers.has(id)) top = id; },
    close(id) {
      if (!top) return false;
      if (id && top !== id) return false;
      top = null;
      return true;
    },
    get top() { return top; },
  };
  const elements = options.elements || {};
  const document = {
    querySelector(selector) {
      const match = /^\[data-testid="([^"]+)"\]$/.exec(selector);
      return match && Object.prototype.hasOwnProperty.call(elements, match[1]) ? elements[match[1]] : null;
    },
  };
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.document = document;
  sandbox.location = { pathname: '/index.html' };
  sandbox.AndroidNavigation = navigation;
  sandbox.AndroidPlayback = playback;
  sandbox.__BplayerDesktop = desktop;
  sandbox.__BplayerAppVersion = '0.2.9';
  sandbox.__bplayerMpvStats = options.statsThrows
    ? function () { throw new Error('no stats'); }
    : function () { return { 'time-pos': '1.25' }; };
  sandbox.AndroidMpv = { debug() { return 'vo=gpu configured=yes'; } };
  sandbox.__aAndroidBack = function () { calls.back++; return true; };
  sandbox.__BplayerNextEpisode = function () { calls.next++; return options.nextResult !== false; };
  sandbox.Bplayer = { get art() { return sandbox.__art; } };
  sandbox.__art = options.noArt ? null : {
    video,
    currentTime: 0,
    play() { video.paused = false; return Promise.resolve(); },
    pause() { video.paused = true; return Promise.resolve(); },
  };
  if (options.androidUI !== null) {
    sandbox.AndroidUI = {
      testHookActive: options.missingTestHookActive
        ? undefined
        : function () {
          if (options.activeThrows) throw new Error('boom');
          return options.active !== false;
        },
      testHookReply(id, payload) {
        replies.push({ id, payload });
      },
      buildKind() { return 'debug 1222-0210'; },
      orientationState() { return 'override= shape=landscape requested=2 config=1 autoRotate=1 sw=845'; },
    };
  }
  if (options.missingBack) delete sandbox.__aAndroidBack;
  if (options.missingNext) delete sandbox.__BplayerNextEpisode;
  if (options.missingNavigation) delete sandbox.AndroidNavigation;
  if (options.missingDesktop) delete sandbox.__BplayerDesktop;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'bplayer-test-hook.js' });
  return {
    sandbox, facade: sandbox.__bplayerTest, replies, calls, video, playback, desktop, navigation, elements,
    setArt(art) { sandbox.__art = art; },
  };
}

async function expectError(promise, code) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, '预期 reject，错误码 ' + code);
  assert.equal(caught.code, code, '错误码不符：' + caught.message);
  return caught;
}

(async () => {
  // ---- 静态：无坐标/触摸注入、无 eval ----
  for (const forbidden of ['elementFromPoint', 'Input.dispatch', 'dispatchTouchEvent', 'eval(', 'new Function']) {
    assert.ok(!source.includes(forbidden), '门面源码不得包含 ' + forbidden);
  }
  assert.ok(source.includes('"use strict"'), '门面必须是 strict IIFE');

  // ---- 门控：AndroidUI 缺失 / false / 抛异常 ----
  {
    const h = load({ androidUI: null });
    assert.equal(h.facade.active(), false);
    assert.equal(plain(h.facade.snapshot()).testMode, false);
    assert.equal(h.facade.version, 1);
    assert.deepEqual(plain(h.facade.actions), ['back', 'loadVideo', 'play', 'pause', 'seek', 'next', 'openLayer', 'closeLayer', 'click']);
    await expectError(h.facade.act('back', {}), 'TEST_MODE_DISABLED');
    assert.equal(h.calls.back, 0);
  }
  {
    const h = load({ active: false });
    assert.equal(h.facade.active(), false);
    assert.equal(plain(h.facade.snapshot()).testMode, false);
    await expectError(h.facade.act('back', {}), 'TEST_MODE_DISABLED');
    assert.equal(h.calls.back, 0);
  }
  {
    const h = load({ activeThrows: true });
    assert.equal(h.facade.active(), false);
    assert.equal(plain(h.facade.snapshot()).testMode, false);
    await expectError(h.facade.act('pause', {}), 'TEST_MODE_DISABLED');
  }
  {
    const h = load({ missingTestHookActive: true });
    assert.equal(h.facade.active(), false);
    await expectError(h.facade.act('back', {}), 'TEST_MODE_DISABLED');
  }

  // ---- 快照 ----
  {
    const h = load({ top: 'playlist' });
    assert.equal(h.facade.active(), true);
    const snap = plain(h.facade.snapshot());
    assert.equal(snap.testMode, true);
    assert.equal(snap.page, '/index.html');
    assert.equal(snap.build, 'debug 1222-0210');
    assert.equal(snap.appVersion, '0.2.9');
    assert.deepEqual(snap.playback, {
      active: true, loading: false, name: 'secret-name.mp4', network: false,
      time: 1.25, duration: 30, paused: false, width: 1920, height: 1080, eof: false,
    });
    assert.equal(snap.layers.top, 'playlist');
    assert.equal(snap.orientation, 'override= shape=landscape requested=2 config=1 autoRotate=1 sw=845');
    assert.equal(snap.mpv.debug, 'vo=gpu configured=yes');
    assert.deepEqual(snap.mpv.stats, { 'time-pos': '1.25' });
    assert.ok(!JSON.stringify(snap).includes('/sdcard/Private'), '快照不得泄露完整路径');
    assert.ok(!JSON.stringify(snap).includes('secret-name.mp4/'), 'name 只能是 basename');
  }
  {
    const h = load({ currentPath: '/@network/source-id/folder/net.mp4', statsThrows: true });
    const snap = plain(h.facade.snapshot());
    assert.equal(snap.playback.name, 'net.mp4');
    assert.equal(snap.playback.network, true);
    assert.deepEqual(snap.mpv.stats, {});
    assert.ok(!JSON.stringify(snap).includes('/@network/source-id'), '快照不得泄露网络路径/源 id');
  }
  {
    const h = load({ currentPath: '', noArt: true });
    h.playback.active = false;
    const snap = plain(h.facade.snapshot());
    assert.equal(snap.playback.active, false);
    assert.equal(snap.playback.name, '');
    assert.equal(snap.playback.network, false);
    assert.equal(snap.playback.time, 0);
    assert.equal(snap.playback.paused, true);
  }

  // ---- click 动作 ----
  {
    const elements = {
      'btn-settings': fakeElement({ id: 'btnSettings' }),
      'zero-both': fakeElement({ width: 0, height: 0 }),
      'zero-width': fakeElement({ width: 0 }),
      'zero-height': fakeElement({ height: 0 }),
      disabled: fakeElement({ disabled: true }),
      'aria-disabled': fakeElement({ attrs: { 'aria-disabled': 'true' } }),
      'class-disabled': fakeElement({ classes: ['is-disabled'] }),
      'div-click': fakeElement({ tagName: 'DIV', id: 'ctlNext' }),
    };
    const h = load({ elements });
    for (const bad of ['../x', 'A', '', 'a b', 'x'.repeat(65), undefined, 12]) {
      await expectError(h.facade.act('click', { testId: bad }), 'INVALID_ARGS');
    }
    await expectError(h.facade.act('click', { testId: 'missing' }), 'NOT_FOUND');
    for (const id of ['zero-both', 'zero-width', 'zero-height', 'disabled', 'aria-disabled', 'class-disabled']) {
      await expectError(h.facade.act('click', { testId: id }), 'NOT_INTERACTABLE');
      assert.equal(elements[id].clicks, 0, id + ' 被禁用/不可见时不能被点击');
    }
    const result = plain(await h.facade.act('click', { testId: 'btn-settings' }));
    assert.deepEqual(result, { testId: 'btn-settings', tag: 'button', id: 'btnSettings' });
    assert.equal(elements['btn-settings'].clicks, 1);
    const divResult = plain(await h.facade.act('click', { testId: 'div-click' }));
    assert.deepEqual(divResult, { testId: 'div-click', tag: 'div', id: 'ctlNext' });
    assert.equal(elements['div-click'].clicks, 1);
  }

  // ---- openLayer / closeLayer ----
  {
    const h = load({ layers: ['playlist', 'settingsMask'] });
    await expectError(h.facade.act('openLayer', { id: 'nope' }), 'UNKNOWN_LAYER');
    assert.equal(h.navigation.top, null);
    for (const bad of ['1playlist', '../x', '', 'play-list', undefined]) {
      await expectError(h.facade.act('openLayer', { id: bad }), 'INVALID_ARGS');
    }
    assert.deepEqual(plain(await h.facade.act('openLayer', { id: 'playlist' })), { top: 'playlist' });
    assert.equal(h.navigation.top, 'playlist');
    assert.deepEqual(plain(await h.facade.act('closeLayer', {})), { closed: true, top: null });
    assert.equal(h.navigation.top, null);
    await h.facade.act('openLayer', { id: 'settingsMask' });
    await expectError(h.facade.act('closeLayer', { id: '1bad' }), 'INVALID_ARGS');
    assert.deepEqual(plain(await h.facade.act('closeLayer', { id: 'settingsMask' })), { closed: true, top: null });
    assert.equal(h.navigation.top, null);
  }
  {
    const h = load({ missingNavigation: true });
    await expectError(h.facade.act('openLayer', { id: 'playlist' }), 'NOT_READY');
    await expectError(h.facade.act('closeLayer', {}), 'NOT_READY');
  }

  // ---- play / pause / seek ----
  {
    const h = load({ noArt: true });
    await expectError(h.facade.act('play', {}), 'PLAYER_NOT_READY');
    await expectError(h.facade.act('pause', {}), 'PLAYER_NOT_READY');
    await expectError(h.facade.act('seek', { seconds: 1 }), 'PLAYER_NOT_READY');
  }
  {
    const h = load();
    assert.deepEqual(plain(await h.facade.act('play', {})), { paused: false });
    assert.equal(h.video.paused, false);
    assert.deepEqual(plain(await h.facade.act('pause', {})), { paused: true });
    assert.equal(h.video.paused, true);
    for (const bad of [-1, NaN, Infinity, '1', null, undefined, 1e7 + 1]) {
      await expectError(h.facade.act('seek', { seconds: bad }), 'INVALID_ARGS');
    }
    assert.deepEqual(plain(await h.facade.act('seek', { seconds: 0.5 })), { time: 0.5 });
    assert.equal(h.sandbox.__art.currentTime, 0.5);
    assert.deepEqual(plain(await h.facade.act('seek', { seconds: 0 })), { time: 0 });
    assert.deepEqual(plain(await h.facade.act('seek', { seconds: 1e7 })), { time: 1e7 });
  }

  // ---- loadVideo ----
  {
    const h = load();
    for (const bad of [undefined, '', 123, 'x\n.mp4', 'x\u0000.mp4', 'a'.repeat(1025)]) {
      await expectError(h.facade.act('loadVideo', { path: bad }), 'INVALID_ARGS');
    }
    assert.equal(h.calls.loadVideo.length, 0);
    const result = plain(await h.facade.act('loadVideo', { path: '/sdcard/Download/bplayer-fixtures/smoke.mp4' }));
    assert.deepEqual(result, { name: 'smoke.mp4', active: true });
    assert.deepEqual(plain(h.calls.loadVideo), [['/sdcard/Download/bplayer-fixtures/smoke.mp4', null]]);
  }
  {
    const h = load({ loadVideoThrows: true });
    const error = await expectError(h.facade.act('loadVideo', { path: '/sdcard/Private/secret-name.mp4' }), 'INTERNAL');
    assert.ok(!String(error.message).includes('/sdcard/Private'), '错误消息不得回显完整媒体路径');
  }
  {
    const h = load({ missingDesktop: true });
    await expectError(h.facade.act('loadVideo', { path: '/sdcard/a.mp4' }), 'NOT_READY');
  }

  // ---- next / back ----
  {
    const h = load({ layers: ['playlist'], top: 'playlist' });
    assert.deepEqual(plain(await h.facade.act('next', {})), { advanced: true });
    assert.equal(h.calls.next, 1);
    assert.deepEqual(plain(await h.facade.act('back', {})), { handled: true, top: 'playlist' });
    assert.equal(h.calls.back, 1);
  }
  {
    const h = load({ nextResult: false });
    assert.deepEqual(plain(await h.facade.act('next', {})), { advanced: false });
  }
  {
    const h = load({ missingNext: true, missingBack: true });
    await expectError(h.facade.act('next', {}), 'NOT_READY');
    await expectError(h.facade.act('back', {}), 'NOT_READY');
  }
  {
    const h = load();
    await expectError(h.facade.act('nope', {}), 'UNKNOWN_ACTION');
  }

  // ---- dispatch 回包协议 ----
  {
    const h = load({ elements: { 'btn-settings': fakeElement({ id: 'btnSettings' }) } });
    h.facade.dispatch('id-1', 'pause', '{}');
    await flush();
    assert.equal(h.replies.length, 1);
    assert.equal(h.replies[0].id, 'id-1');
    assert.deepEqual(JSON.parse(h.replies[0].payload), { ok: true, result: { paused: true } });

    h.facade.dispatch('id-2', 'state', '{}');
    await flush();
    const stateReply = JSON.parse(h.replies[1].payload);
    assert.equal(h.replies[1].id, 'id-2');
    assert.equal(stateReply.ok, true);
    assert.equal(stateReply.result.testMode, true);
    assert.equal(stateReply.result.playback.name, 'secret-name.mp4');
    assert.ok(!h.replies[1].payload.includes('/sdcard/Private'));

    h.facade.dispatch('id-3', 'nope', '{}');
    await flush();
    const unknownReply = JSON.parse(h.replies[2].payload);
    assert.equal(unknownReply.ok, false);
    assert.equal(unknownReply.error.code, 'UNKNOWN_ACTION');

    h.facade.dispatch('id-4', 'back', 'not-json');
    await flush();
    const badJsonReply = JSON.parse(h.replies[3].payload);
    assert.equal(badJsonReply.ok, false);
    assert.equal(badJsonReply.error.code, 'INVALID_ARGS');
    assert.equal(h.calls.back, 0);

    h.facade.dispatch('id-5', 'click', JSON.stringify({ testId: 'btn-settings' }));
    await flush();
    assert.deepEqual(JSON.parse(h.replies[4].payload), { ok: true, result: { testId: 'btn-settings', tag: 'button', id: 'btnSettings' } });
    assert.equal(h.replies.length, 5);
  }
  {
    const h = load({ active: false });
    h.facade.dispatch('id-4', 'back', '{}');
    await flush();
    assert.equal(h.replies.length, 1);
    const reply = JSON.parse(h.replies[0].payload);
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'TEST_MODE_DISABLED');
    assert.equal(h.calls.back, 0);
  }
  {
    const h = load();
    delete h.sandbox.AndroidUI.testHookReply;
    h.facade.dispatch('id-x', 'back', '{}');
    await flush();
    assert.equal(h.calls.back, 1, '回包通道缺失时动作仍执行，异常被吞掉');
  }

  console.log('Test hook facade: passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
