# AGENTS.md

> **改完代码、验证通过后立刻维护本文件（AGENTS.md）——不要等提交。** 新增/修改模块的细节写进 [docs/modules.md](docs/modules.md)（测试口写 §4.10），新踩的坑写进 §7「注意的坑」，行为有变就同步改已有描述。提交前再复核一遍，确保描述与最终代码一致。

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
  scripts/                构建辅助脚本（android-artifact-naming.mjs = APK 命名唯一来源；stage-apk.mjs 按它复制 APK 并生成 dist/latest.json）
  package.json            `npm run android:build`
probe/
  cdp-eval.js             CDP 求值小工具（调试 WebView 用）
research/
  android-port-research.md  移植调研、设备能力、阶段记录
```

## 3. 架构要点

前端壳、选文件、原生桥、返回导航、浮层收起、字幕/音轨/网络存储/方向/更新检查等架构细节与硬规则原文见 [docs/architecture.md](docs/architecture.md)。**改前端、原生桥、媒体链路、字幕或方向策略前先读对应小节**；最容易踩的坑见 §7。

## 4. 模块实现

逐个模块记录：职责、对外接口、内部数据流、失败语义。**「为什么这么写」在 §7 注意的坑里**。

## 4. 模块实现

逐模块职责、对外接口、数据流与失败语义见 [docs/modules.md](docs/modules.md)（含已下线的 Rust 与音轨处理链历史）。测试口见 §4.10。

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

**发布用固定目录 `bplayer-android/dist/`**：Gradle 的产物路径深、文件名固定不带版本、每次覆盖，发出去的包在本机不留痕迹。`npm run android:dist` = `npm run check:android-naming` + 两个构建（同一 `BPLAYER_BUILD_STAMP`）+ `scripts/stage-apk.mjs`。**所有产物名只从 `scripts/android-artifact-naming.mjs` 派生**（`androidTrackApkName` / `androidManifestEntry`，`stage-apk.mjs` 不再自己拼名字），脚本从 `package.json` 读版本号，把两个包复制成规范命名并生成 `latest.json`（UTF-8 多行；`notes` 取 `BPLAYER_RELEASE_NOTES` 环境变量，未设置时为空串；`publishedAt` 为当前 UTC ISO；`asset`/`debug` 各含 `name`/`size`/流式计算的 `sha256`/Release 下载 `url`）：

```
bplayer-android/dist/
  Bplayer-v<ver>-android-arm64.apk        正式包（产品 Bplayer，latest.json 轨道 asset）
  Bplayer-Debug-v<ver>-android-arm64.apk  debug 包（独立命名的产品 Bplayer-Debug，latest.json 轨道 debug）
  latest.json                             静态更新清单（UpdateChecker 数据源）
