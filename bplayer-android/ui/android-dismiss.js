/* 播放页浮层的「点画面空白处收起」判定。
 *
 * 浮在视频/首页之上的面板没有遮罩层，点击会直接落到播放器上：Artplayer 把它当成
 * 播放/暂停，手势层把它当成单击切控制栏，面板本身却不会关。这里只负责两个纯判断，
 * 事件接线在 android-shell.js（捕获阶段吞掉这一下，避免连带的播放/暂停）。
 *
 * 收紧范围：只认画面区域（播放页 #stage、首页 #mHome）。顶栏、面板自身、控制栏、
 * 进度条、齿轮/弹幕设置面板和按钮输入控件都不算空白。
 */
(function () {
  "use strict";

  // 会浮在画面上的层（AndroidNavigation 的注册 id）。
  var LAYERS = [
    "mInfo",          // 信息卡
    "playlist",       // 播放列表抽屉（播放页与首页都算）
    "audioPanel",     // 音轨
    "subtitlePanel",  // 字幕
    "danmakuPanel",   // 载入弹幕
    "blockPanel",     // 弹幕屏蔽
    "densityPanel",   // 弹幕密度
    "danmaku",        // 弹幕插件设置面板
    "playerSettings"  // Artplayer 齿轮面板
  ];

  // 面板内、控制条、按钮类控件：点到这些不收起（它们自己会处理点击）。
  var BLOCKERS = ".art-bottom,.art-settings,.art-contextmenus,.mDanControls," +
    "button,input,select,textarea,a,[role=button],.mRecentRow";

  function dismissible(id) {
    return !!id && LAYERS.indexOf(id) >= 0;
  }

  function blank(target) {
    if (!target || typeof target.closest !== "function") return false;
    if (!target.closest("#stage") && !target.closest("#mHome")) return false;
    if (target.closest(BLOCKERS)) return false;
    return true;
  }

  window.AndroidOverlayDismiss = {
    dismissible: dismissible,
    blank: blank,
    layers: LAYERS.slice()
  };
})();
