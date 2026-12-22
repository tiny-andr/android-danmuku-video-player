# AGENTS.md

> **改完代码、验证通过后立刻维护本文件（AGENTS.md）——不要等提交。** 新增模块写进 §4「模块实现」，新踩的坑写进 §7「注意的坑」，行为有变就同步改已有描述。提交前再复核一遍，确保描述与最终代码一致。

本仓库是基于 Tauri 2 + WebView 的 Android 视频弹幕播放器。目标是播放本地与网络存储视频、自动加载同名弹幕与外挂字幕，并按手机习惯组织界面。

## 1. 改动范围

- 所有改动只允许落在当前项目目录内。
- 构建产物、依赖与调试文件均保留在当前项目目录内。

## 2. 目录

```
bplayer-android/
  ui/                     前端与移动端交互
    index.html            主界面与播放逻辑
    android-shell.js      手机壳：启动页、播放页顶栏、信息卡、方向/沉浸式桥
    android-storage.js    文件浏览器、网络连接表单、存储命令路由
    android-navigation.js Overlay stack, task invalidation and scroll anchors
    android-dismiss.js   点画面空白处收起播放页浮层（白名单 + 空白命中判定）
    android-sidecars.js   Bounded text decoding, subtitle normalization and language preferences
    android-subtitle-view.js Atomic text-track loading, safe rendering and per-video timing
    android-audio.js      Owned native audio tasks and staged external-audio synchronization
    android-file-order.js 自然文件名、修改时间和类型排序
    android-thumbnails.js 可见项封面调度、取消与最近播放缓存读取
    android-gestures.js   播放区域亮度/媒体音量、双击跳转与触摸锁仲裁
    android-player-tools.js 续播、锁屏、适应/裁剪与原生音频会话接线
    android-resume-store.js 断点记录的本地/网络路径存储
    vendor/               Artplayer、弹幕插件等
  src-tauri/
    src/lib.rs            Rust 命令（扫描目录、配对弹幕、读字幕、探测 MKV 音轨等）
    tauri.conf.json       frontendDist=../ui，assetProtocol 放行 /sdcard /storage
    tauri                 无扩展名 Node shim（Gradle 的 rust 任务需要）
    gen/android/          Tauri 生成的 Android 工程（MainActivity.kt、Manifest 在此）
  scripts/                构建辅助脚本（stage-apk.mjs 复制 APK 并生成 dist/latest.json）
  package.json            `npm run android:build`
probe/
  cdp-eval.js             CDP 求值小工具（调试 WebView 用）
research/
  android-port-research.md  移植调研、设备能力、阶段记录
```

## 3. 架构要点

- **前端**：`index.html` 承载播放核心，`android-shell.js` 在它之前加载，负责手机布局与交互；不要重写播放器核心，优先复用现有 DOM/事件（如 `#btnOpenVideo`、`#btnAudioEntry`、`#btnBlockEntry`、`#settingsMask`、`#infobar` 的数值节点）。
- **选文件**：`window.__aInvoke` 拦截 `pick_video` / `pick_folder`，交由 `android-storage.js` 打开触摸文件浏览器。本地真实路径通过 asset 协议播放；`/@network/<id>/...` 虚拟路径通过原生网络桥与本机 Range 媒体代理播放。2026-12-13（同步桌面 9799942）：`pick_folder` 选完目录、扫出剧集列表后**立刻从第 1 集开播**，播放列表浮层照旧滑出——统一走 `openFolderAndPlay()` + 纯函数 `folderStartIndex()`（`npm run check:folder` / `probe/folder-autoplay-check.cjs` 单测）；空目录只弹列表不进播放态，扫描被更新的操作取代（`loadPlaylist` 返回 null）时整段作废。拖入文件夹走同一套逻辑。
- **Rust / audio commands**: Rust 只剩本地扫描与文本读取（`fs_stat` / `scan_folder` / `list_dir` / `scan_subtitles` / `pair_danmaku` / `read_text` / `read_bytes` / `pick_*` / `app_version` 及若干空实现桩）。**音轨探测、转码、内嵌字幕抽取、PGS 渲染全部随 0.2.0 下线**——libmpv 直接解码每一条音轨、libass 直接渲染每一条字幕轨（见 §4.9），`android-audio.js` 的 `probe()`/`select()` 在 mpv 模式下走 `track-list` + `setAid`。
- **原生桥**：`MainActivity.kt` 通过 `AndroidUI` 提供沉浸式、按视频尺寸选择方向、播放常亮、窗口亮度、媒体音量与退出能力。亮度只改当前窗口，退出播放恢复系统亮度；音量使用 Android 媒体音量，不用网页音量伪装。**所有注入 WebView 的 `@JavascriptInterface` 桥都必须用 `trustedPage()`（scheme=http、host=tauri.localhost、port=-1/80）校验调用页来源**，否则外部网页被加载进 WebView 时能驱动原生能力（2026-12-14 安全审查修复了 `AndroidMpv`/`AndroidUI` 的整体漏查）。
  Native and top Back share `window.__aAndroidBack()`: touch-lock/resume decision, file-browser hierarchy, loading/pending-task cancellation, top overlay, playback origin, then app exit. Playback must restore its launch origin, not hard-code home or derive a directory from the media path. `__aAndroidBack()` 恒返回 true（退出应用是 JS 自己调 `AndroidUI.exitApp()`），所以原生侧 `dispatchBackToWeb()` 只把 "true" 当「网页接住了」：收到 null/false（页面没就绪 / 函数未定义）或 2 秒内回调始终不来时自行 `finish()` 兜底，否则冷启动白屏或页面 JS 异常时按返回键会完全没反应。
