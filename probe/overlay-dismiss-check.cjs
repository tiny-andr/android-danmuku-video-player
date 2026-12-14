const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 「点画面空白处收起浮层」判定（npm run check:dismiss）。
// 从真实的 ui/android-dismiss.js 跑，测的是线上代码；假元素只需要实现 closest()。

const ui = path.join(__dirname, '../bplayer-android/ui');
const context = vm.createContext({ window: {} });
vm.runInContext(fs.readFileSync(path.join(ui, 'android-dismiss.js'), 'utf8'), context);
const dismiss = context.window.AndroidOverlayDismiss;
const shell = fs.readFileSync(path.join(ui, 'android-shell.js'), 'utf8');
const html = fs.readFileSync(path.join(ui, 'index.html'), 'utf8');
const gestures = fs.readFileSync(path.join(ui, 'android-gestures.js'), 'utf8');

let assertions = 0;
function equal(actual, expected, message) { assertions++; assert.equal(actual, expected, message); }

// 极简元素：parent 上溯，closest 支持逗号分隔的 .class / #id / tag / [role=button]。
function element(tag, options, parent) {
  const node = {
    tag, parent,
    id: options.id || '',
    classes: options.classes || [],
    role: options.role || '',
    closest(selector) {
      const parts = selector.split(',').map(value => value.trim());
      let current = this;
      while (current) {
        for (const part of parts) {
          if (part.startsWith('.') && current.classes.includes(part.slice(1))) return current;
          if (part.startsWith('#') && current.id === part.slice(1)) return current;
          if (part === '[role=button]' && current.role === 'button') return current;
          if (!part.startsWith('.') && !part.startsWith('#') && !part.startsWith('[') && current.tag === part) return current;
        }
        current = current.parent;
      }
      return null;
    }
  };
  return node;
}
function stageTarget(children) {
  const stage = element('div', { id: 'stage' }, null);
  let node = stage;
  for (const child of children) { node = element(child.tag || 'div', child, node); }
  return node;
}

// ---- 白名单：九个浮层，播放列表必须在里面（用户明确要求） ----
const layers = ['mInfo', 'playlist', 'audioPanel', 'subtitlePanel', 'danmakuPanel',
  'blockPanel', 'densityPanel', 'danmaku', 'playerSettings'];
for (const id of layers) equal(dismiss.dismissible(id), true, id + ' 必须可点空白收起');
equal(layers.every(id => dismiss.layers.includes(id)), true, 'layers 清单覆盖全部浮层');
equal(dismiss.dismissible('settingsMask'), false, '设置页有自己的遮罩，不并入空白收起');
equal(dismiss.dismissible('updateMask'), false);
equal(dismiss.dismissible(''), false);
equal(dismiss.dismissible(null), false);

// ---- 空白判定 ----
equal(dismiss.blank(stageTarget([])), true, '画面本身算空白');
equal(dismiss.blank(stageTarget([{ tag: 'video' }])), true, '视频区域算空白');
equal(dismiss.blank(stageTarget([{ classes: ['art-bottom'] }, { tag: 'div' }])), false, '控制栏内不算空白');
equal(dismiss.blank(stageTarget([{ classes: ['art-settings'] }, { tag: 'div' }])), false, '齿轮面板内不算空白');
equal(dismiss.blank(stageTarget([{ classes: ['mDanControls'] }, { tag: 'div' }])), false, '弹幕设置面板内不算空白');
equal(dismiss.blank(stageTarget([{ tag: 'button' }])), false, '按钮不算空白');
equal(dismiss.blank(stageTarget([{ role: 'button', tag: 'div' }])), false, 'role=button 不算空白');
equal(dismiss.blank(element('button', {}, null)), false, '不在画面里的按钮不算');
equal(dismiss.blank(element('div', { id: 'mTop' }, null)), false, '顶栏不算空白');
equal(dismiss.blank(null), false);
equal(dismiss.blank(undefined), false);
equal(dismiss.blank('video'), false, '非元素目标直接拒绝');

// 首页（播放列表出现在首页时也要能收起）：空白算，最近播放条目不算。
const home = element('div', { id: 'mHome' }, null);
equal(dismiss.blank(home), true, '首页空白处算空白');
equal(dismiss.blank(element('div', { classes: ['mRecentRow'] }, home)), false, '最近播放条目不算空白');
equal(dismiss.blank(element('button', {}, home)), false, '首页按钮不算空白');

// ---- 接线：shell 用捕获阶段吞掉这一下再 clear；手势层不能抢走画面点击 ----
const handlerAt = shell.indexOf('document.addEventListener("click", function (event) {');
const handlerEnd = shell.indexOf('}, true);', handlerAt);
const handler = handlerAt >= 0 && handlerEnd > handlerAt ? shell.slice(handlerAt, handlerEnd) : '';
equal(handler.includes('window.AndroidOverlayDismiss'), true, 'shell 要接 android-dismiss.js');
equal(handler.includes('AndroidOverlayDismiss.blank(event.target)'), true, 'shell 用统一空白判定');
equal(handler.includes('navigation.clear();'), true, '点空白收起整组浮层');
equal(handler.includes('event.preventDefault(); event.stopPropagation();'), true, '这一下不能再触发播放/暂停');
equal(handler.includes('AndroidOverlayDismiss.dismissible(top)'), true, '只对白名单浮层生效');
equal(html.indexOf('<script src="android-dismiss.js">') > 0 &&
  html.indexOf('<script src="android-dismiss.js">') < html.indexOf('<script src="android-shell.js">'), true, '模块要在 shell 之前加载');
equal(gestures.includes('#player .art-setting-show'), true, '齿轮面板打开时手势层要让路');
equal(gestures.includes('.mDanControls.is-config-open'), true, '弹幕设置面板打开时手势层要让路');

console.log('Overlay dismiss: ' + assertions + ' assertions passed');