```

**命名规则（全平台固定骨架，2026-12-27 起，旧 `Bplayer-Android-<ver>.apk` 写法作废）**：`<产品名称>-v<版本号>-<平台>-<架构>.<扩展名>`，任何平台都不改字段顺序、分隔符或标签大小写。

- 正式产品名是 `Bplayer`：`strings.xml` 的 `app_name`/`main_activity_title` 与 `build.gradle.kts` 的 release `appName` 占位符都是它。`tauri.conf.json` 的 `productName` 是 Tauri 壳名 `Bplayer Android`（带空格，且 `Android` 是平台词），不符合产物产品名的字符集，不能拿来拼文件名。
- 平台标签小写 `android`；两份 APK 都由 `abiFilters += "arm64-v8a"` 只打 arm64，包内实测只有 `lib/arm64-v8a/*.so`，所以架构标签是 `arm64`。写 `Android`、`arm64-v8a`、`aarch64`、`armv7`、`universal` 都是错的。
- 版本号只在文件名里写成 `v<主>.<次>.<修订>`；`package.json`、`latest.json.version` 等元数据仍是裸 `0.2.9`。
- **debug 不是版本后的后缀，而是独立命名的产品 `Bplayer-Debug`**：`Bplayer-Debug-v<ver>-android-arm64.apk` 与正式包同骨架，没有 `-debug`/`-release`/`-final` 之类的尾巴。manifest 的键仍叫 `asset`（正式）/`debug`（debug 构建），那只是清单字段名，不出现文件里。
- Kotlin 侧不能 import JS，`AndroidArtifactNaming.kt` 由 `npm run android:naming` 从命名模块生成（`--check-kotlin` 可校验），**不要手改**；`npm run check:android-naming` 逐字节检查生成文件不漂移，并锁住名字、URL、排序事实与非法输入拒绝。
- **排序**：GitHub Release 资产按文件名字母序展示，`Bplayer-Debug-v…`（`D`=0x44）排在 `Bplayer-v…`（`v`=0x76）**前面**——这是固定骨架下的正常结果，不要为排序破坏骨架。发布说明/README 用明确文字和链接把正式包 `Bplayer-v<ver>-android-arm64.apk` 放在最前面（debug 包标注「仅供调试，与正式包不能互相覆盖安装」）；GitHub 的资产顺序不受上传顺序影响。

发版一律从这里上传新命名的 APK 和 `latest.json`，不要再往 `H:\tmp` 之类的地方临时改名。`dist/` 已 gitignore（二进制不进库），但留在项目内可追溯。

## 6. 已验证 / 已知限制

- 当前已知红项：`npm run check` 里的 `check:audio` 与 `check:navigation` 在本仓库 HEAD 上原本就是红的（对应旧音轨转码链已下线、navigation 探针断言过期），与测试口或新改动无关；其余纯 Node 检查应全绿。
- 真机验证覆盖异形契约播放、弹幕、文件夹连播、返回键/浮层、暂停与续播、折叠屏展开态与最新打包安装；逐轮记录（含测试夹具、构建戳与复核结果）见 [docs/verification-log.md](docs/verification-log.md)。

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
- **GitHub 上 debug 资产排在正式包前面是现行命名的正常结果，不要为排序改骨架**（2026-12-27 改名）：GitHub 资产列表**按文件名字母排序、不是上传顺序**。固定骨架 `<产品名>-v<版本>-<平台>-<架构>.<扩展名>` 下正式包是 `Bplayer-v<ver>-android-arm64.apk`，debug 渠道作为独立命名的产品 `Bplayer-Debug` 是 `Bplayer-Debug-v<ver>-android-arm64.apk`；`Bplayer-` 之后 `D`(0x44) < `v`(0x76)，所以 debug 显示在上面。**不要**把版本号后移、调换平台/架构、给 debug 另造版本后后缀，或恢复旧规则 `Bplayer-Android-<ver>.apk` / `Bplayer-Android-debug-<ver>.apk`（旧规则已废止，旧名也不被新 `UpdateChecker` 接受）。正式包靠发布说明/README 的清晰文字和直接链接突出，debug 行标明仅供调试（`.dbg` 包名、独立签名，与正式包不能互相覆盖）。`UpdateChecker` 仍按构建类型读 `latest.json` 的 `asset`（正式）/`debug`（debug 构建）轨道，但现在 `name` 必须逐字符等于本轨道的规范产物名、`url` 必须精确等于本仓库 `https://github.com/tiny-andr/android-danmuku-video-player/releases/download/v<ver>/<name>`；规则在 `UpdateChecker.kt` + 纯策略 `UpdateArtifactPolicy.kt` + 生成的 `AndroidArtifactNaming.kt`，JVM 单测 `UpdateArtifactPolicyTest` 锁住。发布时新命名的两个 APK 与 `latest.json` 要一并上传（`releases/latest/download/latest.json` 才能解析到）。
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


历史真机逐轮验证记录（字幕菜单设置区排版、折叠屏展开态灰块修复、0.2.9 打包安装复核）见 [docs/verification-log.md](docs/verification-log.md)。
