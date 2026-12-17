# 手机端 mpv 内核弹幕为什么流畅——与 PC 卡顿的对比分析

- 日期：2026-12-17
- DSH 会话：`session-ffa9db33-85db-4011-986d-943ff128429d`（profile: desktop）
- 分析范围：本仓库 Android 端（`main`）+ PC 端 `H:\Project\Bplayer`（`main` 与 `mpv-engine` 分支 `e4a419c`，只读查看）+ PC `research/` 报告
- 真机：一加 Pad OPD2407，Android 16，Bplayer 正式版（`com.danmuku.bplayer.android`）播放中，主观体验“丝滑”
- 方法：代码走读（两个只读子代理并行：手机端渲染链路、PC 端嵌入与实验报告）+ 真机 adb 内存实测

## 0. 结论

**手机端没有专门“解决”弹幕流畅度：它沿用的仍是同一套 `artplayer-plugin-danmuku`（DOM + CSS transition），本地补丁里没有任何 Android 专属渲染优化。** 手机端流畅，是因为 Android 的合成路径天然绕开了 PC 报告里的瓶颈（透明 WebView2 每帧整窗合成，与独立 mpv 子窗口争抢 GPU）：

1. 弹幕位移本身就是一次性写入的 CSS `transform` transition，由浏览器合成器线程插值；rAF 只做状态机/分轨/回收。
2. 视频由 libmpv 直接写进普通 `TextureView` 的独立 `Surface`，WebView 背景透明叠在它上面；弹幕 DOM 更新不触发 mpv 重绘视频帧。
3. 假 `video` 的 `currentTime` 按墙钟连续外推，4Hz 状态 push 不量化弹幕位移。
4. 刷新率匹配只治视频 judder，不针对弹幕。

## 1. 手机端实际链路（代码证实）

### 1.1 弹幕：DOM div + 一次写入的 CSS transition

文件 `bplayer-android/ui/vendor/artplayer-plugin-danmuku.js` 是压缩成单行的 v5.2.0，以下偏移量均在该文件第 14 行内。

- 节点来自对象池：`get $ref(){let t=this.$refs.pop()||document.createElement("div"); ...}`，`cssText` 自带 `will-change:transform; perspective:500px; position:absolute; pointer-events:none;`。
- 每帧循环 `update()`：
  ```js
  this.timer=window.requestAnimationFrame(async()=>{
    if(r!==this.$loopId)return;
    if(this.art.playing&&!this.isHide){
      this.filter("emit",t=>{let e=(Date.now()-t.$lastStartTime)/1e3;t.$restTime-=e;...t.$restTime<=0&&this.makeWait(t)});
      let e=this.readys; ...
    }
  })
  ```
  rAF 只做四件事：按墙钟扣 `$restTime` 并回收过期弹幕、取 `readys`、`appendChild`、向 Worker 发 `getDanmuTop` 问轨道。**没有任何逐帧改 `transform` 的代码。**
- 发射瞬间写一次样式（偏移约 11097）：
  ```js
  a.$ref.style.top=`${o}px`;
  ...
  case 0:
    a.$ref.style.left=`${e}px`;
    a.$ref.style.marginLeft="0px";
    a.$ref.style.transform=`translateX(${-n}px)`;
    a.$ref.style.transition=`transform ${a.$restTime}s linear 0s`;
  ```
  `n = player.clientWidth + 自身 clientWidth`。位移动画由 CSS transition 在合成器线程完成。暂停/恢复/改尺寸才重写：`suspend()` 写 `transition="transform 0s linear 0s"` 冻结当前位置，`continue()`/`resize()` 用剩余 `$restTime` 重设 transition。
- `currentTime` 只用于入队门控（`get readys()`：`t+.1>=i.time&&i.time>=t-.1`）；`speed` getter 在 `synchronousPlayback && art.playbackRate` 时做除法。
- 事件：`video:play`/`video:playing` → `start()`；`video:pause`/`video:waiting` → `stop()`；`destroy`、`resize`。不监听 `timeupdate`（仅 heatmap 用）。

**本地补丁（对比 `artplayer-plugin-danmuku.orig.js`，全部在单行内）**，无一条针对 Android：

