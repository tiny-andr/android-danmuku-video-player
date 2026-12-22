(function () {
  "use strict";

  // 页面语义测试门面（bplayer-test-hook v1）。
  // 只把现有产品函数收拢成固定动作表 + 只读状态快照：不新增产品逻辑、不执行任意 JS 字符串、
  // 不按坐标/派发触摸；全部动作由原生 AndroidUI.testHookActive() 门控，非测试态一律 TEST_MODE_DISABLED。
  var ACTIONS = ["back", "loadVideo", "play", "pause", "seek", "next", "openLayer", "closeLayer", "click"];
  var TEST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
  var LAYER_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
  var MAX_PATH_LENGTH = 1024;
  var MAX_SEEK_SECONDS = 1e7;

  function fail(code, message) {
    var error = new Error(message);
    error.name = "TestHookError";
    error.code = code;
    return error;
  }

  function bridge() {
    try { return window.AndroidUI || null; } catch (error) { return null; }
  }

  function isActive() {
    try {
      var ui = bridge();
      return !!(ui && typeof ui.testHookActive === "function" && ui.testHookActive() === true);
    } catch (error) {
      return false;
    }
  }

  function pageDocument() {
    try { if (window.document) return window.document; } catch (error) {}
    try { return typeof document !== "undefined" ? document : null; } catch (error) { return null; }
  }

  function pageLocation() {
    try { if (window.location) return window.location; } catch (error) {}
    try { return typeof location !== "undefined" ? location : null; } catch (error) { return null; }
  }

  function finite(value, fallback) {
    var number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function basename(path) {
    if (typeof path !== "string") return "";
    var slash = path.lastIndexOf("/");
    return slash >= 0 ? path.slice(slash + 1) : path;
  }

  function playbackState() {
    try {
      var playback = window.AndroidPlayback;
      return playback
        ? { active: !!playback.active, loading: !!playback.loading }
        : { active: false, loading: false };
    } catch (error) {
      return { active: false, loading: false };
    }
  }

  function navigationTop() {
    try {
      var navigation = window.AndroidNavigation;
      if (!navigation) return null;
      var top = navigation.top;
      return typeof top === "string" ? top : null;
    } catch (error) {
      return null;
    }
  }

  function buildKind() {
    try {
      var ui = bridge();
      return ui && typeof ui.buildKind === "function" ? String(ui.buildKind() || "") : "";
    } catch (error) {
      return "";
    }
  }

  function orientationState() {
    try {
      var ui = bridge();
      return ui && typeof ui.orientationState === "function" ? String(ui.orientationState() || "") : "";
    } catch (error) {
      return "";
    }
  }

  function mpvState() {
    var debug = "";
    try {
      var mpv = window.AndroidMpv;
      if (mpv && typeof mpv.debug === "function") debug = String(mpv.debug() || "");
    } catch (error) {}
    var stats = {};
    try {
      if (typeof window.__bplayerMpvStats === "function") {
        var value = window.__bplayerMpvStats();
        if (value && typeof value === "object" && !Array.isArray(value)) stats = value;
      }
    } catch (error) {}
    return { debug: debug, stats: stats };
  }

  function snapshot() {
    var playback = playbackState();
    var path = "";
    try {
      var desktop = window.__BplayerDesktop;
      if (desktop && typeof desktop.currentPath === "string") path = desktop.currentPath;
    } catch (error) {}
    var art = currentArt();
    var video = art && art.video ? art.video : null;
    var location = pageLocation();
    var mpv = mpvState();
    var appVersion = "";
    try {
      if (typeof window.__BplayerAppVersion === "string") appVersion = window.__BplayerAppVersion;
    } catch (error) {}
    return {
      testMode: isActive(),
      page: location && typeof location.pathname === "string" ? location.pathname : "",
      build: buildKind(),
      appVersion: appVersion,
      playback: {
        active: playback.active,
        loading: playback.loading,
        name: basename(path),
        network: path.indexOf("/@network/") === 0,
        time: finite(video && video.currentTime, 0),
        duration: finite(video && video.duration, 0),
        paused: video ? !!video.paused : true,
        width: finite(video && video.videoWidth, 0),
        height: finite(video && video.videoHeight, 0),
        eof: !!(video && video.ended)
      },
      layers: { top: navigationTop() },
      orientation: orientationState(),
      mpv: { debug: mpv.debug, stats: mpv.stats }
    };
  }

  function currentArt() {
    try {
      var bplayer = window.Bplayer;
      return bplayer && bplayer.art ? bplayer.art : null;
    } catch (error) {
      return null;
    }
  }

  function requireArt() {
    var art = currentArt();
    if (!art) throw fail("PLAYER_NOT_READY", "播放器未就绪");
    return art;
  }

  function argsObject(args) {
    if (args === undefined || args === null) return {};
    if (typeof args !== "object" || Array.isArray(args)) throw fail("INVALID_ARGS", "args 必须是对象");
    return args;
  }

  function layerId(value) {
    if (typeof value !== "string" || !LAYER_ID_PATTERN.test(value)) {
      throw fail("INVALID_ARGS", "id 格式不合法");
    }
    return value;
  }

  async function actionBack() {
    var back = null;
    try { back = window.__aAndroidBack; } catch (error) {}
    if (typeof back !== "function") throw fail("NOT_READY", "返回键处理不可用");
    try {
      back();
    } catch (error) {
      throw fail("NOT_READY", "返回键处理不可用");
    }
    return { handled: true, top: navigationTop() };
  }

  async function actionLoadVideo(args) {
    var path = args.path;
    if (typeof path !== "string" || path.length < 1 || path.length > MAX_PATH_LENGTH || /[\u0000-\u001f\u007f]/.test(path)) {
      throw fail("INVALID_ARGS", "path 必须是 1–1024 字符且不含控制字符");
    }
    var desktop = null;
    try { desktop = window.__BplayerDesktop || null; } catch (error) { desktop = null; }
    if (!desktop || typeof desktop.loadVideo !== "function") throw fail("NOT_READY", "页面门面未就绪");
    try {
      await desktop.loadVideo(path, null);
    } catch (error) {
      // 不回显底层异常文本：可能带完整媒体路径。
      throw fail("INTERNAL", "加载视频失败");
    }
    return { name: basename(path), active: playbackState().active };
  }

  async function actionPlay() {
    var art = requireArt();
    if (typeof art.play !== "function") throw fail("PLAYER_NOT_READY", "播放器未就绪");
    try {
      await art.play();
    } catch (error) {
      throw fail("INTERNAL", "播放器操作失败");
    }
    return { paused: art.video ? !!art.video.paused : false };
  }

  async function actionPause() {
    var art = requireArt();
    if (typeof art.pause !== "function") throw fail("PLAYER_NOT_READY", "播放器未就绪");
    try {
      await art.pause();
    } catch (error) {
      throw fail("INTERNAL", "播放器操作失败");
    }
    return { paused: art.video ? !!art.video.paused : true };
  }

  async function actionSeek(args) {
    var seconds = args.seconds;
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0 || seconds > MAX_SEEK_SECONDS) {
      throw fail("INVALID_ARGS", "seconds 必须是 0 到 1e7 的有限数");
    }
    var art = requireArt();
    try {
      art.currentTime = seconds;
    } catch (error) {
      throw fail("PLAYER_NOT_READY", "播放器未就绪");
    }
    return { time: seconds };
  }

  async function actionNext() {
    var next = null;
    try { next = window.__BplayerNextEpisode; } catch (error) {}
    if (typeof next !== "function") throw fail("NOT_READY", "下一集不可用");
    try {
      return { advanced: !!next() };
    } catch (error) {
      throw fail("NOT_READY", "下一集不可用");
    }
  }

  async function actionOpenLayer(args) {
    var id = layerId(args.id);
    var navigation = null;
    try { navigation = window.AndroidNavigation || null; } catch (error) { navigation = null; }
    if (!navigation || typeof navigation.open !== "function") throw fail("NOT_READY", "浮层导航未就绪");
    try {
      navigation.open(id);
    } catch (error) {
      throw fail("NOT_READY", "浮层导航未就绪");
    }
    if (navigationTop() !== id) throw fail("UNKNOWN_LAYER", "未知浮层：" + id);
    return { top: id };
  }

  async function actionCloseLayer(args) {
    var id = args.id;
    if (id !== undefined && id !== null) layerId(id);
    var navigation = null;
    try { navigation = window.AndroidNavigation || null; } catch (error) { navigation = null; }
    if (!navigation || typeof navigation.close !== "function") throw fail("NOT_READY", "浮层导航未就绪");
    var closed;
    try {
      closed = id ? navigation.close(id) : navigation.close();
    } catch (error) {
      throw fail("NOT_READY", "浮层导航未就绪");
    }
    return { closed: !!closed, top: navigationTop() };
  }

  function elementVisible(element) {
    var rect = null;
    try {
      if (element && typeof element.getBoundingClientRect === "function") rect = element.getBoundingClientRect();
    } catch (error) {
      rect = null;
    }
    var width = rect && typeof rect.width === "number"
      ? rect.width
      : finite(element && (element.offsetWidth !== undefined ? element.offsetWidth : element.width), 0);
    var height = rect && typeof rect.height === "number"
      ? rect.height
      : finite(element && (element.offsetHeight !== undefined ? element.offsetHeight : element.height), 0);
    return width > 0 && height > 0;
  }

  function elementDisabled(element) {
    if (!element) return true;
    if (element.disabled === true || element.hidden === true) return true;
    var aria = null;
    try {
      if (typeof element.getAttribute === "function") aria = element.getAttribute("aria-disabled");
    } catch (error) {}
    if (aria === "true" || element.ariaDisabled === true || element["aria-disabled"] === "true") return true;
    try {
      if (element.classList && typeof element.classList.contains === "function" && element.classList.contains("is-disabled")) return true;
    } catch (error) {}
    return false;
  }

  async function actionClick(args) {
    var testId = args.testId;
    if (typeof testId !== "string" || !TEST_ID_PATTERN.test(testId)) {
      throw fail("INVALID_ARGS", "testId 格式不合法");
    }
    var document = pageDocument();
    if (!document || typeof document.querySelector !== "function") throw fail("NOT_READY", "页面文档未就绪");
    var element = null;
    try {
      element = document.querySelector('[data-testid="' + testId + '"]');
    } catch (error) {
      element = null;
    }
    if (!element) throw fail("NOT_FOUND", "找不到控件：" + testId);
    if (!elementVisible(element) || elementDisabled(element) || typeof element.click !== "function") {
      throw fail("NOT_INTERACTABLE", "控件不可交互：" + testId);
    }
    try {
      element.click();
    } catch (error) {
      throw fail("NOT_INTERACTABLE", "控件不可交互：" + testId);
    }
    var tag = "";
    try { tag = typeof element.tagName === "string" ? element.tagName.toLowerCase() : ""; } catch (error) {}
    var id = "";
    try { id = typeof element.id === "string" ? element.id : ""; } catch (error) {}
    return { testId: testId, tag: tag, id: id };
  }

  var handlers = {
    back: actionBack,
    loadVideo: actionLoadVideo,
    play: actionPlay,
    pause: actionPause,
    seek: actionSeek,
    next: actionNext,
    openLayer: actionOpenLayer,
    closeLayer: actionCloseLayer,
    click: actionClick
  };

  async function act(name, args) {
    if (!isActive()) throw fail("TEST_MODE_DISABLED", "测试口未启用");
    if (typeof name !== "string" || !name) throw fail("UNKNOWN_ACTION", "未知动作");
    if (name === "state") return snapshot();
    if (!Object.prototype.hasOwnProperty.call(handlers, name)) throw fail("UNKNOWN_ACTION", "未知动作：" + name);
    return await handlers[name](argsObject(args));
  }

  function dispatch(id, name, argsJson) {
    function reply(envelope) {
      try {
        var ui = bridge();
        if (ui && typeof ui.testHookReply === "function") {
          ui.testHookReply(String(id), JSON.stringify(envelope));
        }
      } catch (error) {}
    }
    Promise.resolve().then(function () {
      var args = {};
      if (argsJson !== undefined && argsJson !== null && argsJson !== "") {
        try {
          args = JSON.parse(String(argsJson));
        } catch (error) {
          throw fail("INVALID_ARGS", "argsJson 不是合法 JSON");
        }
      }
      return act(name, args);
    }).then(function (result) {
      reply({ ok: true, result: result === undefined ? null : result });
    }, function (error) {
      var code = error && typeof error.code === "string" ? error.code : "INTERNAL";
      var message = error && error.message ? String(error.message) : "动作执行失败";
      reply({ ok: false, error: { code: code, message: message.slice(0, 300) } });
    });
  }

  window.__bplayerTest = {
    version: 1,
    actions: ACTIONS.slice(),
    active: isActive,
    snapshot: snapshot,
    act: act,
    dispatch: dispatch
  };
})();
