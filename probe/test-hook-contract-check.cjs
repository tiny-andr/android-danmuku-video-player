const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 测试口防漂移守卫（npm run check:test-hooks 的最后一环）：
// 门面动作表 = 文档动作表；端点/令牌/extra/16 个服务端错误码/CLI 退出码齐全；
// cdp-eval 默认端口 9223；package.json 挂接完整；AGENTS.md 已记录；设备/客户端脚本不含坐标/输入注入。

const root = path.join(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const facade = read('bplayer-android/ui/bplayer-test-hook.js');
const docs = read('docs/test-hooks.md');
const cdp = read('probe/cdp-eval.js');
const pkg = JSON.parse(read('bplayer-android/package.json'));
const agents = read('AGENTS.md');

// 1) 门面动作表恰为 9 个
const actionMatch = /var\s+ACTIONS\s*=\s*\[([^\]]*)\]/.exec(facade);
assert.ok(actionMatch, 'ui/bplayer-test-hook.js 里找不到 ACTIONS 数组');
const actions = Array.from(actionMatch[1].matchAll(/"([^"]+)"/g), (m) => m[1]);
const expectedActions = ['back', 'loadVideo', 'play', 'pause', 'seek', 'next', 'openLayer', 'closeLayer', 'click'];
assert.deepEqual(actions, expectedActions);

// 2) 每个动作在文档动作表里有一行 `| \`name\` |`
for (const name of actions) {
  assert.ok(docs.includes('| `' + name + '` |'), 'docs/test-hooks.md 缺少动作表行：| `' + name + '` |');
}

// 3) 端点 / 令牌 / Intent extras 齐全
for (const needle of ['/v1/health', '/v1/state', '/v1/action', 'X-BPlayer-Test-Token', 'bplayerTestToken', 'bplayerTestPort']) {
  assert.ok(docs.includes(needle), 'docs/test-hooks.md 缺少：' + needle);
}

// 4) 全部 16 个服务端错误码
const serverCodes = [
  'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'METHOD_NOT_ALLOWED', 'BAD_REQUEST', 'PAYLOAD_TOO_LARGE',
  'BUSY', 'NOT_READY', 'ACTION_TIMEOUT', 'UNKNOWN_ACTION', 'INVALID_ARGS', 'UNKNOWN_LAYER',
  'NOT_INTERACTABLE', 'PLAYER_NOT_READY', 'TEST_MODE_DISABLED', 'INTERNAL',
];
for (const code of serverCodes) {
  assert.ok(docs.includes('`' + code + '`'), 'docs/test-hooks.md 缺少服务端错误码：' + code);
}

// 5) 文档还须覆盖客户端本地码、CLI 退出码、15 个 data-testid 与安全红线
for (const localCode of ['NO_TOKEN', 'UNREACHABLE', 'TIMEOUT', 'BAD_RESPONSE', 'API_VERSION']) {
  assert.ok(docs.includes(localCode), 'docs/test-hooks.md 缺少客户端本地码：' + localCode);
}
for (const code of ['0', '2', '3', '4', '5', '6']) {
  assert.ok(new RegExp('(^|[^0-9])' + code + '([^0-9]|$)').test(docs), 'docs/test-hooks.md 缺少退出码 ' + code);
}
const testIds = [
  'btn-open-video', 'btn-open-folder', 'btn-playlist', 'btn-settings', 'settings-close',
  'btn-subtitle-entry', 'btn-audio-entry', 'btn-danmaku-entry', 'btn-block-entry', 'subtitle-delay-reset',
  'btn-update-action', 'btn-update-cancel', 'player-back', 'player-rotate', 'ctl-next',
];
for (const testId of testIds) {
  assert.ok(docs.includes('`' + testId + '`'), 'docs/test-hooks.md 缺少 data-testid：' + testId);
}
assert.ok(docs.includes('TEST_HOOKS'), 'docs/test-hooks.md 缺少 TEST_HOOKS 门禁说明');
assert.ok(docs.includes('debug') && docs.includes('release'), 'docs/test-hooks.md 必须说明 debug/release 门禁');
assert.ok(docs.includes('127.0.0.1'), 'docs/test-hooks.md 必须说明仅回环监听');

// 6) cdp-eval 默认端口标准化
assert.ok(cdp.includes("'9223'"), "probe/cdp-eval.js 默认端口应为 '9223'");
assert.ok(!cdp.includes('9222'), 'probe/cdp-eval.js 不得再出现旧端口 9222');

// 7) package.json 挂接
assert.ok(pkg.scripts && pkg.scripts.check, 'package.json 缺少 check 脚本');
assert.ok(pkg.scripts.check.includes('check:test-hooks'), 'package.json check 必须包含 check:test-hooks');
assert.ok(pkg.scripts.check.trim().endsWith('check:test-hooks'), 'check:test-hooks 必须挂在 check 末尾');
assert.ok(pkg.scripts['check:test-hooks'], 'package.json 缺少 check:test-hooks 脚本');
assert.ok(pkg.scripts['check:test-hooks'].includes('test-hook-contract-check.cjs'), 'check:test-hooks 必须包含 test-hook-contract-check.cjs');
for (const check of ['test-id-contract-check.cjs', 'test-hook-gate-check.cjs', 'test-hook-facade-check.cjs', 'test-hook-client-check.cjs']) {
  assert.ok(pkg.scripts['check:test-hooks'].includes(check), 'check:test-hooks 缺少 ' + check);
}

// 8) AGENTS.md 记录新模块与测试口坑
assert.ok(agents.includes('bplayer-test-hook.js'), 'AGENTS.md 必须记录 bplayer-test-hook.js');
assert.ok(agents.includes('TestControlServer'), 'AGENTS.md 必须记录 TestControlServer');
assert.ok(agents.includes('bplayerTestToken'), 'AGENTS.md 必须记录 bplayerTestToken 门禁');

// 9) 设备/启动/客户端脚本不得按坐标或注入输入
const scripts = [
  'probe/test-hook-smoke.cjs',
  'probe/test-hook-gate.cjs',
  'probe/test-hook-run.ps1',
  'probe/bplayer-test-client.cjs',
];
const forbidden = [
  [/adb[^\r\n]*\binput\b/i, 'adb ... input'],
  [/Input\.dispatchTouchEvent/, 'Input.dispatchTouchEvent'],
  [/Input\.dispatchMouseEvent/, 'Input.dispatchMouseEvent'],
  [/shell\s+input/i, 'shell input'],
];
for (const relative of scripts) {
  const text = read(relative);
  for (const [pattern, label] of forbidden) {
    assert.ok(!pattern.test(text), relative + ' 不得包含 ' + label);
  }
}

console.log('Test hook contract: passed');