- **Navigation**: `android-navigation.js` owns registered layers; use open/close/clear rather than independent DOM toggles. `close()` 与 `clear()` 对栈内层都走 hide()+onClose()（clear 按出栈逆序补触发，否则 playlist 的 `playlistClosed()` 会被漏掉、folderOrigin 还原丢失）；不在栈里的层照旧一律 hide。 Information-card children restore their caller; direct controls return to playback. `AndroidFiles.takeSelection(path)` transfers a one-shot immutable browser snapshot; `restore(snapshot)` returns a picker promise. Episode changes retain the session origin; explicit folder lists retain their browser caller. **网络存储每次从连接列表开始**（浏览目录不落盘，只有播放返回快照会把用户送回原目录）；文件列表刷新（↻）重新读目录并回到顶部。See `research/navigation-return-rules.md`.
- **浮层点空白收起**：播放页/首页的浮层没有遮罩层（信息卡、播放列表、音轨、字幕、载入弹幕、屏蔽、密度、弹幕设置、齿轮）。`android-dismiss.js` 只负责「哪个层可收 + 这一下算不算画面空白」；`android-shell.js` 在**捕获阶段**吞掉这次点击后 `navigation.clear()`，所以同一下不会落到 Artplayer 上触发播放/暂停。空白 = `#stage`/`#mHome` 内、且不在 `.art-bottom`、`.art-settings`、`.mDanControls`、按钮/输入控件/最近播放条目上；顶栏按钮照常工作。齿轮与弹幕设置面板打开时手势层也要让路（否则左右两侧空白会被亮度/双击手势吃掉）。`npm run check:dismiss` 覆盖判定与接线。
- **Sidecar selection**: Subtitle and danmaku pickers do not change the playback origin. Claim selection ownership only after a non-empty picker result; cancellation must preserve automatic loading. Valid manual choices invalidate older automatic results. Local and network text reads are bounded to 32 MiB. Stage a new subtitle track before replacing the current one, render cue text with textContent, and revoke tracks/Blob URLs on replacement or exit. ASS/SSA are text/time compatible only, not full styled libass rendering. Delay resets per video; style/language persist on every change (2026-12-13 起去掉「保存」按钮，改动即落盘，不再有「未保存的预览」状态). **字幕自动挂载优先级（2026-12-13 用户确认）**：外挂 > 内嵌——有外挂就用外挂，不因 mpv 已按容器 default 选好一条内嵌轨就放弃（这是「外挂永远挂不上、一直显示内嵌轨」的根因：`autoMountSubtitle()` 原来的 `basis` 写成 `mountedSubId ? [] : pool`，mpv 一选好轨它就变空）；外挂内部仍按 同名 > 语言后缀变体 > 语言偏好 > default > 菜单顺序排，且菜单里外挂条目排在内嵌轨前面。网络片的外挂字幕必须先 `mediaUrl(path)` 转成本机 Range 代理的 http URL 再 `addSub`——mpv 读不到 `/@network/...` 虚拟路径（`asset://` 是 WebView 私有协议），直接 `sub-add` 会静默失败（菜单高亮了外挂、屏幕上仍是内嵌轨）。切到任何 mpv 字幕轨后必须补调一次 `applySubtitleStyle()`，否则 `sub-pos`/`sub-scale` 这些全局属性还停在上一轨的缓存值，PGS 轨会「选了但看不见」。**无外挂时的兜底链与桌面 `autoMountSubtitle` 逐条一致（2026-12-13 对齐）**：内嵌 default 文本 > 位图 default > 仅一条内嵌文本 > 任意位图 > 静默（多条内嵌都没标 default 时**不替用户选**）；实现是顶层纯函数 `chooseSubtitleFallback()`（`npm run check:subtitle-fallback` 单测），文本/位图靠 `codec` 分类（`MPV_IMAGE_SUB_CODECS`）。mpv 模式不再因为「mpv 已按容器 default 选好一条」就放弃覆盖。
- **字幕菜单设置区（2026-12-22）**：`#subtitlePanel .subtitle-options` 是「时间一行 → 外观三列 → 语言一行」三段纵向布局，不再用两列网格和控件两端对齐。时间行 `.subtitle-timing`：标签 + 96×48 数值框（单位「秒」收进框内）+ 84×48「时间归零」；外观 `.subtitle-style-grid`：字号／颜色／描边三等分列，标签在上、等宽 48px 下拉框占满列宽；语言 `.subtitle-language-row`：标签 + 最宽 168px 的下拉框。控件统一 48px 高，实色描边 `#626c80` 对面板和输入底色都 ≥3:1；hover 提亮，键盘焦点用品牌粉描边/外圈，`prefers-reduced-motion` 下关闭按压缩放。两行都用 `flex-wrap`，≤304px 或系统大字体放不下时标签自己占一行，不把「字幕时间」压成竖排。所有 id、`label[for]`、`input`/`change`/`click` 事件和选项文案不变，样式/语言仍改动即存，延时仍只对当前片生效。宽度回归见 §6；不要改回 `grid-template-columns: 1fr 1fr` + `justify-content: space-between` 的旧排版。
- **Scope decisions**: PiP and hold-to-speed were declined. The subtitle batch adds no native media dependencies. After its commit, the user approved starting the Windows Bplayer audio-conversion port: convert only the selected unsupported audio track, keep the video unchanged and store the completed audio cache beside the video, including writable network sources. Background services remain deferred.
- **Subtitle layout**: Default to small (18 CSS px), no outline, fixed at the visible video picture's inside bottom (not the player window bottom). 2026-12-13（同步桌面 d98f568）：「画面下方」选项和整行位置选择已删，`AndroidSubtitleView.placement()` 只剩这一种布局，字幕底边离画面底边 = 可见画面高的 **5%**（`SUB_BOTTOM_RATIO`），`AndroidSidecars.preferences()` 也去掉了 `position`。**烧录黑边**（2.39:1 压成 1080p，黑边在帧里）画面框量不出来，靠原生截一帧干净画面数全黑行得到内容边界（`AndroidMpv.sampleContentBounds` + `contentBounds`，同步桌面 b20984b），`placement()` 的 `options.content` 把画面框收窄到真实内容。**这条链路目前采不到帧**：`libmpv-release.aar` 没带图像编码器，`screenshot-to-file` 必失败（见 §7），`contentBounds.sampled` 恒为 false，等价于按整帧算——功能留待后续（原计划改走 `TextureView.getBitmap()` + 采样瞬间临时 `sub-visibility=no` + 前端传画面框裁剪）。Recompute from real video dimensions, contain/cover bounds and content bounds on resize, fold, metadata, fit, control and sampling changes. **mpv 字幕（libass 渲染）不用 Web 层 placement 换算**：`MPVView.initialize()` 设 `sub-use-margins=no` + `sub-margin-y=0` 后，mpv 的 `sub-pos` 百分比基准是视频画面高度且字幕被裁剪在画面内（对齐 VLC 的 `SpuRegionPlace`/`SpuAreaFitInside`，不落进窗口黑边）；`pushMpvSubtitleStyle()` 只给纯文本字幕（非 ASS/SSA、非位图）下发 `sub-pos=95`（= 画面底边上方 5%，与 `SUB_BOTTOM_RATIO` 对齐）；ASS/SSA 与位图轨道保持 `100`，保留片源自带的 libass 位置/画布位置（对齐 VLC）。Web 层拖入字幕仍走 `AndroidSubtitleView.placement()`。
- **Audio conversion**: `AndroidAudioNative` serializes UUID session/permit/job tasks; a null jobId means session-wide cancellation, not the string `null`. Use job tombstones and source-configuration snapshots. The bound, non-exported `:audio_transcode` worker uses locked LGPL FFmpeg min plus its explicitly restored smart-exception dependency. Convert only selected audio to AAC-LC stereo 192k; final `Video (音轨N).mka` stays beside the source. Keep video audio isolated until its default track is known; stage/seek external audio before allowing sound. Never replace a source video or conflicting cache. Remote publication requires exclusive temporary creation and no-overwrite rename/MOVE; do not retry an ambiguous commit or reuse the playback connection pool. Private staging is capped at 512 MiB, cleaned on exit/replacement, and local disk preflight reserves two copies. See `research/audio-conversion.md`.
- **流式音轨（边转边播）**: 需要转换的音轨在整段落盘之前先走流式：worker 用 `STREAM` 命令把该轨单进程编成碎片化 MP4 写进 `cacheDir/stream/<jobId>.mp4`（`+frag_keyframe+empty_moov+default_base_moof`、1 秒一片、`-flush_packets 1`），主进程按 ISO-BMFF box 边界增量读、以 pull 方式交给前端 MediaSource 播放；首块约百毫秒级出声，不必等两分钟的整段转码。FFmpegKit 没有二进制 stdout（被日志接管），所以用增长文件代替管道；`SourceBuffer.timestampOffset` 已把这路流摆到视频时间轴，外挂元素的 offset 必须传 0。seek 到未缓冲位置、换轨、退出播放都要先停旧流（取消 ffmpeg + 删文件），一个 app 同时只允许一路；流式失败或 MSE 不可用时原样回落到整段转码。**停流是共享不变式，不是逐点纪律**：停流钩子挂在音频会话的 `resetTrack` 事件上（`select()` 的 cached / disabled / error 三个出口只 emit 它、根本不经过 `hooks.stream`），漏接一次旧 ffmpeg 就会在后台把整轨转完、增长文件写满整条 AAC；**eof 不代表可以不再重起**：整轨转完后 `trimStreamBuffer()` 已把播放头前 60 秒的缓冲 remove 掉，用户往回拖就是空洞，`scheduleStreamRestart()` 不能因为 `s.eof` 短路。详见 `research/audio-streaming.md`。
- **网络存储**：`AndroidNetwork` 提供异步请求和流式媒体 URL；连接凭据使用 Android Keystore 加密，网页只接收公开字段。SMB 仅启用 2.1/3.x，WebDAV 仅 HTTPS，SFTP 必须核对主机指纹；禁止跳过证书或指纹校验。详细结构见 `research/network-storage.md`。
- **方向策略**：Manifest 为 `user`。首页遵守系统旋转设置，禁止使用 `fullSensor` 绕过旋转锁。关闭系统自动旋转时播放保持当前方向；开启时，**本次播放会话的第一条视频**宽 > 高用横屏、否则竖屏，切集不再按新一集的形状重选。顶部“横屏／竖屏”是用户主动覆盖方向的入口，随控件显隐，不修改系统开关；**换片保留覆盖与当前方向，只有退出播放才清除覆盖、恢复系统策略**（2026-12-14 修：`beginLoading` 曾重置方向，锁竖屏手机上换集先转回竖屏；同一天再修：形状原本每次换集重算，MR.BONE 第 3 集 3840×2160 接第 4 集 2160×2160 会让屏幕每集转一次）。等待真实视频尺寸后才选默认方向。**大屏例外（2026-12-22）**：`smallestScreenWidthDp >= 600`（折叠屏展开内屏/平板）开启自动旋转后，播放页不向系统请求任何横屏方向，`playbackShape` 不再驱动窗口旋转，统一 `USER` 跟随系统；展开内屏接近方形，宽视频由 mpv 在完整窗口内等比居中即占满屏宽（与 VLC 同效）。大屏点顶部「横屏」只进入前端软横屏（`__softLandscape`），再点「竖屏」退出；小屏手机的自动横竖屏规则不变。原因见 §7「折叠屏展开态底部灰块」。
- **播放控制栏**：弹幕插件通过 `mount()` 固定到 `.mDanControls`，不要让窄屏自动把工具栏移到画面底边。顶部不再重复放弹幕开关；横竖屏的底部开关和设置均保留，控制区使用高不透明黑色背景。
- **循环方式（齿轮菜单）**：`index.html` 的 `mountLoopSetting()` 用 `art.setting.add()` 把「循环方式」（列表循环 / 单集循环 / 随机播放）挂进 Artplayer 自带的齿轮面板，默认列表循环，存 `bplayer_settings`（`SETTINGS_VER` 4；旧 3 版存档保留原三项，`loop` 落新默认）。播完去向由纯函数 `nextEpisodeIndex(mode, cur, len, rnd)` 决定（`probe/loop-mode-check.cjs` 单测）：返回 `-1` 或等于当前集 → `replayCurrent()` 原地重播（mpv `keep-open=yes`，seek 0 + play 即可，不必重新 `loadfile`）；否则 `desktopLoadVideo` 换集并 `.catch` 弹「切换失败」。控制栏另有手动「下一集」按钮（`mountNextControl()` → `#ctlNext`，左组播放/暂停右边）走纯函数 `manualNextIndex()`：单集循环下手动点也要真的换片、随机播放不挑当前集；列表只有一集或当前片不在列表里时置灰（`window.__BplayerNextState` / `__bplayerRefreshNext`，换集与 `renderPlaylist()` 后刷新）。
- **提示（toast）**：切集相关的一律不弹——自动配对弹幕、没配到同名弹幕、自动换集、扫目录（2026-12-13 用户确认，别加回来）；**点进度条/拖时间也不再弹「跳转到 XX:XX」**（2026-12-14 用户要求删掉左上角跳转提示）；错误类（无法播放、字幕/弹幕加载失败、切换失败）照旧。`#toastStack` 挂在播放器左上角（顶栏之下），保持 body 级 `position:fixed` + 自己的 `z-index:200010`，**不能搬进 `#stage`**（见 §7）。
- **播放会话**：**解码与发声都在本进程的 libmpv 里**（0.2.0 起）：mpv 把画面渲染到 WebView 底下的 `TextureView`，WebView 变透明只负责弹幕与控件。**字幕也归 mpv**：`sub-auto=fuzzy` 自动选容器 default 轨，libass 把文本字幕（含 ASS 样式）和 PGS 位图画在视频帧上，菜单切换走 `sid`、外挂走 `sub-add`——前端不再抽取 cue 文本。**音频焦点也由本进程持有**：`PlaybackAudioFocus.requestFocus()` 申请 `AudioFocusRequest`（`USAGE_MEDIA` / `CONTENT_TYPE_MOVIE`），`LOSS` 与 `LOSS_TRANSIENT` 一律暂停且**不自动恢复**（JS 侧 `pauseFor('focus-loss')`），`abandonFocus` / `onStop` / `close` 交还焦点。续播使用稳定文件路径记录，弹出继续/从头选择；触摸锁下只保留解锁入口，禁止亮度、音量和跳转手势。
- **libmpv 播放层**: `mpv/MPVView.kt` 持 `MPVLib` 并把 `Surface` 交给它，`mpv/AndroidMpv.kt` 是同步 `@JavascriptInterface` 桥（时间轴每帧要读，不能走请求/回复）。前端 `ui/android-native-timeline.js` 把 `<video>` 变成假视频（Artplayer 的 `option.proxy` 指向它），`ui/android-native-player.js` 负责 4Hz push 状态、打开/暂停/跳转转发、播放页透明与原生层显隐。详见 §4.9 与 §7 的前两条坑。
- **缓冲提示**（2026-12-13）：切字幕 / 拖进度条之后 mpv 要重填 demuxer 缓存，文件在网络存储上时静帧能到十秒左右，画面不动又没有任何提示，用户只会以为播放器死了。`android-native-player.js` 在 4Hz push 里按**两个信号**显示 body 级持续指示（`.apl-buffer`，`z-index:200004`、`pointer-events:none`，加载面板 `#mLoading` 显示时不叠加），缓冲一结束立刻收：`AndroidMpv.buffering()`（mpv `paused-for-cache`）持续 ≥ 400ms → 「缓冲中…」；或在播、未到片尾、时长已知但 `timePos` 连续不动 ≥ 1.5s → 「加载中…」。`open()` / `close()` 都要复位，否则上一部片残留的指示会挂到新片上。**2026-12-13 修「加载中」误闪**：原来判「时间不动」用 `Math.abs(time-lastPush.time) > 0.25`，而轮询正好 250ms —— 正常 1x 播放每格媒体时间推进 ≈0.25s（24p 是 0.208/0.209），永远不满足 `>0.25`，被当成卡住，连续 6 格（1.5s）就误弹「加载中」黑框。实测本地 1080p 每 25s 误闪 5 次、4K60 误闪 1 次，而媒体时钟全程平顺（最大偏差 81/122ms）。现改成**纯函数 `bufferIndicatorStep`**（`probe/buffer-indicator-check.cjs` / `npm run check:buffer` 单测）：媒体时间相对「上一次真正推进」推进 >30ms 才算在动，按墙钟累计真正静止时长，只有真冻住 ≥1.5s 才提示，采样抖动不再误判。另加 `AndroidMpv.stats()`（mpv 丢帧/帧率/缓存/hwdec/像素格式/码率，字符串读避 int64 坑）+ `window.__bplayerToggleStats()` 统计浮层 + `window.__bplayerMpvStats()`，真机排查用。
- **窗口适配**：按可用窗口而非设备型号识别大屏。宽度至少 720 CSS 像素时直出音轨、字幕、设置入口；宽且高至少 540 时首页与文件浏览双栏，短横屏仍紧凑布局。快捷按钮复用原入口的事件与可用性，不能复制两套轨道状态。
- **封面预览**：`AndroidThumbnails` 只接受稳定本地/网络路径，独立精确读取连接不复用媒体池；每任务最多请求 12 MiB，单次 64 KiB，启动后约 4 秒超时失败回占位，解码隔离在不可导出的 `:thumbnails` 服务。不得以无预算媒体 URL 或全文件扫描生成预览；最近播放只读私有封面缓存，不因打开首页连接 NAS。
- **Thumbnail fast paths**: Cache-only requests use a separate bounded local worker/queue, never the remote extraction queue. Decoder block fills remain within 64 KiB/read and 12 MiB/task. Playback frame capture must not open another video connection; validate JPEG size/dimensions before storing. Recent-history deletion removes only that history item, never its file, resume record or thumbnail. Hold-to-speed is explicitly excluded.
- **共享浏览**：新 SMB 来源共享名留空时使用 `scope=server`，路径为 `/@network/id/share/relative`；历史缺少 scope 的来源仍是绑定共享的 `scope=share`，禁止原 id 改 scope 重新解释续播路径。枚举可见不等于有目录读取权限，禁止降级 SMB1 或泄露密码。
- **播放常亮**：设置默认勾选，旧设置缺字段默认开启；原生窗口和 WebView 子视图常亮都受前台播放会话与用户选项约束，离开播放或后台释放，不修改系统熄屏时间。
- **安全区**：所有固定层用 `env(safe-area-inset-*)`，刘海/状态栏出现或沉浸式切换时自适应。
- **Mobile information actions**: The playback information card reuses desktop info nodes and provides audio, subtitle, manual danmaku, filtering and settings actions. Audio availability follows selectable tracks. Subtitle selection remains available during a valid playback session even when no automatic subtitle matched.

## 4. 模块实现

逐个模块记录：职责、对外接口、内部数据流、失败语义。**「为什么这么写」在 §7 注意的坑里**。

### 4.1 Rust 后端（现存 3 个 + 4 个已下线）

> **0.2.0 起下线**：`mkv_probe.rs` / `mkv_sub.rs` / `pgs_render.rs` / `http_range.rs` 以及它们
> 对应的 8 个命令（`probe_mkv_tracks`、`extract_subtitle_text`、`extract_subtitle_text_url`、
> `pgs_open`/`pgs_image`/`pgs_close`/`pgs_current`）已整体删除，`libpgs` / `png` / `ureq`
> 三个依赖同步移除。容器解析、文本字幕抽取和 PGS 解码现在都在 libmpv 里做，Rust 不再碰
> 媒体字节。源码留在 `tmp/parked-rust/` 备查，`lib.rs` 从 577 行降到 455 行。
> 下面这张表和两段细节保留下来，是为了解释「为什么曾经要这么写」。

