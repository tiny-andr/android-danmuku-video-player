const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 打开文件夹后「从第一集自动开播」的回归检查（npm run check:folder）。
// 做法：从 index.html 里把 folderStartIndex 纯函数抠出来跑断言，测的是真实代码而不是副本。
//
// 防的回归：
//   1) 打开文件夹后停在列表不动，要用户再点一下 —— 有剧集就必须返回 0（进播放态，从第一集起播）。
//   2) 空目录 / 扫描失败也返回 0 —— 会去播一个不存在的第 0 集，必须返回 -1（只显示空列表）。
//   3) 接线漏了：pick_folder 入口或拖入文件夹的分支没走 openFolderAndPlay / folderStartIndex。

const html = fs.readFileSync(path.join(__dirname, '../bplayer-android/ui/index.html'), 'utf8');

/** 从源码里抠出一个 `function name(...) {...}` 的完整文本（跳过字符串与注释）。 */
function extractFn(text, name) {
  const at = text.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('index.html 里找不到 ' + name + '()：文件夹自动开播决策没有被抽成可测的纯函数');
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

const body = extractFn(html, 'folderStartIndex');
const { folderStartIndex } = vm.runInNewContext(body + '\n;({ folderStartIndex: folderStartIndex })');

let assertions = 0;
function equal(actual, expected, message) { assertions++; assert.equal(actual, expected, message); }

// ---- 有剧集：从第一集（序号 0）开始 ----
equal(folderStartIndex([{ path: 'a.mp4' }]), 0);
equal(folderStartIndex([{ path: 'a.mp4' }, { path: 'b.mp4' }, { path: 'c.mp4' }]), 0, '多集也只从第一集开始');
equal(folderStartIndex([1, 2, 3, 4, 5]), 0);

// ---- 空目录 / 扫描失败：不进播放态（-1）----
equal(folderStartIndex([]), -1, '空目录只显示列表，不播');
equal(folderStartIndex(null), -1, '扫描失败(null) 不能去播第 0 集');
equal(folderStartIndex(undefined), -1);
equal(folderStartIndex(''), -1, '空字符串没有 episodes 数组，返回 -1');

// ---- 接线：pick_folder 入口与拖入文件夹都走自动开播 ----
equal(html.includes('function openFolderAndPlay('), true, '必须有 openFolderAndPlay 统一流程');
equal(/await openFolderAndPlay\(dir\)/.test(html), true, '「打开文件夹」入口要点上自动开播');
equal(html.includes('folderStartIndex(scan.episodes)'), true, '扫完列表必须按 folderStartIndex 决定是否开播');
equal(html.includes('openFolderAndPlay: openFolderAndPlay'), true, '调试入口要暴露 openFolderAndPlay');
// 拖入文件夹分支：不能再是裸 loadPlaylist 就返回
equal(/st\.kind === 'dir'\)[\s\S]{0,600}?desktopLoadVideo\(scan\.episodes\[start\]\.path/.test(html), true, '拖入文件夹也要从第一集开播');
// 空目录只弹列表不进播放：start<0 时直接 return，不调 desktopLoadVideo
equal(/if \(start >= 0\)[\s\S]{0,200}?desktopLoadVideo/.test(html), true);

console.log('Folder autoplay: ' + assertions + ' assertions passed');
