const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 无外挂时字幕兜底链的回归检查（npm run check:subtitle-fallback）。
// 做法：从 index.html 里把 chooseSubtitleFallback 纯函数抠出来跑断言，测的是真实代码。
//
// 防的回归（2026-12-13 按桌面版 autoMountSubtitle 逐条对齐）：
//   1) 内嵌 default 文本轨优先，其次位图 default 轨，再次「唯一一条内嵌文本」，最后任意位图。
//      ——注意位图 default 排在「唯一内嵌文本」之前，这是桌面版的真实顺序。
//   2) 多条内嵌文本都没标 default 时**不能替用户随便挑一条**（桌面版规则），必须落到位图兜底
//      或直接 null（静默）。
//   3) 语言偏好只在同组内做并列 tie-break，不改变兜底链结构。

const html = fs.readFileSync(path.join(__dirname, '../bplayer-android/ui/index.html'), 'utf8');

function extractFn(text, name) {
  const at = text.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('index.html 里找不到 ' + name + '()：兜底链没有被抽成可测的纯函数');
  const open = text.indexOf('{', at);
  let depth = 0, mode = null;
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

const body = extractFn(html, 'chooseSubtitleFallback');
const { chooseSubtitleFallback } = vm.runInNewContext(body + '\n;({ chooseSubtitleFallback: chooseSubtitleFallback })');

let assertions = 0;
const eq = (a, b, m) => { assertions++; assert.equal(a, b, m); };
const langAuto = () => 'auto';
const pick = (cands, preferred, langOf) => {
  const r = chooseSubtitleFallback(cands, preferred || 'auto', langOf || langAuto);
  return r ? r.ref || r : null;
};
const T = (ref, def) => ({ ref, bitmap: false, default: !!def });
const B = (ref, def) => ({ ref, bitmap: true, default: !!def });

// ---- 1) 内嵌 default 文本优先 ----
eq(pick([T('t1', true), T('t2', false)]), 't1');
eq(pick([T('t1', false), T('t2', true)]), 't2');

// ---- 2) 位图 default 排在「唯一内嵌文本」之前（桌面版真实顺序）----
eq(pick([T('onlyText', false), B('bmpDefault', true)]), 'bmpDefault', '位图 default 先于唯一内嵌文本');
// 无位图 default 时，唯一内嵌文本才轮到
eq(pick([T('onlyText', false), B('bmpNodefault', false)]), 'onlyText', '没有 default 位图时，唯一内嵌文本兜底');

// ---- 3) 多条文本都没 default：不替用户选，落到位图兜底 / null ----
eq(pick([T('a', false), T('b', false)]), null, '多条文本都没 default → 不瞎选，静默');
eq(pick([T('a', false), T('b', false), B('bmp', false)]), 'bmp', '多条文本无 default 时用任意位图兜底');

// ---- 4) 唯一一条内嵌文本（含 default 与否）----
eq(pick([T('solo', false)]), 'solo');
eq(pick([T('solo', true)]), 'solo');

// ---- 5) 只有位图 ----
eq(pick([B('p1', false), B('p2', false)]), 'p1', '只有位图时取第一条');

// ---- 6) 空 / 无候选 ----
eq(pick([]), null);
eq(pick([T('ext-like', false)].filter(() => false)), null);

// ---- 7) 语言偏好只在同组内 tie-break ----
const langOf = (c) => c.lang || 'auto';
eq(pick([{ ref: 'zh', bitmap: false, default: true, lang: 'zh-Hans' }, { ref: 'en', bitmap: false, default: true, lang: 'en' }], 'en', langOf), 'en', '两条都 default 时语言偏好命中者优先');
eq(pick([{ ref: 'zh', bitmap: false, default: true, lang: 'zh-Hans' }, { ref: 'en', bitmap: false, default: true, lang: 'en' }], 'ja', langOf), 'zh', '偏好未命中时回退第一条');

// ---- 8) 接线：autoMountSubtitle 确实走这条纯函数，且分类用 codec 判位图 ----
eq(html.includes('chooseSubtitleFallback(cands'), true, 'autoMountSubtitle 必须调用 chooseSubtitleFallback');
eq(html.includes('function subItemIsExternal('), true);
eq(html.includes('function subItemIsBitmap('), true);
eq(/subItemIsBitmap[\s\S]{0,120}MPV_IMAGE_SUB_CODECS/.test(html), true, 'mpv 位图判定必须看 codec');

console.log('Subtitle fallback: ' + assertions + ' assertions passed');
