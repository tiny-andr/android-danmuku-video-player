# 模块实现（AGENTS.md §4.1–§4.9）

> 本文是 `AGENTS.md` §4.1–§4.9 的原文拆分；测试口 §4.10 仍在 `AGENTS.md`，契约见 `docs/test-hooks.md`。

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
- **命名单一来源（2026-12-27）**：Android 产物名只由 `scripts/android-artifact-naming.mjs` 定义（骨架 `<产品名>-v<版本>-<平台>-<架构>.<扩展名>`；正式产品 `Bplayer`，debug 渠道是独立产品 `Bplayer-Debug`；标签 `android`/`arm64`/`.apk`）。`stage-apk.mjs` 直接 import 它写 dist 文件名和 `latest.json` 的 `name`/`url`；Kotlin 侧 `AndroidArtifactNaming.kt` 是由 `npm run android:naming` 生成的孪生文件（常量 + `apkFileName`/`manifestField`，不要手改）。`UpdateArtifactPolicy.kt` 是无 Android 依赖的纯策略：按 `BuildConfig.DEBUG` 选轨道、派生期望的 name/url、精确比对；`npm run check:android-naming`（`probe/android-artifact-naming-check.cjs`）校验生成文件不漂移、名字/URL 与非法输入拒绝，JVM 单测 `UpdateArtifactPolicyTest` 锁住轨道选择与旧名/错名拒绝。
- **按构建类型分轨并精确校验资产名**：正式包（产品 `Bplayer`）只读顶层 `asset`，debug 包（产品 `Bplayer-Debug`）只读顶层 `debug`；轨道缺失直接报错（如「该版本没有 debug 安装包」），绝不拿另一轨道兜底（两个包签名/包名不同，跨轨装不上）。清单 `version` 还必须是三段裸 `x.y.z`，`UpdateArtifactPolicy.expected(version, wantsDebug)` 给出该轨道唯一可接受的产物名：正式 `Bplayer-v<ver>-android-arm64.apk`，debug `Bplayer-Debug-v<ver>-android-arm64.apk`，以及对应的 `https://github.com/tiny-andr/android-danmuku-video-player/releases/download/v<ver>/<同名文件>`。`name` 必须逐字符相等——旧名 `Bplayer-Android-0.2.9.apk` / `Bplayer-Android-debug-0.2.9.apk`、跨轨名、版本后塞 `-debug`/`-release`、`universal`/`arm64-v8a`/大写 `Android`、缺 `v`、首尾空白一律报「文件名不符合命名规范」。`url` 先过本仓库 GitHub HTTPS `/releases/download/` 前缀校验，再必须与期望 URL 完全相等（错 tag、错文件名、带 query/fragment、镜像前缀、别的仓库都拒绝）。`sanitizeName` 只服务仅 debug 的 `download_for_test` 自测入口，不参与正式清单校验。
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
