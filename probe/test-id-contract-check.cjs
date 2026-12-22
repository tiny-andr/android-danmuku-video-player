const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 控件名契约检查（npm run check:test-hooks 的一环）：
// 15 个 data-testid 必须齐全、各出现一次、挂在正确控件上；页面门面脚本必须跟在 android-shell.js 之后。

const ui = path.join(__dirname, '../bplayer-android/ui');
const html = fs.readFileSync(path.join(ui, 'index.html'), 'utf8');
const shell = fs.readFileSync(path.join(ui, 'android-shell.js'), 'utf8');

const staticIds = [
  ['btnOpenVideo', 'btn-open-video'],
  ['btnOpenFolder', 'btn-open-folder'],
  ['btnPlaylist', 'btn-playlist'],
  ['btnSettings', 'btn-settings'],
  ['settingsClose', 'settings-close'],
  ['btnSubtitleEntry', 'btn-subtitle-entry'],
  ['btnAudioEntry', 'btn-audio-entry'],
  ['btnDanmakuEntry', 'btn-danmaku-entry'],
  ['btnBlockEntry', 'btn-block-entry'],
  ['subtitleDelayReset', 'subtitle-delay-reset'],
  ['btnUpdateAction', 'btn-update-action'],
  ['btnUpdateCancel', 'btn-update-cancel'],
];

const shellIds = [
  ['mBack', 'player-back'],
  ['mRotateBtn', 'player-rotate'],
];

function count(text, needle) {
  let total = 0;
  let from = 0;
  while (true) {
    const at = text.indexOf(needle, from);
    if (at < 0) return total;
    total++;
    from = at + needle.length;
  }
}

for (const [id, testId] of staticIds) {
  const needle = `data-testid="${testId}"`;
  assert.equal(count(html, needle), 1, `index.html 里 ${needle} 必须恰好出现一次`);
  const tag = html.match(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`));
  assert.ok(tag, `index.html 找不到 id="${id}" 的标签`);
  assert.ok(tag[0].includes(needle), `id="${id}" 的同一标签内必须带 ${needle}`);
  assert.ok(tag[0].indexOf(`id="${id}"`) < tag[0].indexOf(needle), `${needle} 应写在 id="${id}" 之后`);
}

for (const [id, testId] of shellIds) {
  const needle = `data-testid="${testId}"`;
  assert.equal(count(shell, needle), 1, `android-shell.js 里 ${needle} 必须恰好出现一次`);
  const tag = shell.match(new RegExp(`<button[^>]*\\bid="${id}"[^>]*>`));
  assert.ok(tag, `android-shell.js 找不到 id="${id}" 的按钮`);
  assert.ok(tag[0].includes(needle), `id="${id}" 的同一标签内必须带 ${needle}`);
}

// 动态创建的下一集按钮
const ctlNext = /setAttribute\(\s*["']data-testid["']\s*,\s*["']ctl-next["']\s*\)/g;
assert.equal((html.match(ctlNext) || []).length, 1, 'mountNextControl 里 ctl-next 的 setAttribute 必须恰好一次');
const ctlAt = html.indexOf("btn.id = 'ctlNext'");
assert.ok(ctlAt >= 0, '找不到 mountNextControl 的 btn.id = \'ctlNext\'');
const ctlMatch = ctlNext.exec(html);
assert.ok(ctlMatch && ctlMatch.index > ctlAt, 'ctl-next 的 setAttribute 必须写在 btn.id = \'ctlNext\' 之后');

// 页面门面脚本必须在 android-shell.js 之后加载
const shellScript = html.indexOf('<script src="android-shell.js"></script>');
const hookScript = html.indexOf('<script src="bplayer-test-hook.js"></script>');
assert.ok(shellScript >= 0, 'index.html 缺少 android-shell.js 脚本');
assert.ok(hookScript > shellScript, 'index.html 必须加载 bplayer-test-hook.js 且位于 android-shell.js 之后');
assert.equal(count(html, '<script src="bplayer-test-hook.js"></script>'), 1, 'bplayer-test-hook.js 只能加载一次');

// 总清单：12 静态 + 2 模板 + 1 动态 = 15
const all = [...staticIds.map(([, testId]) => testId), ...shellIds.map(([, testId]) => testId), 'ctl-next'];
assert.equal(new Set(all).size, 15, 'testid 清单应恰为 15 个且不重复');

console.log('Test id contract: 15 testids passed');