| 补丁 | 内容 |
|---|---|
| O(1) `setState` | 原版每次状态迁移 `states[old].filter(e=>e!==t)` O(n) 重建数组；改为 `$poolIndex` swap-remove |
| `filter` 快照 | `i.length<10000` 时 `i.slice()` 再迭代，避免回调内改数组 |
| `$loopId` 世代 | `update()` 开头 `const r=++this.$loopId`，回调入口与递归处校验，`stop()` 里递增——防止 stop/start 叠出两条 rAF |
| seek 新鲜度 | emit 前 `const c=this.art.currentTime; if(a.time<c-this.speed||a.time>c+.5){this.makeWait(a);continue}`——seek 后过期的 ready 弹幕直接回收 |
| 速度上限 | `clamp(speed,1,10)` → `1,60`（配合前端「极慢 20s」档） |
| 设置面板 | `danmuku:config` 事件触发 `reset()`；速度滑块按最近档回显 |

`git log` 显示该文件只在 `ee41163`（2026-11-16 初始化移植）动过，HEAD 为 2026-12-14，此后无改动。

### 1.2 层级：TextureView 在下，透明 WebView 在上

- `bplayer-android/src-tauri/gen/android/app/src/main/java/com/danmuku/bplayer/android/mpv/MPVView.kt`
  - 第 23 行：`class MPVView(context: Context) : TextureView(context), TextureView.SurfaceTextureListener`。注释说明：`SurfaceView` 的 media sublayer 会被 Tauri WebView 自己的 `SurfaceControl` 层恒压住（五轮排查全黑），`setZOrderOnTop(true)` 能出画但盖住弹幕；`TextureView` 是普通 View，加在 content index 0 就在透明 WebView 之下。
  - 第 64–91 行 `initialize()`：`vo=gpu`、`gpu-context=android`、`opengl-es=yes`、`hwdec=mediacodec,mediacodec-copy`、`ao=audiotrack,opensles`、`keep-open=yes`、`osd-level=0`、`hr-seek=yes`、`sub-auto=fuzzy` 等。
  - 第 221–245 行：`st.setDefaultBufferSize(w,h); val s = Surface(st); surface = s; lib.attachSurface(s); lib.setPropertyString("vo","gpu"); lib.setPropertyString("android-surface-size","${width}x$height")`。
- `bplayer-android/src-tauri/gen/android/app/src/main/java/com/danmuku/bplayer/android/MainActivity.kt`
  - 第 381–397 行 `setupMpv(webView)`：`webView.setBackgroundColor(Color.TRANSPARENT)`（382 行）；`content.addView(view, 0, MATCH_PARENT)`（392–393 行）。
  - 第 363–370 行 `setVideoVisible(on)`：`mpvView?.visibility = if (on) View.VISIBLE else View.GONE`，离开时 `resetFrameRate()`。
- `bplayer-android/ui/index.html` 第 118–128 行：播放态 `body.aplaying` 下把 `body / .stage / #player / .art-video-player / .art-video` 的 `background` 置为 `transparent !important`。弹幕层 `.art-danmuku{z-index:30;pointer-events:none;width:100%;height:100%;position:absolute;inset:0;overflow:hidden}`（`ui/vendor/artplayer.js` 第 8 行模板/CSS）。
- `bplayer-android/ui/android-shell.js` 第 870–909 行 `mountDanmakuControls(art)`：只把开关/设置面板挂进 `.mDanControls`，不碰弹幕层样式。
- 软横屏兜底（`android-native-player.js` 第 308–323 行）仅把 `.art-danmuku` 整层 `rotate(90deg)`，一次性操作。
- `AndroidManifest.xml` 未显式声明 `android:hardwareAccelerated`（`targetSdk=35`，框架默认开启）；主题 `Theme.bplayer_android` 无特殊窗口透明设置。