大部分与桌面版同源（`H:\Project\Bplayer\src-tauri\src\`），这里只写**差异**。

| 文件 | 与桌面的关系 |
|---|---|
| `blocking.rs` | 完全相同：`spawn_blocking` 薄壳，命令 `async fn` + `*_impl` 同步本体 |
| `mkv_probe.rs` | 完全相同：纯 std 解析 EBML 的 Tracks / Duration |
| `mkv_sub.rs` | **同源 + 网络快路径**（见下） |
| `pgs_render.rs` | 同源，命令签名不同（见下） |
| `http_range.rs` | **Android 独有**：`HttpRangeReader` 把媒体代理当随机读源 |
| `lib.rs` | 命令集不同：多 `list_dir` / `extract_subtitle_text_url`；`reveal_path` / `autostart` / `transcode_*` 是**有意的空实现或桩**（Android 没这些能力，但前端仍会调用，不能删） |

**`mkv_sub.rs` 的网络快路径**（相对桌面多出来的部分）：

- `pub trait RandomRead: Read + Seek`，带 `fn prefetch(&mut self, ranges: &[(u64, u64)])` 默认空实现；`impl RandomRead for File {}` 让本地路径零改动。
- `sparse_extract_srt_reader<R: RandomRead>` 在拿到 Cues 后把所有 cue 要读的窗口一次性交给 `f.prefetch()`：每条 cue 一个 `[簇起点 + relative - 16, 2048)` 窗口（`PREFETCH_BLOCK_SLACK` / `PREFETCH_WINDOW`）。
- 逐 cue 解析走 `quick_block()`：不读簇头，在窗口里试 8 种簇元素头长度（`CDATA_MIN..=CDATA_MAX` = 5..=12）直接定位 block，时间戳用 `CueTime`；校验 track / rel_ts 范围 / 负载首字节可读。命中率 99.7%–99.9%，失败回退「读簇头 + 读块」的慢路径。
- 本地文件走默认空实现，行为与桌面版完全一致。

**`pgs_render.rs` 的命令差异**：`pgs_open(video_path, track)` → `PgsIndex`；`pgs_image(index)` → base64 PNG；`pgs_close()`；`pgs_current(t: f64) -> Option<u32>` —— 最后一个在桌面版是 `pgs_current() -> Option<(String, u32)>`（查文档归属），Android 改成**按播放时间点返回当前事件索引**，省一次前端二分。

**`lib.rs` 的 25 个命令**：`fs_stat` / `scan_folder` / `list_dir` / `scan_subtitles` / `pair_danmaku` / `read_text` / `read_bytes` / `probe_mkv_tracks` / `pick_video` / `pick_folder` / `reveal_path`(桩) / `get_autostart`(桩) / `set_autostart`(桩) / `sidecar_cache_files`(桩) / `app_version` / `transcode_target`(桩) / `transcode_audio_start`(桩) / `transcode_audio_cancel`(桩) / `extract_subtitle_text` / `extract_subtitle_text_url` / `clean_sidecar_tmp`(桩) / `pgs_open` / `pgs_image` / `pgs_close` / `pgs_current`。

**`http_range.rs`**（Android 独有的关键模块）：

- `HttpRangeReader::new(url, len)`：所有请求共用一个 `ureq::Agent`（连接复用），`BTreeMap<u64, Vec<u8>>` 存已取回的块。
- `read()` 循环读满（`Read` 允许短读，但 `mkv_sub` 假设一次读满）；`block` 大时（读头部 2 MiB / 读整个 Cues）**一次取够**，不按 32 KiB 分块。
- `prefetch()`：合并相邻窗口后 **4 路并发**（`PREFETCH_THREADS = 4`，实测饱和点）发出，失败的静默跳过、后续按需补读。
- 缓存预算收口在**唯一写入口 `insert()`**：同键覆盖先扣旧长度，超 `MAX_CACHE_BYTES`（96 MB）就淘汰**离当前 `pos` 最远**的块（`pos` 附近的块永远最后被删，正在读的位置不会被驱逐）。慢路径 `load()` 的按需读也走这里——只靠 `prefetch()` 里的预算管不住它，逐条 cue 每次垫 32 KiB，两千多条就能数倍越过上限，Android LMK 会直接收掉进程。
- `fetch_with()` 只接受 206；200 仅在 `start == 0` 时接受（RFC 7233 允许 Range 覆盖整个资源时回 200），其余 200 一律报错——上游忽略 Range 时把**文件头**当成偏移 `start` 处的数据会静默错位整条字幕抽取。

### 4.2 原生桥契约（JS ↔ Kotlin）

六个 `@JavascriptInterface`，全部在 `MainActivity.kt` 的 `setupWebView()` 里注册：

| JS 全局名 | Kotlin 实现 | 职责 |
|---|---|---|
| `AndroidUI` | `MainActivity` 内匿名对象 | 沉浸式、方向、亮度、音量、常亮、权限、`buildKind()` |
| `AndroidMpv` | `mpv/AndroidMpv` | libmpv 控制与状态（见 §4.9）。**同步返回**，不走下面的请求-回复协议 |
| `AndroidNetwork` | `AndroidNetwork` | 网络源 CRUD、浏览、文件系统命令、`mediaUrl()` |
| `AndroidThumbnails` | `AndroidThumbnails` | 封面请求 `request` / 结果回写 `store` / `cancel` |
| `AndroidPlaybackAudio` | `PlaybackAudioFocus` | 前台播放会话许可、耳机断开、后台暂停 |
| `AndroidUpdate` | `UpdateChecker` | 更新检查 / 下载 / 安装 + `state()` |

**异步请求-回复协议**（除 `AndroidUI` 外都走这套）：

```
JS:  bridge.request(id, command, JSON.stringify(args))
Kotlin: reply(id, ok, payloadJson)  ->  JS 侧按 id 找到 pending Promise 并 settle
```

- `id` 是 JS 生成的 UUID；`AndroidPlaybackAudio` 是同步布尔返回，不走这条链。
- **信任检查**：每个桥的 `request` 第一行都要求 `trustedPage()`（`http://tauri.localhost`），否则直接丢。
- **每条桥是单链**：有请求在跑时再发会被直接拒绝（前端也要自己挡，见 §7）。

### 4.3 音轨处理链（已下线）

> **0.2.0 起整条链下线**：libmpv 直接解码容器里的每一条音轨（DTS / TrueHD / AC-3 / E-AC-3…），
> 切换就是 `set aid <id>`，既不转码也不落盘。`AudioDecodeService` / `AudioWorkerClient` /
> `AudioMedia` / `AndroidAudioNative` 及 `:audio_transcode` 服务已移出编译
> （源码在 `tmp/parked-audio/`），前端 `android-audio.js` 的 `probe()` / `select()` 在
> `window.AndroidMpv` 存在时直接读 `track-list` 并 `setAid`，走不到下面的链路。
> 保留这段是为了解释历史上的缓存命名、指纹和远端发布语义；不要再往里加逻辑。

```
android-audio.js  ──(request)──▶  AndroidAudioNative  ──(Messenger)──▶  AudioDecodeService
      │                                  │                                   │
      │                                  └── AudioMedia / AudioSourceAccess │
      │                                                                      ├─ convert(): 分片并行 5 段（网络 3 段）→ assemble
      └── 挂载：<audio> 直连本地 mka 或 MSE 流（STREAM）                        ├─ STREAM: 边转边写 cacheDir/stream/<jobId>.mp4
                                                                              └─ 产物先 .tmp. 再原子 rename
```

**命令清单**（`AndroidAudioNative`）：

| 命令 | 说明 |
|---|---|
| `audio_probe` | ffprobe 轨道表 + 时长（走 worker） |
| `audio_prepare` | 校验缓存 / 算指纹 / 发 permit，返回 `{ jobId, target, cached, offset }` |
| `audio_start` | 起任务（分段转码 或 STREAM 流式） |
| `audio_cancel` | 取消；`jobId` 为 null 表示**会话级**取消 |
| `audio_cache_files` | 列已有音轨缓存 |
| `network_subtitle` | 网络源字幕的 ffmpeg 顺序抽取兜底 |
| `audio_stream_open` / `read` / `close` | 流式音轨：主进程按 ISO-BMFF box 边界增量读 worker 写的增长文件 |
| `subtitle_reader` / `subtitle_reader_close` | 建一个 64 KiB 预读的本机媒体代理 URL 给 Rust 稀疏抽取用 |

**模块分工**：

- `AudioDecodeService.kt`（873 行）—— 独立进程 `:audio_transcode` 的 worker。负责 ffprobe、分段转码、拼接、STREAM 流式写文件、大小上限监控（512 MiB）、超时。**不导出**，主进程只能过 Messenger 说话。
- `AudioWorkerClient.kt` —— 主进程侧的 Messenger 客户端：`bind` / `call(command, bundle, cancellation)` / `close`。
- `AudioMedia.kt` —— 缓存语义：`validCache()`（严格要求**单条 AAC 2ch** + 时长误差 + tags 指纹）、`checkSpace()`（估算 + 2× 预留）、`AudioSourceAccess`（本地路径或网络字节源，统一出 `input()` URL）。
- `AudioCacheTransfer.kt` —— 远端缓存发布：临时文件 + 精确 rename，绝不覆盖已有文件。
- `android-audio.js`（330 行）—— 前端状态机：会话/世代、隔离原音轨、切轨、流式 MSE、缓存命中。

**关键数据**：mka 命名 `{stem} (音轨N).mka`（N 1-based），落**视频同目录**；私有 staging 在 `cacheDir/audio-transcode/`，上限 512 MiB，退出/换片清理。

### 4.4 网络存储（9 个 Kotlin）

```
android-storage.js ─▶ AndroidNetwork ─▶ NetworkConnections ─▶ Smb/WebDav/SftpNetworkRemote
                            │                    │
                            └─ mediaUrl() ─▶ NetworkMediaServer（本机 NanoHTTPD Range 代理）─▶ NetworkRemote.open()
```

**数据模型与路径**（`NetworkModels.kt`）：

- `NetworkSource { id, protocol("smb"/"webdav"/"sftp"), host, port, share, root, scope, username, domain, secretRef }` —— **密码从不进网页**，`NetworkSourceStore` 用 Android Keystore 加密，网页只拿得到公开字段。
- `NetworkPaths.parse("/@network/<id>/<relative>")` → `{ id, virtual, relative }`，是前端虚拟路径与原生相对路径之间的唯一转换点。
- SMB 新来源共享名留空时 `scope = "server"`（路径 `/@network/id/share/relative`）；历史来源缺 scope 仍是 `scope = "share"`，**禁止用原 id 改 scope 重新解释续播路径**。

**连接池与读写**（`NetworkRemote.kt`）：

- `interface NetworkRemote { list / stat / open(relative, start, length, total, prefetchBytes) / readAtExact / publishAudioCache }`。
- `PositionedNetworkStream`：NanoHTTPD 每次只读 16 KiB，这里按 `prefetchBytes`（默认 4 MiB、字幕读取器 16 KiB）放大远端读，否则局域网吞吐被锁在个位数 MB/s。
- `NetworkRole` 四态：`METADATA` / `MEDIA` / `THUMBNAIL` / `TRANSCODE` —— 不同角色走**不同连接**，互不堵。
- `NetworkConnections`：按 `Key(id, role, share)` 分槽，每槽一个常驻 remote + `ReentrantLock.tryLock(3s)`（拿不到就报「此网络连接仍在处理请求」）。`watch()` 包住读流：瞬时错误（断连/超时）时失效该连接并让下次重连。
- `isTransientNetworkFailure()` / `safeNetworkError()`：把 smbj 的 `SMBApiException`、sshj 的 `SFTPException` 等翻译成用户能看懂的中文（含 SMB 状态码对照表）。

**三种协议实现**：

| 文件 | 要点 |
|---|---|
| `SmbNetworkRemote.kt` | smbj，只启用 SMB 2.1/3.x + 签名；复用 `mediaFile` / `exactFile` 句柄省 CREATE 往返；`checked()` 逐段检查路径，禁止重解析点/符号链接 |
| `WebDavNetworkRemote.kt` | 仅 HTTPS；发布用条件 PUT `If-None-Match: *` + `MOVE`；不接受重定向或无条件覆盖 |
| `SftpNetworkRemote.kt` | sshj；必须核对主机指纹，禁止跳过 |

**本机媒体代理**（`NetworkMediaServer.kt`）：

- NanoHTTPD 绑 `127.0.0.1` 随机端口，URL 里带 32 字节随机 token（Base64），并校验 `Origin: http://tauri.localhost` 与 `Host`。
- 只处理 `GET` / `HEAD` / `OPTIONS`，解析 `Range` 后转成 `NetworkRemote.open()`，响应带 `Content-Range` / `Accept-Ranges`。
- `BoundedRunner`：**固定线程数**的 `ThreadPoolExecutor` + `SynchronousQueue`（满了直接拒绝，不排队）。默认 8 线程；字幕读取器专用实例用更大池。

