/*!
 * android-native-player.js — libmpv 播放层与 Artplayer 的接线。
 *
 * 解码和渲染都在原生（libmpv → SurfaceView，位于 WebView 之下），本文件只做三件事：
 *   1. 给 Artplayer 一个「假 video」：时间轴从 AndroidMpv 桥读，媒体事件自己发；
 *   2. 把打开/播放/暂停/跳转/倍速/音量转发回原生；
 *   3. 让弹幕、进度条、控制条按原来的逻辑工作 —— 弹幕插件一行都不用改。
 *
 * 时间轴走 push 模式：每 250ms 把 mpv 的状态推给垫片，垫片在两次推送之间按倍速外推，
 * 并在 seek 期间丢弃陈旧帧。rAF 每帧同步跨语言拉取也能用，但没有必要。
 */
(function (root) {
  'use strict';

  var bridge = root.AndroidMpv;
  var timeline = root.AndroidNativeTimeline;
  if (!bridge || !timeline) return;

  var shim = null;
  var timer = null;
  var lastPush = { time: -1, duration: -1, paused: null, eof: false };
  // 上一次已知的画面宽度，用来判断「尺寸刚刚变得可用」这一次跃变
  var lastWidth = 0;
  // mpv 开着 keep-open=yes：播到片尾文件不卸载，END_FILE 也就不会来（__mpvEndFile 等不到），
  // 「播完」只能靠 eof-reached 的跃变自己补一发 ended，否则前端的循环方式再全也只是停在最后一帧。
  // open()/close() 里先置真：上一部残留的 eof-reached 不能把刚打开的新片直接顶到下一集。
  var eofSent = true;
  // 过早 EOF 恢复的节流时间戳。网络读流中断时 mpv 可能提前报 eof-reached，若不加以区分
  // 会被当成「播完」按循环方式回到 0 —— 这就是「网络片播 3 秒回开头死循环」的直接原因。
  var eofGuardAt = 0;
  function sendEnded() {
    if (eofSent) return;
    eofSent = true;
    shim.emit('ended');
  }

  function makeProvider() {
    return {
      time: function () { return bridge.timePos(); },
      duration: function () { return bridge.duration(); },
      paused: function () { return bridge.paused(); },
      seek: function (t) { bridge.seekTo(t); },
      play: function () { bridge.play(); },
      pause: function () { bridge.pause(); },
      rate: function (v) {
        if (arguments.length) { bridge.setRate(v); return v; }
        return bridge.rate();
      },
      volume: function (v) {
        if (arguments.length) { bridge.setVolume(v * 100); return v; }
        return bridge.volume() / 100;
      },
      width: function () { return bridge.videoWidth(); },
      height: function () { return bridge.videoHeight(); }
    };
  }

  function ensure() {
    if (shim) return shim;
    shim = timeline.create({
      provider: makeProvider(),
      log: root.__bplayerVerbose ? function (m) { console.log(m); } : null
    });
    timer = setInterval(pushState, 250);
    return shim;
  }

  // ---- 缓冲 / 静帧指示 ----
  // 两个信号给「缓冲中 / 加载中」：
  //   1) mpv 的 paused-for-cache（明确在等数据）→ 缓冲中；
  //   2) 在播、没到片尾、时长已知，但媒体播放时钟真的冻住 ≥1.5s → 加载中。
  // 关键：判断「画面还在动」必须用很小的阈值（30ms）。以前用的是
  // `Math.abs(time - lastPush.time) > 0.25`，而状态轮询正好是 250ms —— 正常 1x 播放
  // 每格媒体时间推进 ≈0.25s（24p 还是 0.208/0.209），永远不满足 `> 0.25`，被当成
  // 「卡住了」，连续 6 格（1.5s）就误弹「加载中」。实测本地 1080p 每 25s 误闪 5 次、
  // 4K60 误闪 1 次，而媒体时钟全程平顺（最大偏差 81/122ms）——纯属误报。
  // 现在改用「相对上一次真正移动」的媒体时间推进 >30ms 才算在动，并且按墙钟累计
  // 「真正静止」的时长，采样间隔抖动不会再把正常播放误判成卡住。
  var bufferEl = null;
  var bufferShown = false;
  // bufferSince：本次连续 paused-for-cache 的起始墙钟毫秒（0=不在缓冲）。
  // lastMoveTime：上一次观测到媒体时间推进时的媒体时间（秒，-1=还没有基准）。
  // lastMoveWall：那次推进对应的墙钟毫秒。
  var indicator = { bufferSince: 0, lastMoveTime: -1, lastMoveWall: 0 };
  function resetIndicator() {
    indicator.bufferSince = 0;
    indicator.lastMoveTime = -1;
    indicator.lastMoveWall = 0;
  }

  /**
   * 缓冲/静帧判定的纯函数：只看入参，不碰 DOM、不读外部变量，方便单测直接抠出来跑
   * （probe/buffer-indicator-check.cjs 从本文件提取并断言）。
   *   state : {bufferSince, lastMoveTime, lastMoveWall}
   *   sample: {now, time, paused, eof, duration, caching}
   * 返回新 state 与应显示项：'buffer' 缓冲中 / 'stall' 加载中 / null 不显示。
   */
  function bufferIndicatorStep(state, sample) {
    var BUFFER_SHOW_DELAY = 400;   // paused-for-cache 持续多久才显示「缓冲中」
    var STALL_SHOW_DELAY = 1500;   // 媒体时钟静止多久才显示「加载中」
    var MOVE_EPSILON = 0.03;       // 媒体时间推进超过 30ms 才算「在动」
    var bufferSince = state.bufferSince;
    var lastMoveTime = state.lastMoveTime;
    var lastMoveWall = state.lastMoveWall;
    var now = sample.now;
    var time = sample.time;
    var moved = lastMoveTime < 0 || Math.abs(time - lastMoveTime) > MOVE_EPSILON;
    if (moved) { lastMoveTime = time; lastMoveWall = now; }
    var playing = !sample.paused && !sample.eof && sample.duration > 0;
    // 暂停 / 片尾 / 时长未知时时钟本来就不该走，不累计静帧，也不该报卡住。
    if (!playing) lastMoveWall = now;
    var show = null;
    if (sample.caching) {
      if (!bufferSince) bufferSince = now;
      if (now - bufferSince >= BUFFER_SHOW_DELAY) show = 'buffer';
    } else {
      bufferSince = 0;
      if (playing && lastMoveWall > 0 && now - lastMoveWall >= STALL_SHOW_DELAY) show = 'stall';
    }
    return { bufferSince: bufferSince, lastMoveTime: lastMoveTime, lastMoveWall: lastMoveWall, show: show };
  }

  function ensureBufferEl() {
    if (bufferEl) return bufferEl;
    var doc = root.document;
    var style = doc.createElement('style');
    style.textContent =
      '.apl-buffer{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);' +
      'z-index:200004;pointer-events:none;display:flex;flex-direction:column;align-items:center;' +
      'gap:10px;padding:16px 22px;border-radius:14px;background:rgba(0,0,0,.62);color:#fff;' +
      'font-size:15px;line-height:1.4;text-align:center;max-width:min(80vw,320px)}' +
      '.apl-buffer[hidden]{display:none!important}' +
      '.apl-buffer-spin{width:26px;height:26px;border-radius:50%;' +
      'border:3px solid rgba(255,255,255,.25);border-top-color:#fff;' +
      'animation:apl-buffer-spin .8s linear infinite}' +
      '@keyframes apl-buffer-spin{to{transform:rotate(360deg)}}' +
      '.apl-buffer-sub{font-size:12px;color:rgba(255,255,255,.72)}';
    (doc.head || doc.documentElement).appendChild(style);
    var el = doc.createElement('div');
    el.className = 'apl-buffer';
    el.hidden = true;
    var spin = doc.createElement('div');
    spin.className = 'apl-buffer-spin';
    var text = doc.createElement('div');
    text.className = 'apl-buffer-text';
    var sub = doc.createElement('div');
    sub.className = 'apl-buffer-sub';
    el.appendChild(spin);
    el.appendChild(text);
    el.appendChild(sub);
    el._text = text;
    el._sub = sub;
    doc.body.appendChild(el);
    bufferEl = el;
    return el;
  }

  function showBuffer(text, sub) {
    var el = ensureBufferEl();
    if (el._text.textContent !== text) el._text.textContent = text;
    if (el._sub.textContent !== sub) el._sub.textContent = sub;
    if (el.hidden) el.hidden = false;
    bufferShown = true;
  }

  // 只负责把 DOM 收起来；判定状态在 resetIndicator() 里单独复位。
  function hideBuffer() {
    if (!bufferShown) return;
    bufferShown = false;
    if (bufferEl) bufferEl.hidden = true;
  }

  function updateBufferIndicator(time, paused, eof, duration) {
    // 加载面板还在的时候（#mLoading 200005）不需要再叠一个缓冲指示。
    var playback = root.AndroidPlayback;
    if (playback && playback.loading) { resetIndicator(); hideBuffer(); return; }
    var caching = false;
    try { caching = !!bridge.buffering(); } catch (e) { caching = false; }
    var r = bufferIndicatorStep(indicator, {
      now: Date.now(), time: time, paused: paused, eof: eof, duration: duration, caching: caching
    });
    indicator.bufferSince = r.bufferSince;
    indicator.lastMoveTime = r.lastMoveTime;
    indicator.lastMoveWall = r.lastMoveWall;
    if (r.show === 'buffer') {
      showBuffer('缓冲中…', '正在读取数据，请稍候');
    } else if (r.show === 'stall') {
      showBuffer('加载中…', '正在定位画面，请稍候');
    } else {
      hideBuffer();
    }
  }

  function pushState() {
    if (!shim) return;
    var duration = bridge.duration();
    var time = bridge.timePos();
    var paused = bridge.paused();
    var eof = bridge.eof();
    var moved = Math.abs(time - lastPush.time) > 0.25;
    // 缓冲指示必须在下面的提前 return 之前更新：缓冲时时间不动、mpv 也可能报 pause，
    // 提前 return 会让指示永远不更新。
    updateBufferIndicator(time, paused, eof, duration);
    // eof 一回落就重新武装：拖回片头、单集循环重播之后还得能再发一次 ended。
    if (!eof) eofSent = false;
    // 暂停且时间没动、时长也没变时不必重复推送：垫片已经冻结在暂停点上。
    if (paused && !eof && !moved && duration === lastPush.duration) return;
    lastPush.time = time;
    lastPush.duration = duration;
    lastPush.paused = paused;
    lastPush.eof = eof;
    var width = bridge.videoWidth();
    var height = bridge.videoHeight();
    shim.push({
      time: time,
      duration: duration,
      paused: paused,
      ended: eof,
      rate: bridge.rate(),
      width: width,
      height: height,
      bufferedEnd: duration
    });
    // keep-open=yes 下 END_FILE 不会来（见文件头），播完只能在这里补 ended。
    // 但网络片读流中断时 mpv 会「提前」报 eof-reached（实测《潘神》网络播放 ~4s 就 EOF，
    // 根因是 ~17MB 处一次坏读/断流）。此时若当"播完"，前端会按循环方式回到 0 → 3 秒回开头
    // 死循环。所以只有真正接近片尾（剩余 < 3s）才算播完；否则当作读流错误，就地回退 2 秒
    // 重试让 mpv 重新同步过去，最多 1 秒重试一次，绝不回 0。
    if (eof && duration > 0) {
      if (duration - time > 3) {
        if (Date.now() - eofGuardAt > 1000) {
          eofGuardAt = Date.now();
          try { bridge.seekTo(Math.max(0, time - 2)); bridge.play(); } catch (e) { }
        }
      } else {
        sendEnded();
      }
    }
    // 垫片的 canplay 只在 duration 出现的那一帧发过一次，而那一刻 width 常常还是 0
    // （mpv 的 width 要等 VO 配置完）。「进入播放页」的判据要求 videoWidth 非零，
    // 不补这一发就再也没有第二次机会 —— 表现就是声音已经在放、画面一直挂着「正在缓冲视频…」。
    if (width > 0 && lastWidth === 0) {
      lastWidth = width;
      shim.emit('loadedmetadata');
      shim.emit('canplay');
    }
    // 垫片在暂停态不发 timeupdate（弹幕循环要停），但进度条和时间显示只认这个事件：
    // 暂停中拖动进度条、或刚暂停时，得手动补一发，否则 UI 停在旧秒数上。
    if (paused && moved) shim.emitTimeupdate();
    // 画面尺寸/窗口方向都可能变，字幕位置每次推送时校准一次（内部有阈值去重）
    syncSubtitlePlacement();
  }

  /**
   * 把垫片接到一个已经构造好的 Artplayer 上。必须在 art.url 赋值之前调用，
   * 否则 art 已经往真 <video> 写过一次 src。
   */
  function attach() {
    ensure();
    shim.provider = makeProvider();
    root.__mpvFileLoaded = function () {
      pushState();
      shim.sync();
      // 让 art 重新按真实画面尺寸算矩形（方向、适应/裁剪都吃这个）
      shim.notifyResize();
      // track-list 到这一刻才完整（sub-auto=fuzzy 拉进来的外挂轨也在此刻出现），
      // 前端要靠这次回调重建字幕菜单并重跑自动挂载。
      if (root.__bplayerMpvFileLoaded) { try { root.__bplayerMpvFileLoaded(); } catch (error) { } }
    };
    root.__mpvEndFile = function (reason) {
      // mpv END_FILE: EOF=0, STOP=2, QUIT=3, ERROR=4
      if (reason === 0) {
        bridge.pause();
        sendEnded();
      }
      pushState();
    };
    return shim;
  }

  // 上一次设过的字幕位置百分比，避免每个 tick 都写一遍 property
  var lastSubPos = -1;
  // 上一次设过的字幕缩放系数，同上
  var lastSubScale = -1;

  /**
   * 把字幕钉在「视频画面」的底边，而不是窗口底边。
   *
   * mpv 的 `sub-pos` 是相对**窗口高度**的百分比，竖屏 letterbox 时画面只占中间一条，
   * 用 100 会把字幕塞进下方黑边。这里复刻老版 `AndroidSubtitleView.placement()` 的
   * contain 计算：画面按 min(窗口宽/视频宽, 窗口高/视频高) 缩放后居中，字幕底边取
   * 画面底边再上移 12px。
   */
  function syncSubtitlePlacement() {
    // 不再动态写 sub-pos：mpv 的 sub-pos 百分比基准是「视频画面」而不是窗口，
    // 100 就已经是画面底边。之前按窗口高度折算出 62（竖屏 letterbox），
    // 结果字幕被摆到画面中间 —— 这个换算本来就是错的。
    // 位置保持 mpv 默认（sub-pos=100，画面底部）。
  }

  /**
   * 软横屏：不改设备方向，把视频画面和弹幕层一起转 90°。
   *
   * Android 16/17 在 sw>=600dp 的屏幕上会直接丢弃 setRequestedOrientation，
   * 平板上的「横屏」只能这么做。只转画面层+弹幕层，控制条和顶栏保持竖持布局，
   * 所以不需要做触摸坐标映射（Chromium 自己处理 CSS transform 的命中测试）。
   */
  function setSoftLandscape(on) {
    var doc = root.document;
    var layer = doc.querySelector('.art-danmuku');
    if (on) {
      doc.body.classList.add('soft-rotate');
      if (layer) {
        layer.style.transform = 'rotate(90deg)';
        layer.style.transformOrigin = 'center center';
      }
      bridge.setVideoRotation(90);
    } else {
      doc.body.classList.remove('soft-rotate');
      if (layer) layer.style.transform = '';
      bridge.setVideoRotation(0);
    }
  }
  root.__softLandscape = setSoftLandscape;

  /** path 必须是 mpv 能直接打开的东西：绝对路径，或本机 Range 代理的 http URL。 */
  function open(path, startAt) {
    ensure();
    lastPush = { time: -1, duration: -1, paused: null, eof: false };
    lastWidth = 0;
    eofSent = true;
    eofGuardAt = 0;
    resetIndicator();
    hideBuffer(); // 上一部片残留的缓冲指示不能挂到新片上
    var ok = bridge.open(path, typeof startAt === 'number' ? startAt : -1);
    if (ok) {
      // Clear pause *before* mpv finishes loading: a pause that lands after loadfile but before
      // the file is ready leaves playback parked at 0 and the UI's 30 s load watchdog fires.
      bridge.play();
      shim.sync();
    }
    return ok;
  }

  function close() {
    bridge.stop();
    lastPush = { time: -1, duration: -1, paused: null, eof: false };
    lastWidth = 0;
    eofSent = true;
    eofGuardAt = 0;
    resetIndicator();
    hideBuffer();
    if (shim) shim.emit('pause');
  }

  // 播放页要让位给底下的 SurfaceView：页面背景转透明（CSS 见 index.html 的 body.aplaying），
  // 同时让原生把 mpv 层显示出来；离开播放再还原，免得最后一帧挂在首页下面。
  var wasActive = null;
  setInterval(function () {
    if (!root.document || !root.document.body) return;
    var active = !!(root.AndroidPlayback && root.AndroidPlayback.active);
    if (active === wasActive) return;
    wasActive = active;
    root.document.body.classList.toggle('aplaying', active);
    try {
      if (root.AndroidUI && root.AndroidUI.setVideoVisible) root.AndroidUI.setVideoVisible(active);
    } catch (e) { /* 桥还没注入 */ }
  }, 300);

  // ---- 调试统计浮层（真机排查丢帧 / 缓冲用）----
  // 调用 window.__bplayerToggleStats(true|false) 开关；只读 mpv 自带的统计，不参与播放。
  // 数据来源 AndroidMpv.stats()：丢帧数、显示帧率、解码帧率、缓存时长、hwdec、像素格式、码率。
  var statsEl = null;
  var statsTimer = null;
  function ensureStatsEl() {
    if (statsEl) return statsEl;
    var doc = root.document;
    var el = doc.createElement('div');
    el.className = 'apl-stats';
    el.style.cssText = 'position:fixed;left:8px;top:8px;z-index:200010;pointer-events:none;' +
      'font:11px/1.35 monospace;color:#cfe;background:rgba(0,0,0,.66);padding:6px 8px;' +
      'border-radius:8px;white-space:pre;display:none';
    doc.body.appendChild(el);
    statsEl = el;
    return el;
  }
  function statsFrame() {
    var el = statsEl;
    if (!el) return;
    var s = {};
    try { if (bridge.stats) s = JSON.parse(bridge.stats()); } catch (e) { s = {}; }
    function f(k) { var v = s[k]; return (v === undefined || v === '' || v === null) ? '-' : v; }
    el.textContent =
      'drop vo=' + f('vo-drop-frame-count') + ' dec=' + f('decoder-frame-drop-count') +
      ' late=' + f('vo-delayed-frame-count') + '\n' +
      'mistimed=' + f('mistimed-frame-count') + '\n' +
      'fps disp=' + f('display-fps') + ' cont=' + f('container-fps') + ' est=' + f('estimated-vf-fps') + '\n' +
      'cache=' + f('demuxer-cache-duration') + 's vbit=' + f('video-bitrate') + '\n' +
      'hwdec=' + f('hwdec-current') + ' pix=' + f('video-params/pixelformat');
  }
  function toggleStats(on) {
    var el = ensureStatsEl();
    var want = (on === undefined) ? (el.style.display === 'none') : !!on;
    el.style.display = want ? 'block' : 'none';
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    if (want) { statsFrame(); statsTimer = setInterval(statsFrame, 500); }
  }
  root.__bplayerToggleStats = toggleStats;
  root.__bplayerMpvStats = function () {
    try { return bridge.stats ? JSON.parse(bridge.stats()) : {}; } catch (e) { return {}; }
  };

  // 音轨面板的说明文字还是按「选中→转码→落盘 mka」写的；libmpv 下这套流程不存在了，
  // 不换掉的话用户会一直等一个不会出现的进度。
  var audioFoot = root.document && root.document.getElementById('audioFootNote');
  if (audioFoot) {
    audioFoot.textContent = '点击音轨即可切换，视频和弹幕保持不变。libmpv 直接解码每条音轨，' +
      '不转码、不生成缓存文件，切换立即生效。';
  }

  root.AndroidNativePlayer = {    /** 传给 Artplayer 的 option.proxy：让 art 用假 video 当渲染目标 */
    proxy: function () {
      return function () { return ensure().video; };
    },
    attach: attach,
    open: open,
    close: close,
    provider: makeProvider,
    sync: function () { pushState(); },
    seek: function (t) { return shim ? shim.seek(t) : 0; },
    state: function () { return shim ? shim.state : null; },
    stats: function () { return shim ? shim.stats : null; },
    /** 原生侧能力查询，供 UI 决定要不要显示入口 */
    tracks: function () {
      try { return JSON.parse(bridge.tracks() || '[]'); } catch (e) { return []; }
    },
    videoWidth: function () { return bridge.videoWidth(); },
    videoHeight: function () { return bridge.videoHeight(); },
    hwdec: function () { return bridge.hwdec(); },
    /** mpv 原生统计（丢帧/帧率/缓存/hwdec…），真机排查用 */
    mpvStats: function () {
      try { return bridge.stats ? JSON.parse(bridge.stats()) : {}; } catch (e) { return {}; }
    }
  };
})(window);
