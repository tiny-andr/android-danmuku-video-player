const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 循环方式决策的回归检查（npm run check:loop）。
// 做法：从 index.html 里把 isLoopMode / nextEpisodeIndex 两个纯函数抠出来跑断言，
// 测的是真实代码而不是副本 —— 改了 index.html 检查立刻跟着变。
//
// 防的回归：
//   1) 旧行为是「播完最后一集就停」。列表循环必须回到第一集，而不是什么都不做。
//   2) 随机播放不能挑回当前集（那等于单集循环，用户会以为随机没生效）。
//   3) 没有播放列表 / 当前片不在列表里时必须返回 -1（调用方据此原地重播），
//      不能返回 0 去播列表第一集 —— 那会莫名其妙换片。

const html = fs.readFileSync(path.join(__dirname, '../bplayer-android/ui/index.html'), 'utf8');

/** 从源码里抠出一个 `function name(...) {...}` 的完整文本（跳过字符串与注释）。 */
function extractFn(text, name) {
  const at = text.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('index.html 里找不到 ' + name + '()：循环决策没有被抽成可测的纯函数');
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

const body = ['isLoopMode', 'nextEpisodeIndex', 'manualNextIndex'].map(name => extractFn(html, name)).join('\n');
const { isLoopMode, nextEpisodeIndex, manualNextIndex } = vm.runInNewContext(body + '\n;({ isLoopMode: isLoopMode, nextEpisodeIndex: nextEpisodeIndex, manualNextIndex: manualNextIndex })');

let assertions = 0;
function equal(actual, expected, message) { assertions++; assert.equal(actual, expected, message); }

// ---- 白名单 ----
equal(isLoopMode('list'), true);
equal(isLoopMode('one'), true);
equal(isLoopMode('shuffle'), true);
equal(isLoopMode('off'), false);
equal(isLoopMode(undefined), false);

// ---- 列表循环：顺序 + 末集回到第一集 ----
equal(nextEpisodeIndex('list', 0, 3, 0), 1);
equal(nextEpisodeIndex('list', 1, 3, 0), 2);
equal(nextEpisodeIndex('list', 2, 3, 0), 0, '末集播完回到第一集（旧行为是停）');
equal(nextEpisodeIndex('list', 0, 1, 0), 0, '只有一集 → 调用方原地重播');

// ---- 单集循环 ----
equal(nextEpisodeIndex('one', 1, 5, 0), 1);
equal(nextEpisodeIndex('one', 4, 5, 0), 4, '末集也不换集');

// ---- 随机播放（rnd 是函数：检查里给确定值，生产里传 Math.random）----
const picks = [];
for (let i = 0; i < 200; i++) picks.push(nextEpisodeIndex('shuffle', 2, 5, () => (i % 10) / 10));
equal(picks.every(pick => pick !== 2), true, '随机播放从不挑回当前集');
equal(picks.every(pick => pick >= 0 && pick < 5), true, '随机播放只会落在列表范围内');
equal([...new Set(picks)].sort().join(','), '0,1,3,4', '随机播放覆盖除当前集外的每一集');
equal(nextEpisodeIndex('shuffle', 2, 5, () => 0), 0);
equal(nextEpisodeIndex('shuffle', 2, 5, () => 0.999999), 4);
equal(nextEpisodeIndex('shuffle', 2, 5, () => 1), 0, 'rnd 越界(1) 也不出范围');
equal(nextEpisodeIndex('shuffle', 2, 5, () => NaN), 0, 'rnd=NaN 也不出范围');
equal(nextEpisodeIndex('shuffle', 0, 3, () => 0.5), 2, '当前集是第 0 集');
equal(nextEpisodeIndex('shuffle', 2, 3, () => 0.5), 1, '当前集是末集');
equal(nextEpisodeIndex('shuffle', 0, 1, () => 0.3), 0, '只有一集 → 还是这一集');
let selfPicks = 0;
for (let i = 0; i < 1000; i++) if (nextEpisodeIndex('shuffle', 1, 4, Math.random) === 1) selfPicks++;
equal(selfPicks, 0, '真随机源 1000 次零次自挑');

// ---- 没有列表 / 当前片不在列表里：一律 -1（原地重播）----
equal(nextEpisodeIndex('list', 0, 0, 0), -1);
equal(nextEpisodeIndex('list', -1, 3, 0), -1);
equal(nextEpisodeIndex('list', 3, 3, 0), -1);
equal(nextEpisodeIndex('list', 0, undefined, 0), -1);

// ---- 未知档位按默认（列表循环）走 ----
equal(nextEpisodeIndex('off', 2, 3, 0), 0);
equal(nextEpisodeIndex(undefined, 0, 3, 0), 1);

// ---- 手动「下一集」：列表顺序，单集循环也真的换片，随机不含当前集 ----
equal(manualNextIndex('list', 0, 3, 0), 1);
equal(manualNextIndex('list', 2, 3, 0), 0, '手动下一集末集回到第一集');
equal(manualNextIndex('one', 1, 5, 0), 2, '手动点下一集在单集循环下也要换片');
equal(manualNextIndex('one', 4, 5, 0), 0, '单集循环末集手动下一集回到第一集');
equal(manualNextIndex('shuffle', 2, 5, () => 0), 0);
equal(manualNextIndex('shuffle', 2, 5, () => 0.999999), 4);
equal(manualNextIndex('shuffle', 2, 5, () => 0.5) !== 2, true, '随机下一集不挑回当前集');
equal(manualNextIndex('off', 0, 3, 0), 1, '未知档位按列表顺序');
equal(manualNextIndex('list', 0, 1, 0), -1, '只有一集 → 按钮不可用');
equal(manualNextIndex('list', 0, 0, 0), -1);
equal(manualNextIndex('list', -1, 3, 0), -1, '当前片不在列表里 → 按钮不可用');
equal(manualNextIndex('list', 3, 3, 0), -1);

// ---- 接线：控制栏「下一集」按钮 ----
equal(html.includes('window.__BplayerNextEpisode'), true, '手动下一集必须有独立入口');
equal(html.includes('window.__BplayerNextState'), true, '按钮可用性要有状态源');
equal(html.includes('mountNextControl()'), true, '下一集按钮必须挂进控制栏');
equal(html.includes("btn.id = 'ctlNext'"), true);
equal(html.includes('__bplayerRefreshNext'), true, '换集/载入列表后要刷新按钮置灰状态');
equal(html.includes('manualNextIndex(appSettings.loop'), true, '手动下一集走 manualNextIndex');

// ---- 接线：齿轮菜单入口、换集不弹提示、提示改挂左上角 ----
equal(html.includes('mountLoopSetting();'), true, '循环方式必须挂进齿轮菜单（art.setting.add）');
equal(html.includes('art.setting.add('), true);
equal(html.includes('nextEpisodeIndex(appSettings.loop'), true, '播完去向必须走循环方式');
equal(html.includes("toast('自动播放下一集：'"), false, '自动换集不弹提示');
equal(html.includes("toast('已自动加载同名弹幕"), false, '自动配对弹幕不弹提示');
equal(html.includes('当前目录下找不到同名弹幕文件'), false, '没配到同名弹幕不弹提示');
equal(html.includes("toast('已加载播放列表"), false, '扫目录不弹提示');
equal(/\.toast-stack \{[^}]*translate\(-50%, -50%\)/.test(html), false, '提示不再压在画面正中');

console.log('Loop mode: ' + assertions + ' assertions passed');