**JS 桥**（`AndroidNetwork.kt`）14 个命令：`network_sources` / `network_save` / `network_remove` / `network_test` / `network_smb_shares` / `network_discover_smb` / `network_permission` / `fs_stat` / `list_dir` / `scan_folder` / `scan_subtitles` / `pair_danmaku` / `read_text` / `read_bytes`，外加同步 `mediaUrl(path)`。

### 4.5 缩略图（4 个 Kotlin + 1 个 JS）

- `ThumbnailCore.kt` —— 解码核心：从视频块取帧、校验 JPEG 尺寸后存缓存。
- `ThumbnailDecodeService.kt` —— 独立进程 `:thumbnails`，解码与主进程隔离（防大图 OOM 拖死播放）。
- `NetworkThumbnailSources.kt` —— 网络源的独立精确读取（**不复用媒体池**）。
- `AndroidThumbnails.kt` —— JS 桥：`request(id, command, args)` 发任务、`store(id, args)` 回写结果、`cancel(id)` 取消。
- `android-thumbnails.js` —— 可见项调度：只对当前视口附近请求、滚动/离开即取消、最近播放优先读私有封面缓存。
- **预算硬约束**：每任务最多 12 MiB、单次读 64 KiB、启动后约 4 秒超时失败回占位；不因打开首页连 NAS。

### 4.6 更新检查（`UpdateChecker.kt`，约 790 行）

- 数据源：静态清单 `https://github.com/tiny-andr/android-danmuku-video-player/releases/latest/download/latest.json`（由 `scripts/stage-apk.mjs` 生成并随 Release 上传）；`version` 用 `VERSION_PATTERN` 校验、归一为 tag `v<version>` 比大小，`notes` 截断到 6000 字，`publishedAt` 取清单字段（缺失为空串）。
- **按构建类型分轨**：正式包只读顶层 `asset`，debug 包只读顶层 `debug`；轨道缺失直接报错（如「该版本没有 debug 安装包」），绝不拿另一轨道兜底（两个包签名/包名不同，跨轨装不上）。安装包 `name` 经 `sanitizeName` 校验，`url` 必须是本仓库 GitHub HTTPS 的 `/releases/download/` 地址。
- 命令：`check` / `download` / `cancel` / `install` / `state`（只读快照，不联网）/ `download_for_test`（仅 debug 构建，保留 `normalizeDigest` 兼容旧 `sha256:` 前缀）。
- 下载支持镜像回退（`ghfast.top`、`gh-proxy.com`、`ghproxy.net`、`ghproxy.site`），校验清单 `size` 与 `sha256` 后安装；`sha256` 兼容裸 64 位 hex 与旧 `sha256:<hex>`，缺失或格式不对则 `digestPresent=false` 拒绝下载安装。
- 超时：`API_TIMEOUT_MS` 20 s；下载 `CONNECT_TIMEOUT_MS` 10 s / `IDLE_TIMEOUT_MS` 30 s。
- **启动时静默检查**：`index.html` 在页面初始化完 900 ms 后调一次 `startUpdateCheck(true)` —— 失败不打扰，有新版本才弹确认框，**不自动下载**。

### 4.7 宿主与播放会话

- `MainActivity.kt`（342 行）—— 宿主 + `AndroidUI` 桥。`setupWebView()` 注册全部 6 个 JS 接口。
  - **方向策略** `applyPlaybackOrientation()`（2026-12-22 调整）：`home` → `USER`；用户手动 `portrait` → `PORTRAIT`；用户手动 `landscape` → 大屏 `USER`（再由前端软横屏）、小屏 `LANDSCAPE`；系统自动旋转关 → `LOCKED`；自动旋转开时**大屏（`smallestScreenWidthDp >= 600`）一律 `USER`**，不再按 `playbackShape` 请求横屏；小屏才按画面形状 `USER_LANDSCAPE` / `USER_PORTRAIT`。**`playbackShape` 只在本次播放会话第一条视频定一次**（`setVideoOrientation` 里判 `playbackShape == "home"` 才写入），切集上报新尺寸不会重选方向；**用户覆盖只在尺寸归零（退出播放）时清空**，手动横屏/竖屏一直保留到退出。`orientationState()` 会带 `shape=`、`requested=`、`sw=` 便于排查（大屏正常播放宽视频应为 `shape=landscape requested=2 config=1 sw=845`，不是 `requested=0`/`config=2`/`sw=778`）。
  - **软横屏（大屏兜底）**：大屏的 `setRequestedOrientation` 结果因 ROM 而异：ColorOS（一加 Pad OPD2407，Android 16，`sw>=600dp`）**直接丢弃**横屏请求（`targetSdk` 降到 35 也照样丢）；荣耀折叠屏 VER-AN10（Android 17）展开态则把它变成 2156×1983 的裁矮兼容窗口（见 §7）。所以大屏不再请求横屏方向，改由前端 `__softLandscape(on)` 兜底：`video-rotate=90` 让 mpv 转画面，`.art-danmuku` 弹幕层用内联样式 `rotate(90deg)` 跟随，控制条与顶栏保持竖持布局——**触摸坐标不用重映射**，Chromium 自己处理 CSS transform 的命中测试。`android-native-player.js` 的 `__softLandscapeActive()` 暴露独立软横屏状态：按钮文案与点击方向都先看它（软横屏时窗口尺寸没变，按钮显示「竖屏」，再点会请求 `portrait` 并 `__softLandscape(false)`，否则会永远重复进入）；`android-shell.js` 用 `rotateFallbackTimer` 管理 1.2s 回退，点击前/退出播放时清掉定时器，`exitPlaying` 还会 `__softLandscape(false)` 复位，避免下一部片带着 rotate(90°) 开始。小屏手机仍先请求原生 `LANDSCAPE`，窗口真变宽就不触发软横屏。
  - **沉浸式**：`WindowInsetsControllerCompat.hide(systemBars)` + 旧 `systemUiVisibility` 全屏位（任务栏仍按导航栏缩窗口时补这一层）。
  - **存储权限**：`hasAllFilesAccess()` / `requestAllFilesAccess()`，没有 `MANAGE_EXTERNAL_STORAGE` 时浏览器是空白目录，必须先引导。
  - **构建戳**：`buildKind()` 返回 `"debug MMdd-HHmm"` / `"MMdd-HHmm"`（`BuildConfig.BUILD_STAMP`，两个包同一次构建用同一个值）。
- `PlaybackAudioFocus.kt` —— 前台会话许可 + **系统音频焦点** + 耳机断开 + 后台暂停。`requestFocus()` 申请 `AudioFocusRequest`（`USAGE_MEDIA` / `CONTENT_TYPE_MOVIE`，`GAIN`），`LOSS`/`LOSS_TRANSIENT` 走 `notify(session, "focus-loss")` → JS `pauseFor` 暂停且不自动恢复；`abandonFocus`/`onStop`/`close` 都会 `abandonAudioFocusRequest`。真机核对方式：`adb shell dumpsys audio | grep -A2 'audio focus'`，栈顶应是本应用且 `gain: GAIN`。
- `android-shell.js`（1093 行）—— 手机壳：启动页、播放页顶栏、信息卡、版本行、`__aAndroidBack()` 返回键分层决策。
- `android-gestures.js` —— 播放区亮度/媒体音量手势、双击跳转、触摸锁仲裁。
- `android-player-tools.js` —— 续播弹层、锁屏、适应/裁剪、原生音频会话接线。

### 4.8 前端其余模块

| 文件 | 职责 |
|---|---|
| `index.html`（约 3100 行） | 播放核心：Artplayer 装配、B 站弹幕、字幕菜单、音轨菜单、循环方式（齿轮菜单）、提示栈、网络源适配。0.2.0 起解码/音轨/字幕都交给 libmpv，MSE 流式与 PGS 贴图层已删除 |
| `android-storage.js`（约 690 行） | 触摸文件浏览器 + 网络连接表单；拦截 `window.__aInvoke` 的 `pick_video` / `pick_folder`。网络入口固定从连接列表开始（不记忆上次目录），刷新目录（`#aFileRefresh`）回到列表顶部 |
| `android-sidecars.js` | 有界文本解码（32 MiB 上限）、字幕规范化、语言偏好排序 |
| `android-subtitle-view.js` | 字幕轨原子加载（先 stage 再替换）、`textContent` 安全渲染、每片重置延时 |
| `android-navigation.js` | Overlay 栈：注册/打开/关闭/清理；返回键层级与滚动锚点 |
| `android-dismiss.js` | 浮层「点画面空白收起」判定：可收层白名单 + 空白命中（`#stage`/`#mHome` 内、排除控制条与按钮）；`npm run check:dismiss` |
| `android-resume-store.js` | 断点记录 `bplayer.android.resume.v1`（本地/网络路径分存） |
| `android-file-order.js` | 自然文件名 / 修改时间 / 类型排序 |

### 4.9 libmpv 播放层（0.2.0 起）

| 文件 | 职责 |
|---|---|
| `mpv/MPVView.kt` | `TextureView` 子类，持 `MPVLib`。`initialize()` 建实例并在 `init()` 前设 option（`vo=gpu`、`gpu-context=android`、`hwdec=mediacodec`、`osd-level=0`、`sub-auto=fuzzy`）；`onSurfaceTextureAvailable` 里 `attachSurface` + 重开 VO。**必须是 TextureView，不能是 SurfaceView**（见 §7 第一条） |
| `mpv/AndroidMpv.kt` | 同步 `@JavascriptInterface` 桥。`open/timePos/duration/paused/eof/play/pause/seekTo/setRate/setVolume/setMute` + `tracks()`（mpv 的 `track-list` JSON 原样透传）+ `setAid/setSid/addSub/addAudio/setSubDelay/setSubScale` + `sampleContentBounds(token)`（烧录黑边检测：mpv `screenshot-to-file <cacheDir>/content-bounds.jpg video` 截一帧只含画面的图，异步解码后数顶/底连续全黑行，结果经 `window.__bplayerContentBounds(token, top, bottom)` 回推）+ `debug()`（`vo` / `vo-configured` / `hwdec-current` / `surfaceCreates` / `attaches` / `attachValid`，真机排查专用） |
| `ui/android-native-timeline.js` | 假视频垫片：用一个不加载媒体的 `<video>` 承载 DOM 与事件，`defineProperty` 覆盖 12 个属性 + 4 个方法，provider 从桥取值。seek 期间按「目标 + 陈旧帧」状态机丢弃迟到帧 |
| `ui/android-native-player.js` | 接线层：4Hz push 状态、`open()/close()`、`__mpvFileLoaded` / `__mpvEndFile` 回调、播放页 `body.aplaying` 与 `AndroidUI.setVideoVisible` 联动 |

命令通道统一走 `MPVLib.command(arrayOf(...))`：切轨 `set aid|sid <id>`（`no` = 关）、跳转 `seek <秒> absolute`、外挂轨 `sub-add` / `audio-add`。

**音轨菜单**：`android-audio.js` 的 `probe()` 在 `window.AndroidMpv` 存在时直接读 `tracks()`，`select()` 直接 `setAid`——不跑 ffprobe、不转码、不建缓存。旧的 `AndroidAudioNative` 转码链整体移出编译（源码在 `tmp/parked-audio/`）。

### 4.10 测试口（bplayer-test-hook v1，仅 debug 显式开启）

契约文档：`docs/test-hooks.md`（端点、动作表、testid、错误码、CLI 退出码、安全红线、扩展步骤）。