**真机旁证（adb 内存实测，正式版播放中）**：WebView 渲染在独立进程 `com.google.android.webview:sandboxed_process0`（PID 17388，`dumpsys activity` 证实 `SandboxedProcessService0:0` 由 `Proc{17337:com.danmuku.bplayer.android}` 绑定），其 PSS ≈ 310–321 MB、Private Other ≈ 228 MB；主进程 17337（含 libmpv）PSS ≈ 555–575 MB，其中 GL mtrack ≈ 225–230 MB、Native Heap ≈ 188–201 MB。WebView 合成侧与 mpv 的 GL 渲染不在同一个进程/线程里串行。

### 1.3 时钟：4Hz push + 墙钟外推

- `bplayer-android/ui/android-native-player.js` 第 64 行 `timer = setInterval(pushState, 250)`；194–252 行 `pushState()` 同步读 `bridge.duration()/timePos()/paused()/eof()/buffering()/videoWidth()/videoHeight()/rate()` 并 `shim.push(...)`。
- `bplayer-android/ui/android-native-timeline.js`：
  - 212–219 行 `estimate(ts)`：`anchor.t + (ts - anchor.at)/1000 * anchor.rate`；486–493 行 `currentTime` getter 返回 `estimate(now())`。即两次 250ms push 之间按 `performance.now()` 连续外推，读一次就是连续时间，不是 250ms 台阶。
  - 754 行 push 刷新锚点；595–600 行 `playing` getter = `!st.paused && !st.ended`。
- 结论：4Hz push/timeupdate 只驱动进度条与暂停/恢复事件感知，弹幕位移不依赖它。

### 1.4 其它（非弹幕专治）

- 刷新率匹配：`MPVView.kt` 141–171 行在 `MPV_EVENT_FILE_LOADED` 时读 `container-fps`，`chooseModeFor()`（180–194 行）挑与片源帧率整数倍、误差 <0.5% 的档位，优先 ≥40Hz 里最低（注释：OPD2407 上 24p→48Hz、60fps→60Hz），写 `window.attributes.preferredDisplayModeId/preferredRefreshRate` 并 `surface.setFrameRate(...)`。目的注释写明是消视频 judder，不是弹幕。
- 默认参数（跨端相同）：`margin:[10,'75%']`（轨道只用画面上部约 25%）、`antiOverlap:true`、`speed:9`（默认档 9s）、`fontSize:18`、`synchronousPlayback:true` → 同屏弹幕数少。

## 2. PC 为什么卡（报告 + 源码）

### 2.1 架构

- PC（`mpv-engine`）：mpv 是独立 `mpv.exe` 子进程（不是 libmpv）；Rust 建 Win32 子窗 `BplayerMpvHost` 压底层，`--wid` 交给 mpv，mpv 自建 `class "mpv"` 窗口铺满宿主，用自己的 VO 交换链出画（`src-tauri/src/proc.rs`、`hostwnd.rs`；报告 `mpv-spike-embed.md` 47–66、168 行）。
- 启动参数：`--wid --no-config --keep-open=yes --osc=no --force-window=yes --sub-auto=fuzzy --osd-level=0 --hwdec=auto-safe --gpu-api=d3d11 --hdr-compute-peak=no --tone-mapping=bt.2446a --scale=bicubic` 等（`proc.rs:91-136`）；未传 `--vo/--gpu-context/--interpolation/--video-sync`，报告记实际为默认 `VO=d3d11/gpu-next` + `d3d11va` 硬解。
- 透明：`tauri.conf.json:21-22` 为 `transparent:true` + `backgroundColor:"#0f1116"`；前端 `index.html:20,124-128` 使 html/body/player 透明；wry 的 `with_transparent(true)` 把 WebView2 controller 背景 alpha 置 0。WebView2 HTML 全屏会成不透明黑层盖住 mpv，故改走 Tauri 原生窗口全屏（`e139269`）。
- 两端同源 `artplayer-plugin-danmuku` v5.2.0，同一套 O(1) `setState`、seek 新鲜度、speed 1–60 补丁；PC 额外有 `seekTo/refit/roll` 跳播补场。PC 时间轴 `mode:'raf'` 每 rAF 外推并派 `timeupdate`（Rust 每 250ms 发 `mpv://state`），手机是 4Hz `setInterval` + 墙钟外推，二者 `currentTime` 都是连续外推。