- **Kotlin 原生层**：`TestHookPolicy.kt`（纯 Kotlin：`parseGating` 门禁/令牌正则/端口范围、SHA-256 + `MessageDigest.isEqual` 定长令牌比较、路由与状态码映射、信封构造，无 `android.*` import）；`TestControlServer.kt`（`NanoHTTPD("127.0.0.1", port)`，`/v1/health`、`/v1/state`、`/v1/action`，Host/Origin 校验、body ≤ 65536、`ReentrantLock` 串行分发、错误码映射）；`TestHookHost.kt`（按策略启停、`evaluateJavascript` 调 `window.__bplayerTest.dispatch`、`CompletableFuture` 回包匹配与 15 s 超时、响应 ≤ 262144 字符）。`MainActivity` 的 `AndroidUI` 新增 `testHookActive()` / `testHookReply(id, payload)`（均先 `trustedPage()`），`onCreate` 读取 Intent extra `bplayerTestToken`/`bplayerTestPort`，`onDestroy` 调 `testHook?.close()`。`build.gradle.kts` 的 `TEST_HOOKS` 默认 `false`、仅 debug 覆盖 `true`。
- **页面门面**：`ui/bplayer-test-hook.js`（`window.__bplayerTest = { version, actions[9], active, snapshot, act, dispatch }`），非测试态 `act` 抛 `TEST_MODE_DISABLED`；`click` 只按 `[data-testid]` 找元素并 `.click()`，不按坐标、无 `eval`；`index.html` 在 `android-shell.js` 之后加载它。15 个 `data-testid` 契约见 `docs/test-hooks.md` §4。
- **测试侧**：`probe/bplayer-test-client.cjs`（零依赖 `createClient`/`TestHookError`/`EXIT` + CLI `health|state|action`）、`probe/test-hook-run.ps1`（生成令牌、`am start` 带 extra、`adb forward`、`finally` 清理）、`probe/test-hook-smoke.cjs`、`probe/test-hook-gate.cjs`；纯 Node 检查 `test-id-contract-check.cjs` / `test-hook-gate-check.cjs` / `test-hook-facade-check.cjs` / `test-hook-client-check.cjs` / `test-hook-contract-check.cjs` 挂在 `npm run check:test-hooks` 末尾。JVM 单测为 `TestHookPolicyTest` / `TestControlServerTest`（Gradle 任务因 productFlavor 叫 `:app:testUniversalDebugUnitTest`）。

## 5. 构建与安装

环境（本机已验证）：Windows、JDK 21、Android SDK 37、NDK `28.2.13676358`、Node 24、Rust arm64 target。`src-tauri/tauri` shim 必须存在，否则 Gradle 调用 Tauri CLI 会失败。

```bash
cd bplayer-android
npm install                      # 首次
npm run android:build            # 只出 arm64 debug APK
adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
adb shell am force-stop com.danmuku.bplayer.android
adb shell monkey -p com.danmuku.bplayer.android -c android.intent.category.LAUNCHER 1
```

**改完代码给人验收时，debug 和 release 必须一起构建、一起装。** 只更 debug 会让正式包停在旧代码上，
同一台手机里两个包行为不一致，验收的人无法判断改动到底生效没有。两个包用同一个构建戳：

```powershell
$env:BPLAYER_BUILD_STAMP = Get-Date -Format 'MMdd-HHmm'
npm run android:build                          # arm64 debug
npm run android:build:release                  # arm64 release，同一时间戳
adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
```

首页版本行显示构建戳（debug 为 `v0.1.4 · debug 1118-0952`，release 为 `v0.1.4 · 1118-0952`）。
两包戳相同 = 同一次代码；手机上戳比刚构建的旧 = 包没装上。

产物：`bplayer-android/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`（构建产物与 `node_modules`、`target`、Gradle `build/` 均已 gitignore）。

**发布用固定目录 `bplayer-android/dist/`**：Gradle 的产物路径深、文件名固定不带版本、每次覆盖，发出去的包在本机不留痕迹。`npm run android:dist` = 两个构建 + `scripts/stage-apk.mjs`，后者从 `package.json` 读版本号把两个包复制成 APK 并生成 `latest.json`（UTF-8 多行；`notes` 取 `BPLAYER_RELEASE_NOTES` 环境变量，`publishedAt` 为当前 UTC ISO，`asset`/`debug` 各含 `name`/`size`/流式计算的 `sha256`/Release 下载 `url`）：

```
bplayer-android/dist/
  Bplayer-Android-<ver>.apk        正式包
  Bplayer-Android-debug-<ver>.apk  debug 包
  latest.json                      静态更新清单（UpdateChecker 数据源）
```

发版一律从这里上传 APK 和 `latest.json`，不要再往 `H:\tmp` 之类的地方临时改名。命名顺序也是规则：GitHub 资产按文件名排序，`Bplayer-Android-0.2.0.apk` 与 `Bplayer-Android-debug-0.2.0.apk` 在 `Android-` 之后是 `0`(0x30) vs `d`(0x64)，所以正式包天然排在前面——版本号必须在 `debug` 之前，写反了用户一眼就点错。`dist/` 已 gitignore（二进制不进库），但留在项目内可追溯。

## 6. 已验证 / 已知限制

已验证：异形契约（6.11 GB MP4，1920×1080）播放；23,159 条 B 站弹幕 271–293 ms 解析；竖屏首页与横屏播放切换；沉浸式；文件夹 10 集连播；同源换集；返回键层级；最近播放去重；信息卡与设置页手机布局。

2026-12-13 移植桌面三条提交（`9d1fd02` / `d98f568` / `b20984b`）：设置页说明全删、字幕面板去「位置」与「保存」（改动即保存）、字幕胶囊删除、字幕底边改可见画面高的 5%、烧录黑边内容边界检测（原生截帧）。`npm run check` 里 `check:subtitle` / `check:sidecar` 及其余纯 Node 检查通过；**`check:audio` 与 `check:navigation` 在本仓库 HEAD 上本来就是红的**（音轨转码链 0.2.0 已下线、navigation 探针的 `clear()` 断言过期），与本次改动无关，别当成回归。`9d1fd02` 的 Rust 部分（mkv_probe 预算、mkv_sub 产出上限、transcode 有界读 stdout）在本仓库**没有对应文件**——那些模块随 0.2.0 整体下线停在 `tmp/parked-rust/`，只移植了它的前端部分。

2026-12-13 真机闭环（构建戳 `1213-1935`，一加 Pad OPD2407，debug 包）：**最近播放点击 → 播放已恢复**——`await __BplayerDesktop.loadVideo(path, null, null, {type:'home'})` 正常 resolve，`AndroidPlayback.active=true`、`mpvTime` 推进、`body="m-playing aplaying"`；同一轮修掉的还有切字幕不显示（见 §7）、切字幕卡顿（`hr-seek=yes`）、续播「取消」退出播放（改成「从头播放」）。烧录黑边检测的回调链路通（探针记到 7 次回调、token 正确）但每次都是 `null,null`，功能未生效，见 §7。

Audio conversion now works through the Android native bridge: local DTS/TrueHD/AC-3 fixtures and a real SMB same-directory write/cache-reuse path were verified. Streaming audio (fragmented MP4 + MediaSource) is verified on local DTS/DTS-HD fixtures and a real SMB AC-3 source, including seek restart, track switching and exit cleanup. Embedded text subtitle extraction is verified on local and NAS sources; remote sparse read measured ~17 s for a 843-cue track on a 7.5 GB title (details in research/subtitle-timing-calibration.md). PGS bitmap subtitles are verified via libpgs. AC-4/DRA are not certified; unsupported converters fail explicitly. WebDAV/SFTP publishing code is compiled and covered by shared transfer tests but has not been certified against a live server. Read-only sources or servers missing safe conditional publication/mtime fail without overwriting files. The source fingerprint is bounded, not a full cryptographic file scan.

循环方式与提示改动已在一加 Pad（OPD2407，Android 16）真机验证（最终构建戳 `1213-0217`）：齿轮面板出现「循环方式」且右侧显示当前档位；**自然播到片尾**（29 秒测试片，不调函数）列表循环连播 001→002→003、单集循环原地重播（同路径、时间归零、继续播放），末集回第一集与随机不挑回当前集按 `__BplayerNext()` 验证；自动配对弹幕（924 条）、扫 154 集目录、自动换集全程 0 条提示；提示容器 `fixed / left 16px / top 66px` 落在顶栏（底边 49px）之下；齿轮面板打开时「锁定 / 适应」收起、关闭恢复。debug 与 release 同戳已装。

2026-12-14 真机验证（一加 Pad OPD2407，构建戳 `1214-1023`，debug + release 同戳已装，`tmp/verify-1214-fixes.cjs`）：锁竖屏下播放横屏片 → 点「横屏」（`override=landscape`、窗口转横）→ 直接 `loadVideo` 换下一集，窗口仍横且 `override` 仍在（旧代码会在这里被 `beginLoading` 清掉）；网络存储进过一次真实目录后关闭再进，回到连接列表（`aFileHead.hidden=true`、源卡数量不变）；本地 154 行目录滚到 600 后点刷新，`scrollTop` 回到 0；seek 后 `#toastStack` 不再出现「跳转到」。同一轮 `npm run check:storage` / `check:episode` 及除已知红项（`check:audio`、`check:navigation`）外的纯 Node 检查通过。

2026-12-14 浮层点空白 + 下一集真机验证（一加 Pad OPD2407，Android 16，构建戳 `1214-1130`，debug + release 同戳已装；`tmp/verify-dismiss-next.cjs` / `tmp/verify-next-single.cjs` / `tmp/verify-next-buttontap.cjs`，CDP touch 真触摸）：154 集目录播放中 —— 播放列表、信息卡、音轨面板、齿轮面板、弹幕设置面板全部「点画面空白关闭，且 `art.video.paused` 前后不变」（关闭那一下没有穿到播放器）；首页打开播放列表点空白同样关闭。控制栏 `#ctlNext` 在多集目录可用（布局顺序：播放/暂停 → 下一集 → 音量 → 时间），真实触摸点击确实换到下一集且不改播放状态；单文件临时目录里 `__BplayerNextState().available=false`、按钮带 `is-disabled`、点击不换片。`npm run check` 除已知红项（`check:audio`、`check:navigation`）外 14 项纯 Node 检查全绿。release 包只抽查了首页版本行 `v0.2.6 · 1214-1130`（无 devtools）。

2026-12-14 切集保持方向（形状不重选）真机验证（一加 Pad OPD2407，构建戳 `1214-1137`，debug + release 同戳已装，`tmp/verify-1214-episode-orientation.cjs`）：系统自动旋转开着（`autoRotate=1`）时，第 3 集 3840×2160 进入后横屏（`shape=landscape`）；同会话切到第 4 集 2160×2160，窗口仍横、`shape` 不变、`override` 仍为空（旧逻辑在这里按「宽 ≤ 高」转竖屏）；退出后直接从第 4 集进入则按形状竖屏（`shape=portrait`）；点「横屏」写入 `override=landscape` 后再切回第 3 集仍横且覆盖保留。13/13 项检查通过；`check:episode` 20 条断言与其余纯 Node 检查全绿（`check:audio` / `check:navigation` 仍是已知红项）。release 包首页版本行 `v0.2.6 · 1214-1137`。

## 7. 注意的坑

- **测试口只在 debug 且带 `bplayerTestToken` 启动，release 无端口**：`BuildConfig.TEST_HOOKS` 仅 debug 为 `true`，启动 Intent 还要带 `^[0-9a-fA-F]{32,128}$` 的 `bplayerTestToken`（可选 `bplayerTestPort`，缺省 9333），且只在 `onCreate` 读、`onNewIntent` 不重读；端口 9333 被占时静默不启动（`testHookActive=false`），设备测试先 `am force-stop` 再 `am start`，结束在 `finally` 里移除 `adb forward` 与进程环境里的令牌。契约与命令见 `docs/test-hooks.md`。
- **`SurfaceView` 在 Tauri 里永远显示不出来，必须用 `TextureView`**（2026-11-18 实测，代价是五轮排查）。现象极具误导性：mpv 报 `vo=gpu configured=yes`、`attaches=2 attachValid=true`、`hwdec=mediacodec`、`android-surface-size` 正确，屏幕却全黑。根因是 Tauri 的 WebView 走自己的 `SurfaceControl` 合成层，那一层恒定压在 `SurfaceView` 的 media sublayer 之上，页面透明与否都挡。`setZOrderMediaOverlay(true)` 和 `setLayerType(LAYER_TYPE_HARDWARE)` 都无效；`setZOrderOnTop(true)` 能出画面但会把弹幕整个盖住。换成 `TextureView`（普通 View，走常规合成顺序，加在 content 的 index 0）才通。**另外 `TextureView.setBackgroundColor()` 会抛 `UnsupportedOperationException`**，别拿它做诊断填充。
- **假 video 的方法必须可写**：垫片的 `define()` 只设了 `configurable`，Artplayer 在某些路径上会给 `$video.play` 重新赋值，报 `Cannot assign to read only property 'play'`。`define()` 里要补 `writable: true`。
- **`currentTime` 变量不在 `setVideoFromUrl` 的作用域里**：想给 mpv 传路径只能在调用点（`loadVideoSource`）拿 `path` 自己算——本地路径原样传，`/@network/...` 必须先转成 `mediaUrl(path)`（`asset://` 是 WebView 私有协议，mpv 读不到）。
- **mpv 加载完再 `play()` 会让播放器停在 0**：`loadfile` 之后、文件就绪之前落下的 `pause=false` 会被后续状态覆盖，表现为「加载完了但停在 0 秒」，30 秒后 `android-shell.js` 的加载看门狗弹"连接或缓冲超时"。要在 `open()` 里**先** `bridge.play()` 再等加载。
- **垫片在暂停态不发 `timeupdate`**（弹幕循环要停），但进度条和时间显示只认这个事件；暂停中拖动进度条必须由接线层补发一次 `emitTimeupdate()`，否则 UI 停在旧秒数。
- **`sub-pos` 对文本字幕和位图字幕是两套语义**（2026-11-19 实测更正）：开启 `sub-use-margins=no` 后文本/ASS 字幕的 `sub-pos` 百分比基准是**视频画面高度**（mpv 默认按窗口高度，会落进窗口 letterbox）；位图（PGS/VobSub）则是「只移动画布下半部对象，按 `(100-p)/100 × 画布高` 向上推移」，`p=100` 时位移为 0 = 保持片源原始位置。**同一个百分比喂两边必然错一边**，所以 `ui/index.html` 的 `pushMpvSubtitleStyle()` 按 codec 分派（辅助函数 `mpvSubKeepsSourcePosition()`：位图 codec + `ass|ssa`）：纯文本给 95（画面底边上方 5%），ASS/SSA 和位图给 100（保留片源位置）。**判断类型必须看 `codec`，不能看 `tracks()` 的 `image` 字段**——实测 mpv 对 `hdmv_pgs_subtitle` 返回 `image: false`，照着它判断会让 PGS 走进文本分支被塞文本轨的 sub-pos，字幕因此偏离片源位置。
- **mpv 字幕定位对齐 VLC（2026-12-21）**：`MPVView.initialize()` 设 `sub-use-margins=no`（libass 只用画面矩形 `frame_content` 并把字幕裁剪在画面内，不排进窗口黑边）+ `sub-margin-y=0`（去掉 libass 默认 34 底边距，位置完全由 `sub-pos` 控制），保留 `sub-scale-by-window=yes` / `image-subs-video-resolution=no`。`pushMpvSubtitleStyle()` 用 `mpvSubKeepsSourcePosition()` 判定：只有纯文本（非 ASS/SSA、非位图）下发 `sub-pos=95`，ASS/SSA 与位图都下发 `100`（保留片源 libass/画布位置，对齐 VLC）；旧的 `MPV_SUB_POS_SLOPE/MARGIN/SLACK` 与 `mpvSubPos()` 窗口百分比拟合（`视觉底边% ≈ 0.955 × sub-pos + 4.5% − 5.3%×字号`）已删除，`android-native-player.js` 的空转 `syncSubtitlePlacement()` 一并删除。Web 层拖入字幕仍由 `AndroidSubtitleView.placement()` 按画面底边 − 5% 定位。
- **烧录黑边检测不能照抄桌面的 canvas 采样**（2026-12-13 移植 b20984b）：桌面把 `art.video` 画进 96×96 画布数全黑行；这里的 `<video>` 是假垫片，`drawImage` 采不到任何帧。改原生截帧时**必须只带 `video` 标志**（`screenshot-to-file <path> video`）——带 `subtitles` 会把 libass/PGS 字幕算成「有内容」，带 `window` 会把 mpv 自己的窗口黑边一起算进去，两种都会让检测永远得不出黑边。截图是 mpv 异步落盘的，桥方法立刻返回、结果经 `window.__bplayerContentBounds(token, top, bottom)` 回推；**必须带 token**：换片后上一部迟到的采样结果不能套到新片上。内容边界只做单调更新（内容区只变大），整帧全黑或截不到帧时不更新、退回按整帧算；软横屏（`body.soft-rotate`）下画面被 mpv 转了 90°，行与上下对不上，直接不采样。
- **`sid` 是黏性 option**：上一部手动选的轨号、甚至「关闭字幕」写的 `sid=no` 会带到下一部，表现为连播时「这集没字幕」。换片要在 `resetSidecars()` 里调一次 `setSidAuto()` 复位成 `sid=auto`。
- **`sub-auto=fuzzy` 已经加载的外挂不要再 `sub-add` 一遍**：会造成同一条字幕出现两条轨道。按 `external-filename` 建索引去重、复用已有 sid。
- **mpv 模式的字幕有两条渲染路径，必须互斥**：内嵌轨与菜单选的外挂走 libass，运行时拖入的纯文本字幕只能走 Web 层（`sub-add` 加不了内存文本）。Web 层挂载时要 `setSubVisible(false)` 压住 mpv 轨，卸载时恢复，否则两层字幕重影。
- **软横屏只能让 mpv 转画面，不要让 View 转**：`TextureView.rotation + scaleX/scaleY` 会把画面缩成竖长条，`Matrix.postRotate + postScale` 会缩成方块——两者都是「先把画面 contain 进竖窗口的位图，再旋转那张图」，比例已经丢了。`video-rotate=90` 是 mpv 先转画面再按新宽高 contain，宽度自然铺满。
- **`setRequestedOrientation` 在大屏上不是被忽略就是被裁矮，别再用它强迫横屏**：Android 16 官方文档写的是「以 API 36 为目标平台的应用」，ColorOS 对 `targetSdk=35` 的应用也照样忽略横屏请求（`h1318dp` + `ROTATION_0` 纹丝不动）；荣耀 VER-AN10 展开态则给出缩小的兼容窗口。两者都说明大屏「横屏」只能走前端软横屏（转 mpv 画面）。
- **折叠屏展开态底部灰块是窗口被横屏请求裁矮，不是 mpv letterbox**（2026-12-22 真机定位）：荣耀 VER-AN10（Android 17，物理屏 2156×2344，408dpi→CSS 845×919，展开 sw=845dp）在 MainActivity 因 `largeScreen && playbackShape=="landscape"` 设了 `requestedOrientation = SCREEN_ORIENTATION_LANDSCAPE(0)`。`dumpsys window`：应用窗口 `Requested w=2156 h=1983`、`frame=[0,0][2156,1983]`、`mAppBounds=Rect(0,0-2156,1983)`、配置 `land sw778dp w845dp h778dp`，ActivityRecord `requestedOrientation=SCREEN_ORIENTATION_LANDSCAPE`，而 `mMaxBounds` 仍是 2156×2344；系统 Taskbar 窗口 `frame=[0,1885][2156,2344]` 可见，应用底边以下是系统桌面壁纸。`AndroidMpv.debug()` 同步变成 `size=2156x1983`（`innerHeight` 从 919 变 777 CSS px）。逐行量修复前截图：彩色视频占 y=385..1596（高 1212，宽 2156 满宽），在 1983 高的应用窗口里上下黑边 385/386 完全对称；y=1983..2343 的 361px 是窗口之外露出的灰块。也就是说 mpv 没算错：视频在「被裁矮的窗口」里居中正常，整窗比屏幕矮了 361px。真机逐个探测原始值：`0 LANDSCAPE`、`11 USER_LANDSCAPE`、`6 SENSOR_LANDSCAPE` 都变 845×777 / `requested=… config=2 sw=778`；`2 USER`、`4 SENSOR`、`1 PORTRAIT`、`12 USER_PORTRAIT`、`13 FULL_USER`、`14 LOCKED`、`-1 UNSPECIFIED` 均保持 845×919 满窗。播放中只把请求改回 `USER`，`android-surface-size` 立刻回到 2156×2344、视频在整屏上下对称（各 566px）。**修法**：大屏播放页 `applyPlaybackOrientation()` 不再请求横屏方向、统一 `USER`；不要试图在 mpv 的 aspect/字幕/TextureView 尺寸公式里补偿这个灰块。对照：VLC for Android 3.6.5（本机装的是 3.7.2，窗口实测 `frame=[0,0][2156,2344]`、`ROTATION_0`、配置 port 满窗）的 `VideoPlayerActivity` 默认屏幕方向设置 99 → `PlayerOrientationMode(false)` → `getScreenOrientation()` 返回 `SCREEN_ORIENTATION_FULL_SENSOR`，启动时不锁定横竖屏；其 `VLCVideoLayout`（`video_layout`，`MATCH_PARENT`、黑底、`fitsSystemWindows=false`）铺满整个 Activity，控件容器 `player_ui_container` 只作为覆盖兄弟层，`VideoHelper` 用父 FrameLayout 的实测宽高算视频等比矩形再 `setLayoutParams` 让 SurfaceView 居中，完全展开时 `manageHinge/resetHingeLayout` 恢复 `MATCH_PARENT`，没有针对底部空白的特殊偏移。VLC 只是窗口始终等于整块屏 + 黑舞台满窗；我们修好后同样由 mpv 在满窗黑底内居中。
- **debug 包不能用 `.debug` 作 applicationId 后缀**（2026-11-19 实测，ColorOS/OxygenOS）：`applicationId` 以 `.debug` 结尾的构建，装完立刻被游戏空间当成游戏——左上角出现半透明游戏助手把手，并在 global settings 写入 `oplus_games_low_latency_state=<pkg>:1`。同一次构建里 `debuggable=true`、label 含 "debug"、缺 `appCategory` 都**不是**原因（逐个隔离验证过），换后缀为 `.dbg` 即消失。判据：`adb shell settings list global | grep -i oplus_games_low_latency` 能看到被标记的包；卸载后这条记录不清除（残留但不触发）。Manifest 里声明 `android:appCategory="video"` 是对分类器的正面信号，保留。
- **`adb install` 返回 Success 不等于装完**：OEM 安装器会拦在「继续安装」确认页，命令已经返回成功但设备还停在那里。确认方法是看 `dumpsys window | grep mCurrentFocus` 是否已到 `InstallFinishActivity`，或直接 `adb shell input tap` 点掉；不要拿 `Success` 当验收依据。
- **查 APK 内的 AndroidManifest.xml 必须用 aapt2**：它是二进制 AXML，按 UTF-8 解码再字符串匹配会给出稳定的**假阴性**（源码明明写了、查出来是「不存在」）。用 `aapt2 dump xmltree --file AndroidManifest.xml <apk>`，或退一步用 `dumpsys package <pkg>` 看运行时视角。同类二进制资源（resources.arsc、dex）都要用对应工具解析。
- 这台设备（荣耀 VER-AN10）的 **logcat 全程被厂商加密**，`adb logcat` 读不到任何应用日志。排查只能靠：把状态暴露成 `@JavascriptInterface` 方法用 CDP 读，或 `Thread.setDefaultUncaughtExceptionHandler` 把堆栈写到 `getExternalFilesDir()/crash.txt` 再 `adb shell cat`。
- `.stage` 等元素带 `animation-fill-mode: both` 的 identity `transform` 会形成 containing block，fixed 后代无法全屏；全屏规则必须落在 `.stage` 上并清 `transform/animation`。
- 原 CSS `#aFileMask{display:flex}` 会压过 `[hidden]`，需要 `#aFileMask[hidden]{display:none!important}`。
- 播放列表曾因同样的 animation transform 永远展开，必须用 `!important` 压回 `translateX`。
- 弹幕/字幕/音轨浮窗在桌面是 `position:fixed; right:16px; bottom:64px`，手机上统一改成底部面板，z-index 必须高于全屏舞台。
- WebView 中 `crossOrigin` 媒体与 asset 协议有关；Range 上限约 1 MB。
- 音轨「停流」只写在 `hooks.stream` 里是不够的：`select()` 命中缓存（cached）、自动转换已关闭（disabled）、prepare 抛错（error）三个出口都不经过 `hooks.stream`，所以停流必须接到音频会话的 `resetTrack` 事件上。实测（真机、debug 包）：流式在播时切轨，修的正是这条钩子——`__bplayerStream()` 必须在切轨后变回 `null`，否则旧 ffmpeg 会继续把整轨转完。
- 流式转完后 `s.eof = true`，此时 `MediaSource.readyState` 已是 `ended`，`trimStreamBuffer()` 直接返回 false（`SourceBuffer.remove` 在 ended 后会抛 InvalidStateError）——也就是说 **eof 之后不会再回收任何缓冲**，而被回收掉的播放头前 60 秒永远补不回来。往回拖必须重起一路流，`scheduleStreamRestart()` 里那行 `s.eof` 短路就是「转完再看片头 = 永久静音且无提示」的根因。
- 手机上的 ffmpeg 只有 **约 2x 实时**（真机实测：600 秒 AC3 片转 AAC，一分钟只推进约 130 秒音频），比桌面慢一个量级。这意味着：整段转码回退路径在一集 45 分钟片子上要跑 20 分钟以上；验证 eof 相关逻辑时不要按桌面速度估时间，几百秒的测试片就要等一两分钟。
- 无线调试的 `5555` 端口会随手机休眠掉线（表现为 `adb: device not found`，`adb shell` 静默返回空）。探针脚本不要硬编码 `-s 192.168.1.6:5555`，应遍历 `adb devices` 里处于 `device` 状态的通道逐个试 `pidof`，用能跑通的那条。
- WebView 的 devtools socket 只有 **debug 包**才有（形如 `@webview_devtools_remote_<pid>`）；release 包只剩一个不可连的 `@chrome_devtools_remote`。所以 CDP 真机验证一律装 debug 包，release 包只做功能抽查。
- 上传 APK 到 GitHub Release：debug 包必须排在正式包**下面**，但 GitHub 的资产列表**按文件名排序、不是上传顺序**（上传先后对显示毫无影响）。`Bplayer-Android-0.1.4-debug.apk` 与 `Bplayer-Android-0.1.4.apk` 在第 21 个字符处是 `-`(0x2D) vs `.`(0x2E)，`-` 更小，所以 debug 会永远顶在最上面、用户一眼点错（debug 包带 `.debug` 包名、与正式包不覆盖安装、体积大一倍）。修法是把版本号后移：debug 命名成 `Bplayer-Android-debug-<ver>.apk`，正式包是 `Bplayer-Android-<ver>.apk`，这样 `0`(0x30) < `d`(0x64)，正式包才排前面。`UpdateChecker` 从 `latest.json` 的 `asset` / `debug` 轨道取包，改名不影响自动更新。发布时 `latest.json` 也要一并上传到 Release（`releases/latest/download/latest.json` 才能解析到）。
- **齿轮菜单只认 `art.setting.add()`**（2026-12-13）：Artplayer 的 setting 面板条目只有两个来源——`option.playbackRate / aspectRatio / flip / subtitleOffset` 生成的内置项，和 `option.settings` / `art.setting.add()` 传进去的自定义项。自己在控制栏塞一个按钮不会让它出现在齿轮里。`onSelect` 挂在父项上：叶子被点时 Artplayer 先把父项 tooltip 设成叶子文案，再用返回值覆盖，所以返回值要返回 `item.html`，否则父项右侧显示成 `[object Object]`。
- **播完不能静默停住**：`__BplayerNext` 以前只在「还有下一集」时切集，末集播完就停、没有任何提示。现在任何一种循环方式都不能停：换过去还是当前这一集（单集循环 / 列表只有一集）或根本没有播放列表（`nextEpisodeIndex` 返回 `-1`）时都走 `replayCurrent()` 原地重播。随机播放必须在「除当前集以外的 len-1 个」里等概率挑——直接 `floor(rnd*len)` 会挑回当前集，等于单集循环。
- **换集失败要有提示**：`desktopLoadVideo` 以前是裸调用，失败会变成 unhandled rejection，用户只看到画面停住。现在 `__BplayerNext` 里 `Promise.resolve(desktopLoadVideo(...)).catch(...)` 弹「切换失败」。注意 `desktopLoadVideo` 自己会吞掉 `loadVideoSource` 的错误并交给 `AndroidPlayback.fail()` 画在加载面板上，所以这条 catch 只兜 `begin()` 之前就抛出来的情况。
- **关浮层那一下不能让它穿到播放器**（2026-12-14）：浮层是 body 级 fixed，点击会落到 `$video` 上触发播放/暂停；`android-shell.js` 必须把 document 的 click 监听注册成**捕获阶段**（`addEventListener("click", fn, true)`）并在 `navigation.clear()` 后 `preventDefault()/stopPropagation()`，否则「面板关了、视频也暂停了」。Artplayer 齿轮面板自带 document click 的 focus/blur 关闭，不吞掉会被处理两次。齿轮与弹幕设置面板打开时手势层要整体让路（`eligible()` 里补 `#player .art-setting-show` / `.mDanControls.is-config-open`）：左右 40% 区域的 touchend 会 `preventDefault()` 掉 click，漏补就收不起来。
- **手动「下一集」的可用性跟自动换集不是一回事**（2026-12-14）：`__BplayerNext()` 按循环方式决定播完去哪（单集循环 = 原地重播），控制栏按钮走 `manualNextIndex()`：单集循环下手动点也要往前换、随机播放不挑当前集。置灰状态必须在 `renderPlaylist()` 与 `art.on("control")` 显示时刷新（`__BplayerNextState` / `__bplayerRefreshNext`），列表只有一集或当前片不在列表里就置灰；只在创建按钮时算一次会一直停在旧状态。
- **提示不能搬进 `#stage`**（2026-12-13）：播放页的 `.stage` 是 `position:fixed + z-index:99990` 的堆叠上下文，把 `#toastStack` 挪进去，提示会掉到 `#mTop(100000)` / `#mLoading(200005)` / `#mResumePrompt(200010)` / `#mTouchLock(200020)` 之下——顶栏一显示就把左上角的提示盖住、加载中完全看不见。桌面版把节点放进 `#stage` 是因为那里没有这些层；手机壳要保持 body 级 sibling + 自己的 `z-index:200010`，靠 `left/top` + 安全区贴到播放器左上角（`top` 取 `safe-area-inset-top + 66px` 让开顶栏）。
- **设置项加字段要升 `SETTINGS_VER` 并同步 `probe/keep-screen-on-check.cjs`**：那个检查断言的是存档对象的**完整形状**（`assert.deepEqual(persisted, {...})`），加字段/升版本号而不改它，`npm run check` 会红。
- **真机调试环境（这台一加 Pad + 本机 shell）**：`adb` daemon 会在每条命令结束后被回收，所以每条命令都要先 `adb connect 192.168.1.8:5555`（配对码过期时用 `adb pair <ip>:<配对口> <码>`，连接口仍是 5555），`adb forward` 也得跟着重做；Android 16 上 `adb shell appops set <pkg> MANAGE_EXTERNAL_STORAGE allow` 直接抛 `SecurityException`（uid 2000 没有 `MANAGE_APP_OPS_MODES`），新装的包要在「所有文件访问」页手动授权；release 包没有 devtools socket，只能用窗口焦点 + 截图抽查，CDP 验证一律走 debug 包。
- **齿轮面板会被「锁定 / 适应」压住**（2026-12-13 真机截图）：两者都落在控制栏上方的右侧，面板一打开 body 级的 `#mPlayerActions`（z-index 100015）就盖住面板右上角，「正常」那一列被遮。`android-player-tools.js` 的 `attach()` 按 `setting` 事件给按钮加 `.settings-open` 收起来，面板关掉恢复。别改成挪面板位置——面板宽度、控制栏高度随横竖屏和宽屏变化，挪不干净。
- **mpv 开着 `keep-open=yes`，播到片尾不会发 END_FILE**（2026-12-13 真机实测）：`MPVView` 的 `eventEndFile` 因此永远等不到，`__mpvEndFile(0)` 不会来，前端也就收不到 `video:ended` —— 表现是**播完停在这一集最后一帧、循环方式全部失效**（手动调 `__BplayerNext()` 是好的，所以只看函数不看链路会漏）。补法在 `android-native-player.js`：4Hz push 里按 `eof-reached` 的 false→true 跃变自己发 `ended`（`sendEnded()` 带一次性闸门，`open()`/`close()` 先置真，免得上一部残留的 eof 把新片直接顶到下一集）。真机验证必须**让片子自然播到头**，不能只调函数。
- **烧录黑边检测这组函数必须留在 `initDesktop()` 内部**（2026-12-13，代价是两轮返工）：它们要读写 `subtitleView` / `applySubtitleStyle`，而这两个都是 `initDesktop()` 的局部变量。搬出去 → `resetContentBounds` 报 `subtitleView is not defined`，`desktopLoadVideo` 在 `resetSidecars()` 就抛、最近播放点了没反应；留在里面 → `createPlayer`（在 `initDesktop()` 外面）按标识符直接引用会报 `sampleContentBounds is not defined`。**唯一正确的形状**：函数定义在 `initDesktop()` 内并挂到 `window.__bplayerSampleContentBounds` / `__bplayerSampleContentBoundsThrottled`，`createPlayer` 的 `loadedmetadata` / `seeked` / `timeupdate` 监听器在**事件触发时**经 `window` 取（惰性查找），不能注册时按标识符引用。**别用 `typeof x !== 'undefined'` 守卫糊过去**——那只是把 ReferenceError 换成静默不执行。
- **`libmpv-release.aar` 没有图像编码器，`screenshot-to-file` 必然失败**（2026-12-13 真机 logcat）：`[screenshot:error] Could not open libavcodec encoder for saving images` → `Error writing file …/cache/content-bounds.jpg` → `[cplayer:error] Error writing screenshot!`。表现是前端 `contentBounds.sampled` 恒为 false、回调每次都是 `null,null`，**不报错也不生效**。`MPVLib` 只暴露 `command(String[])`（void）和基本类型属性，`screenshot-raw` 的 raw 数据没有取回通道，所以「让 mpv 截一帧」这条路在这套封装上走不通；可行的替代是 `MPVView.getBitmap()`，但它含 libass/PGS 字幕行（不是全黑行，会被当成「有内容」）且是整块 TextureView（含窗口 letterbox），需要采样瞬间临时 `sub-visibility=no` + 前端把画面框比例传下去裁剪。
- **原生侧的一次性标志必须 `finally` 复位**：`AndroidMpv.sampleContentBounds` 的 `sampling`（`AtomicBoolean`）原先在后台线程里按顺序 `set(false)`，`readContentBounds` 一旦抛异常就永久卡在 true，之后每次调用都在 `compareAndSet` 直接返回 false，这台设备上就再也采不到黑边。现在 decode + `file.delete()` + `sampling.set(false)` 都在 `finally` 里。
- **切到 mpv 字幕轨后必须补调 `applySubtitleStyle()`**（2026-12-13）：`mountSubtitle()` 走 `setSid()` / `addSub()` 之后不调它，`sub-pos` / `sub-scale` 等属性就不会下发给 libass，表现是「菜单里选了字幕但画面上什么都没有」。
- **切字幕卡顿是 mpv 的向后 seek**（2026-12-13）：mpv 切字幕轨时默认会 seek 到上一个视频关键帧（字幕流与视频关键帧不对齐），PC 上文件在本地瞬间完成，Android 上文件在 NAS/SMB 就会 buffering 卡 1–3 秒。`MPVView.initialize()` 里加了 `hr-seek=yes`（不强制对齐关键帧）——**注意它没有消除网络存储上的静帧**：同一片源放本地 `Download` 目录静帧明显缩短，说明剩下的时间是重填 demuxer 缓存，不是 seek 策略。所以这条坑的结论是「别指望 option 解决，必须给用户缓冲提示」（见 §3 缓冲提示）。
- **网络 seek 的静帧期间 `paused-for-cache` 可以全程为 false**（2026-12-13 真机采样）：NAS 上 seek 到 +1500s，`timePos` 冻结约 2.8 秒，`AndroidMpv.buffering()` 每 400ms 采样**全部是 false**。只看 `paused-for-cache` 会把整段静帧漏掉，必须同时看「在播、未到片尾、时长已知但 `timePos` 连续不动」。同理 `pushState()` 里那条 `paused && !eof && !moved` 的提前 return 会让指示停止更新，缓冲检测要放在它**之前**。
- **续播弹层的「取消」是「从头播放」，不是退出播放**（2026-12-13）：`android-player-tools.js` 里那个按钮以前直接调 `AndroidPlayback.exit()`，用户点「取消」会被踢回列表；现在走 `chooseResume(false)`（清续播记录 + `currentTime=0` + `play()`）。
- **平板播视频被系统压 50Hz（judder，非代码 bug，2026-12-13 未解决）**：一加 Pad OPD2407 上本 App 播**任何**视频（24p/60fps、SDR/HDR 都试过）时 `dumpsys SurfaceFlinger` 的 `activeMode` 恒为 50Hz。App 侧请求全被无视：`Surface.setFrameRate(60, FIXED_SOURCE, ALWAYS)` 只产生 `requestedFrameRate: 60.00 Hz ExactOrMultiple` 的 vote 却不切档；`window.preferredDisplayModeId/preferredRefreshRate` 无效；播放中把系统 `oplus_customize_screen_refresh_rate` 改成 3（全局 120Hz）会立刻被抢回 50；原版 0.2.4（完全不请求帧率）同样 50Hz；去掉 Manifest `appCategory="video"` 也无效（顺带排除了它）。**但 MX Player 播同一片能到 90Hz**——所以不是设备不能高刷，而是 OnePlus/MTK 针对「非白名单 App + 视频走 TextureView 合成（在 App 窗口内，而非独立 SurfaceView 层）」的「视频→50Hz」策略。50Hz 播 23.976/60fps 必然帧间距抖动（judder），而 mpv 的 vo/decoder/迟到/错时丢帧计数**仍全是 0**——「看起来像掉帧」其实不是解码丢帧。App 内无法解决；根治要在设备侧（OnePlus 显示设置/白名单）或改 SurfaceView 合成（受上面第一条 Tauri 限制）。排查时别把「大文件/4K/HDR」当原因，实测 1080p SDR 一样 50Hz。
- **「加载中」误闪是 0.25s 阈值 bug（已修，2026-12-13）**：`android-native-player.js` 旧的 `moved = Math.abs(time - lastPush.time) > 0.25` 与 250ms 轮询周期相同 → 正常播放每格媒体时间推进≈0.25s，永不满足 `>0.25` → 连续 6 格就误弹「加载中」。现为纯函数 `bufferIndicatorStep`（30ms 阈值 + 墙钟累计），`npm run check:buffer` 覆盖（0.25/0.208 抖动序列不再误报、真冻住 ≥1.5s 仍报）。详见 §3 缓冲提示。
- **网络片「播几秒回开头死循环」**（2026-12-13 荣耀 VER-AN10 实测修）：症状=网络《潘神》播 ~3-4s 就跳回 0 循环。两条叠加：(1) 媒体代理在 ~17MB 处一次瞬时短读/断流，`PositionedNetworkStream.read` 读到 0 就抛 `NetworkFailure` 掐断整条 HTTP 响应 → mpv 收到 `Transferred a partial file` → `Corrupt file detected`（有时直接判 EOF）；(2) 前端把任何 `eof-reached` 都当「播完」，按循环方式回到 0。修法：① `PositionedNetworkStream.read` 对一个字节都没读到的窗口重试（最多 4×60ms）再判失败，不再一读到 0 就断流；② `android-native-player.js` 的 pushState 里 `eof` 且「剩余时长 > 3s」视为过早 EOF（读流错误），就地回退 2 秒重试、绝不回 0，只有真正接近片尾（剩余 < 3s）才 `sendEnded()` 走正常循环；③ 顺带停掉坏掉的烧录黑边抓帧（见下条），它每 ~1s 抓一次帧必失败还带出音频 underrun，是「每隔几秒卡一下」的噪声源。真机验证：从 0 连播 67 秒零回跳，日志 `screenshot-to-file=0 / transfer failed=0 / corrupt=0`。
- **烧录黑边采样已停用**（2026-12-13）：`libmpv-release.aar` 无图像编码器，`screenshot-to-file` 必失败（见上面那条），而它在 `timeupdate` 上每 ~1s 触发一次抓帧、每次还带出一次 `Audio device underrun detected`。`index.html` 的 `sampleContentBounds()` 现在直接 `return`（contentBounds 保持整帧 top=0/bottom=1，这正是取不到内容边界时的兜底），字幕位置不受影响。要恢复得先换带图像编码器的 libmpv 并改走 `TextureView.getBitmap()` 裁剪。
- **原生桥必须校验调用页来源（2026-12-14 安全审查修复）**：所有 `@JavascriptInterface` 方法都要用 `trustedPage()`（scheme=http、host=tauri.localhost、port=-1/80）校验调用页，否则外部网页被加载进 WebView 时能驱动原生能力。本轮补查的：`AndroidUI` 全部方法、`AndroidMpv` 的 `open/addSub/addAudio/tracks/mediaTitle/stats/debug/subStyle/sampleContentBounds/stop/setVideoRotation`、`AndroidNetwork.mediaUrl`、`AndroidPlaybackAudio.requestFocus/abandonFocus`、`AndroidUpdate.state/versionName`。**热路径只读 getter（`timePos`/`volume`/`paused`…）故意不查**——每帧读一次 `webView.url` 不划算，且它们不越权。新增桥方法时先加这个检查。另：`tauri.conf.json` 的 `assetProtocol.scope` 去掉 `**`，只留 `/sdcard/**`、`/storage/**`；`AndroidNetwork.listing/scan` 给目录项加 10000 条上限（超限带 `truncated` 标记）。
- **原生桥校验来源不能在 JavaBridge 线程直接读 `webView.url`（2026-12-14 实测踩坑）**：`@JavascriptInterface` 方法跑在 JavaBridge 线程，直接 `webView.url` 会抛 `Error invoking xxx: Java exception was raised during method invocation`（`AndroidUI.buildKind()` 当场炸）。统一改走 `BridgeOrigin.isTrusted(webView)`：把 `getUrl()` 投到 UI 线程、用 `FutureTask` 同步取回（一般几毫秒，500ms 超时兜底 false）。**不做缓存**——缓存会让「导航到外部页之后的第一call」漏放，等于没防。`AndroidThumbnails` 的 `trusted()` 本来就在 `main.post`（UI 线程）里读 URL，未改。
- **切集不能重设方向，覆盖只在退出播放时清（2026-12-14 用户报障修）**：`android-shell.js` 的 `beginLoading` 以前调 `setVideoOrientation(0, 0)`，原生把它当 `playbackShape=home`，顺手清掉 `playbackOrientationOverride`；锁竖屏手机上手动按「横屏」看片，换下一集会先转回竖屏再播放。现在换集不碰方向（`beginLoading` 不调方向桥、不改 `playbackShape`），手动覆盖一直保持到 `exitPlaying`；`probe/episode-continuity-check.cjs`（`npm run check:episode`）锁住「begin 不重设 / exit 复位 / 原生只有一处清空」。
- **网络浏览路径记忆不能全局化**：原来的「从哪部片进来、退出回哪」是快照（`AndroidFiles.restore(snapshot)`）的职责，不能拿一个全局 `networkDir` 让所有入口都跳回上次目录。2026-12-14 起网络存储/网络 tab 一律 `showSources()` 从连接列表开始，`android-storage.js` 不再读写 `bplayer.android.networkDir`；本地 `localDir` 仍保留（单一存储，跳到上次目录符合预期）。旧 localStorage 键可能残留，但已无人读取。
- **刷新目录必须显式 `{resetScroll:true}`**：`navigate()` 默认先 `rememberPosition()`、渲染时再 `restorePosition()`（这是返回上级时保留滚动锚点的机制）。刷新按钮 `#aFileRefresh` 若直接 `navigate(requestedDir)` 就会把刷新前的半中央位置原样恢复；必须跳过 remember 并删掉该路由的旧位置，列表才从第一条开始。
- **跳转吐司已删**：`index.html` 的 `art.on('seek')` 原来每次 seek 都弹「跳转到 XX:XX」（进度条拖动、双击跳转都会触发），用户 2026-12-14 要求去掉。别在 `seek`/`seeking` 事件里再加提示；双击跳转的中央短提示（`AndroidPlayerTools.notify`）是另一条链路，保留。