### 2.2 已试路线与数字（PC `research/`）

- `mpv-danmaku-libass.md` 9–11 行：CSS 动画、JS 驱动 DOM、单 Canvas 三条路线都没解决；Canvas 原型把整张透明 WebView2 图层藏起来后网页 rAF 从 **50 → 160fps**，报告判定瓶颈是**透明 WebView2 每帧整体合成与 mpv 抢 GPU**。
- 单 Canvas 原型（`H:\tmp\bplayer-canvas-prototype\README.md`）：206,331 条弹幕、密度 3/s、速度 9s、字号 30、同屏约 27；2560×1369 下 DOM 72.38fps、Canvas 精灵 49.28、脏矩形 51.44；2560×1440 下 DOM 95.08（新鲜启动 161）对 Canvas 53.08；小窗两者约 165fps，mpv 丢帧均 0。`fillText`→精灵→脏矩形无改善；Canvas `display:none` 但照常绘制/rAF 时仍 **160.88fps**（8s/1288 帧）→ 成本在透明层整窗合成，不在 JS/2D 光栅，单 Canvas 反而更慢。
- libass 实验（独立 `mpv.exe`，不经 Tauri；Intel UHD 770、4K HDR HEVC 10bit《星际穿越》36.7 GB、2560×1440 165Hz、`--mute=yes`）：
  - `osd-overlay` 的 ASS `\move/\t` 不计时（`append_ass()` 调 `ass_render_frame(..., 0, ...)`），必须外部每帧重发。
  - `secondary-sid` 真 ASS `\move` 只在源视频帧率更新：60fps 抓帧只有 **23.1 个不同画面/s**（≈24fps）；mpv 3D 58.4%，与无弹幕基线持平；`interpolation=yes` 仍只有 17–23/s、GPU ~78%。
  - 外部 60.2Hz 重发 `osd-overlay` + `display-resample`：120fps 抓帧合成文本 **42.5/s**，27 条真实弹幕 **41.4/s**；mpv 3D ~70%、全适配器 86–87%，每新增 OSD 帧约 16–17ms GPU，余量约 14%，60fps 不可达；旧 `vo=gpu` 更慢（22.0/s、80.6%）。结论：不接产品。
- 环境：测试机为 Intel UHD 770 核显（RTX 4070 Ti SUPER 未被 mpv 窗口化使用），4K HDR 全屏下 3D 曾打满、丢 3.4 帧/s；`lanczos` 1440p165Hz 占 3D >60% 时透明 WebView rAF 掉到 30ms，降 `bicubic` 到约 42% 后明显变顺（`b4066b2`）。无弹幕基线 mpv 3D 已约 58%。

## 3. 对比表

| | PC（mpv-engine） | Android（Bplayer） |
|---|---|---|
| 视频输出 | 独立 mpv.exe 自建子窗，D3D11/gpu-next 交换链 | 同进程 libmpv → `TextureView` Surface |
| 弹幕层 | 透明 WebView2 兄弟窗口叠在 mpv 子窗上 | 普通 View 层级，透明 WebView 叠在 TextureView 上 |
| 透明实现 | `transparent:true` 整窗 + WebView2 controller alpha=0，DWM 合成 | `webView.setBackgroundColor(Color.TRANSPARENT)` + `body.aplaying` CSS 透明，Android 窗口合成 |
| 合成压力 | 报告：透明层整窗逐帧合成与 mpv 抢核显；rAF 50→160fps 佐证 | 弹幕层只更新 WebView 自身；WebView 渲染在独立进程（真机实测 17388），不触发 mpv 重绘 |
| 实测瓶颈 | 透明叠层；libass 路线 42fps 上限 | 手机端 rAF/合成留有余量（未量化） |
| 片源/GPU | 4K HDR HEVC 10bit、UHD 770 核显 | `mediacodec` 硬解 + 骁龙 GPU |
| 弹幕实现 | 同一插件 DOM + CSS transition | 同一插件 DOM + CSS transition + 本地补丁 |

## 4. 局限与未证实