2026-12-22 字幕菜单设置区排版（荣耀 VER-AN10，Android 17，debug + release 同戳 `1222-0047` 已装）：真机 release 打开《Pan's Labyrinth》实际片源（6 项字幕、长外挂文件名），设置区已是「时间一行／外观三列／语言一行」，不再有错位的两列框。debug 包用 7 项字幕夹具（含换行的长文件名）经 CDP 核对：`415×931`（三列各 115.25px）、`360×800`、`320×720`（三列各 80.21px，时间标签仍单行）、`845×919`（三列各 124.82px）、`931×415`（横屏面板整体滚动）全部满足面板不出界、无横向溢出、六个控件中心可命中；时间/外观/语言控件表面统一 48px 高，焦点描边变品牌粉并带外圈。文字与描边对比度：主标签 9.57:1、次标签 6.97:1、控件值 ≥14:1、描边 `#626c80` 对面板 3.42:1／对输入底色 3.04:1。交互回归：延时输入 `2.5` 得 2.5、`-1.5` 得 -1.5、时间归零回 0、输入 `99` 被夹到 10 且 `change` 后回显 `10`；字号 36／颜色 `#ffff00`／描边 4／语言 `zh-Hans` 同时写入 localStorage 并立即反映在 live 偏好，测试后已恢复。系统 `font_scale=1.3` 下实测 845px 宽仍单行、320px 宽时时间行与语言行自动把标签放到控件上方（不竖排、不重叠），随后已恢复 `1.0`。纯 Node 回归中除既有的 `check:audio`、`check:navigation` 外其余 14 项通过。

2026-12-22 折叠屏展开态底部灰块修复（荣耀 VER-AN10，Android 17，物理屏 2156×2344 / 408dpi，debug + release 同戳 `1222-0147`、同为 v0.2.8 已装，`dumpsys package` lastUpdate 01:51:04/01:51:08）：
- **修复前复现（debug `1222-0047` / 0.2.7）**：CDP `__BplayerDesktop.loadVideo('/sdcard/Download/bplayer-ui-fixture/pan-real-6s.mkv', null)`（3840×2076 HDR，项目 `tmp/research/fixtures/pan-real-6s.mkv` 推到设备）→ `AndroidMpv.debug()` `size=2156x1983`，`orientationState()` `shape=landscape requested=0 config=2 sw=778`，`inner=[845,777]`；ADB 物理截图逐行亮度带：视频 385..1596、灰块 1983..2343，应用窗口 2156×1983 内上下黑边对称。视频本身在 mpv 里居中正确，是窗口少了 361px 高。
- **修复后 debug `1222-0147`**：同一夹具、同一路径正常播放（`currentPath` 正确、`loading=false`、3840×2076、`vo=gpu configured=yes hwdec=mediacodec`）→ `inner=[845,919]`、`AndroidMpv.debug()` `size=2156x2344`、`orientationState()` `shape=landscape requested=2 config=1 sw=845`；`dumpsys` 应用 `Requested w=2156 h=2344`、`frame=[0,0][2156,2344]`、ActivityRecord `requestedOrientation=SCREEN_ORIENTATION_USER`；物理截图带只剩视频 566..1777（宽 2156 满宽，上下黑边各 566px 对称），底部 2344 像素内全黑无灰块、无桌面露出。
- **大屏按钮/软横屏回归（同一 debug 包，CDP 真实 `.click()`）**：正常播放 `req=2 override="" soft=false label=横屏`；点 1 次 `req=2 override=landscape soft=true label=竖屏 body 含 soft-rotate`、`mpv size=2156x2344`、`inner` 仍 845×919；再点 `req=1 override=portrait soft=false label=横屏`、body 无 soft-rotate；再点又进软横屏；`__aAndroidBack()` 退出后 `inner=[845,919] override="" req=2 soft=false body="" active=false`，下一部不会带着 rotate(90°)。软横屏物理截图全高铺满、左右黑边，无底部灰块。
- **release `1222-0147` 抽查**：首页版本行 `v0.2.8 · 1222-0147`（无 devtools）；点最近播放的《Pan's Labyrinth》旧记录、选「从头播放」后用同路径合成夹具实际播放：顶栏/弹幕正常，`dumpsys` 应用 `Requested w=2156 h=2344`、`frame=[0,0][2156,2344]`、`requestedOrientation=SCREEN_ORIENTATION_USER`；物理截图可见真实片源画面 + 顶部弹幕，视频带 589..1753（高 1165，上下黑边 589/590 对称），底部无灰块。验证后设备上的临时夹具已删除。
- **纯 Node 回归**：`node --check` 两个 JS 通过；`check:subtitle/sidecar/dismiss/file-order/resume/thumbnail/screen-on/storage/recent/loop/folder/subtitle-fallback/buffer/episode` 14 项通过，`check:audio`、`check:navigation` 仍为既有红项。
- **0.2.9 打包与安装复核（`1222-0210`，versionCode 2009；上一轮 `1222-0147` 是 0.2.8 的验收构建）**：`npm run android:dist` 用同一 `BPLAYER_BUILD_STAMP=1222-0210` 构建 debug + release 并生成 `bplayer-android/dist/Bplayer-Android-0.2.9.apk`（37,511,574 B，sha256 `bae82092…a74c8`）、`Bplayer-Android-debug-0.2.9.apk`（52,675,021 B，sha256 `e616eaca…0b90b`）、`latest.json`；清单里的 name/size/sha256 与两个构建产物一致，`tauri.properties` 为 `versionName=0.2.9` / `versionCode=2009`。两个包都已 `adb install -r` 到 192.168.1.6（VER-AN10），`dumpsys package`：release 包 `com.danmuku.bplayer.android` 与 debug 包 `com.danmuku.bplayer.android.dbg` 均 `versionName=0.2.9 versionCode=2009`，lastUpdateTime 02:12:48 / 02:12:49。复核：release 首页版本行 `v0.2.9 · 1222-0210`；debug 经 CDP `AndroidUI.buildKind()=debug 1222-0210`，播放 3840×2076 夹具 3.5s 后 `active=true loading=false inner=[845,919] mpv=vo=gpu configured=yes size=2156x2344 hwdec=mediacodec`、`orientationState=shape=landscape requested=2 config=1 sw=845`；release 点最近播放→从头播放实际出画面，`Requested w=2156 h=2344`、`frame=[0,0][2156,2344]`、`requestedOrientation=SCREEN_ORIENTATION_USER`，物理截图顶部弹幕/顶栏正常、画面从 y=589 起铺满屏宽，底部 2343 等像素采样全为 `(0,0,0)`，无灰块。验证用临时夹具随后已从设备删除。