- 手机端“流畅”来自代码链路分析 + 用户真机主观体验；**未**在平板上量化抓帧/测 rAF 或 GPU 利用率，不能给出手机端弹幕帧率数字。
- “Android 合成器线程插值 / SurfaceFlinger/HWC 分层且开销低 / WebView 独立渲染进程”属于系统实现层面的**推断**（独立渲染进程一项已由本机 `dumpsys` 实测旁证）；仓库内无直接测量代码。不同 WebView 版本实现细节可能不同。
- 手机与 PC 的片源、分辨率、刷新率、GPU 规模都不同（PC 报告是 4K HDR 10bit + 核显 + 1440p165Hz；手机本次播放片源未记录），这部分差异无法从代码分离。
- PC 的 CSS/JS DOM/Canvas 前两条路线在 `research/` 没有独立完整报告，只有 `mpv-danmaku-libass.md` 的概述与 `H:\tmp\bplayer-canvas-prototype\` 的临时数据。
- PC `PotPlayer与弹幕播放器内存测量报告_20261217.md` 测的是旧 HTML5 WebView2 版，不是 mpv-engine，不构成 mpv 卡顿证据。
- PC 实验分支 `exp/danmaku-mpv-libass` / `exp/danmaku-canvas-prototype` 当前仓库无 ref，仅见于报告与临时产物。

## 5. 对 PC 的含义（未实施建议）

PC 的 Web 三路线与 libass 都受限于“视频/弹幕合成路径”，不是插件算法。要让 PC 达到手机观感，需让弹幕不再走“透明 WebView2 叠 mpv 子窗口”的整窗合成：原生叠加层（D2D/D3D/DirectComposition）或 libmpv render API 自控 swapchain；均是 PC 报告 §5 列的候选，尚未开始。

## 6. 证据索引

- 手机：
  - `bplayer-android/ui/vendor/artplayer-plugin-danmuku.js`（第 14 行；补丁头注释 1–6 行）
  - `bplayer-android/ui/vendor/artplayer-plugin-danmuku.orig.js`
  - `bplayer-android/ui/index.html`（118–128、1094–1125、1205–1213 行）
  - `bplayer-android/ui/android-native-player.js`（64、194–252、308–323、356–368 行）
  - `bplayer-android/ui/android-native-timeline.js`（212–219、486–493、595–600、754 行）
  - `bplayer-android/ui/android-shell.js`（870–909 行）
  - `bplayer-android/ui/vendor/artplayer.js`（第 8 行）
  - `bplayer-android/src-tauri/gen/android/app/src/main/java/com/danmuku/bplayer/android/mpv/MPVView.kt`（23、64–91、141–194、221–245 行）
  - `bplayer-android/src-tauri/gen/android/app/src/main/java/com/danmuku/bplayer/android/MainActivity.kt`（363–370、381–397 行）
  - `bplayer-android/src-tauri/gen/android/app/src/main/AndroidManifest.xml`
- PC：
  - `H:\Project\Bplayer\research\mpv-danmaku-libass.md`、`mpv-spike-embed.md`、`mpv-migration-plan.md`、`mpv-migration-inventory.md`、`mpv-windows-facts.md`
  - `mpv-engine` 分支：`src-tauri/src/proc.rs:91-136`、`src-tauri/src/hostwnd.rs:75-163`、`src-tauri/tauri.conf.json:21-22`、`src/index.html:20,124-128`
  - 临时实验数据：`H:\tmp\bplayer-canvas-prototype\README.md`、`H:\tmp\bplayer-libass-exp\`
- 真机内存实测（2026-12-17，正式版播放中，见 DSH 会话 `session-ffa9db33-85db-4011-986d-943ff128429d` 的 adb 输出）：
  - 主进程 17337：4 次采样 PSS 555,454–574,320 kB；RSS 763–782 MB；GL mtrack 230.6 MB 左右；Native Heap 187,733–200,566 kB
  - WebView 渲染进程 17388：PSS 310,220–321,434 kB；RSS 446,572–461,572 kB；Private Other ≈ 227,948 kB
  - `dumpsys activity`：`SandboxedProcessService0:0 <= Proc{17337:com.danmuku.bplayer.android/u0a386}`
