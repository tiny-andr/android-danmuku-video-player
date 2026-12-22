# 测试口（bplayer-test-hook v1）

Android 版 Bplayer 的**默认关闭、仅 debug 可开、带令牌认证、只监听回环**的本地 HTTP 测试控制面，以及配套的页面语义门面、`data-testid` 控件名契约、零依赖 Node 客户端与设备启动器。

设计目标：自动化测试用 `adb` + 本地 HTTP 按**语义名**驱动和观测，不依赖截图、触摸坐标或 WebView devtools socket；同时保留既有 CDP 探针与纯 Node 检查。测试口不含业务逻辑，只做鉴权、信封、串行化与转发；动作全部复用现有产品函数。release 包与未授权/默认启动时与生产行为完全一致，不暴露任何端口。

## 1. 开关与启动门禁

双层门禁，全部满足才会在 `127.0.0.1:<port>` 启动 `TestControlServer`；任一不满足静默不启动、不弹窗、不影响正常启动：

1. **编译期**：`bplayer-android/src-tauri/gen/android/app/build.gradle.kts` 的 `BuildConfig.TEST_HOOKS` —— `defaultConfig` 恒为 `false`，仅 `getByName("debug")` 覆盖为 `true`；release 不覆盖，恒为 `false`。
2. **启动期**：启动 Intent 必须显式带字符串 extra `bplayerTestToken`，格式 `^[0-9a-fA-F]{32,128}$`；可选 int extra `bplayerTestPort`，范围 `1024..65535`，缺省 `9333`。只在 `MainActivity.onCreate` 读取，`onNewIntent` 不重读（测试前先 `am force-stop`）。

| 包 | applicationId | 测试口 |
|---|---|---|
| debug | `com.danmuku.bplayer.android.dbg` | 无 extra 不启动；带合法 `bplayerTestToken` 才启动 |
| release | `com.danmuku.bplayer.android` | 恒不启动（`TEST_HOOKS=false`，带 extra 也无端口） |

Activity 类均为 `com.danmuku.bplayer.android.MainActivity`。启动方式（debug）：

```powershell
adb -s <serial> shell am start -W -n com.danmuku.bplayer.android.dbg/com.danmuku.bplayer.android.MainActivity --es bplayerTestToken <token> --ei bplayerTestPort 9333
adb -s <serial> forward tcp:9333 tcp:9333
```

关闭与清理：

- `MainActivity.onDestroy()` 调 `testHook?.close()`：停止 NanoHTTPD、以失败完成挂起请求；
- `adb -s <serial> shell am force-stop <package>` 释放进程与端口；
- `adb -s <serial> forward --remove tcp:9333`；
- 端口被占用或启动异常：`TestHookHost.startIfAllowed` 捕获异常、置空 server 并返回 `false`，`testHookActive()` 为 `false`，不影响正常启动。

## 2. 一键运行（设备脚本）

前置：debug/release 包已用当前代码构建安装、已连接 adb 设备（`ANDROID_SERIAL` 或 `-Serial`）。

```powershell
# 设备冒烟（只走语义 HTTP 动作 + 状态轮询，不按坐标、不注入触摸）
pwsh -NoProfile -File probe/test-hook-run.ps1 -Mode smoke -Serial <serial> -Video /sdcard/Download/bplayer-fixtures/smoke.mp4
# 安全门：debug 不带 extra 必须无端口
pwsh -NoProfile -File probe/test-hook-run.ps1 -Mode gate-default -Serial <serial>
# 安全门：release 带 extra 也必须无端口
pwsh -NoProfile -File probe/test-hook-run.ps1 -Mode gate-release -Serial <serial>
```

`probe/test-hook-run.ps1` 参数：`-Mode smoke|gate-default|gate-release`、`-Serial`、`-Video`（设备夹具路径）、`-Port`（默认 `9333`）、`-DebugPackage`、`-ReleasePackage`、`-Adb`（默认 `adb`）、`-KeepRunning`。

流程：生成 24 字节随机数（48 位 hex）作令牌但不打印 → `am force-stop` → `am start -W`（`smoke`/`gate-release` 带 `bplayerTestToken` 与 `bplayerTestPort`，`gate-default` 不带）→ `adb forward tcp:<port> tcp:<port>` → 设置 `BPLAYER_TEST_URL` / `BPLAYER_TEST_TOKEN` / `BPLAYER_TEST_VIDEO` → 等 2 s → 运行 `node probe/test-hook-smoke.cjs` 或 `node probe/test-hook-gate.cjs <default-off|release-no-hooks>`。`finally` 一定移除 `adb forward`、清除进程环境变量中的令牌，除非 `-KeepRunning` 否则 `am force-stop`；退出码取 node 的退出码。

输出约定：冒烟成功打印 `SMOKE_PASS {json}`（含 `unauthorized:["401","401","403"]`、`focusUnchanged:true`、`playback.time` 等）；安全门成功打印 `GATE_PASS default-off` 或 `GATE_PASS release-no-hooks`。

## 3. HTTP 契约

- 监听：仅 `127.0.0.1:<port>`（`NanoHTTPD("127.0.0.1", port)`），不监听 `0.0.0.0`。
- 请求头：
  - `X-BPlayer-Test-Token: <token>`：所有端点必带；缺失/错误 → `401 UNAUTHORIZED`。
  - `Host` 必须严格等于 `127.0.0.1:<实际端口>`。
  - **任何** `Origin` 头存在即拒绝（包括 `http://tauri.localhost`），防浏览器/WebView 跨站打回环。
- 令牌比较：双方先做 SHA-256 再 `MessageDigest.isEqual`（定长常数时间，长度不同不提前泄露）。
- 判定顺序：`Host/Origin` 错误 → `403 FORBIDDEN`；令牌缺失/错误 → `401 UNAUTHORIZED`（未知路由无令牌也先 401）；路由未知 → `404 NOT_FOUND`；方法不符 → `405 METHOD_NOT_ALLOWED` 并带 `Allow`；POST 体超过 `65536` 字节 → `413 PAYLOAD_TOO_LARGE`；缺少/非法 `Content-Length`、非 JSON、未知顶层字段、`args` 非对象、未知动作名 → `400 BAD_REQUEST`。
- 响应：`Content-Type: application/json; charset=utf-8`、`Cache-Control: no-store`。统一信封：
  - 成功：`{"ok":true,"result":{...}}`
  - 失败：`{"ok":false,"error":{"code":"...","message":"..."}}`（message 不回显 token、不含完整媒体路径）。
- 并发与超时：所有页面分发经同一把锁串行执行；`tryLock(20 s)` 拿不到 → `409 BUSY`；单次页面动作超时 `15 s` → `504 ACTION_TIMEOUT`；页面门面未加载/WebView 不存在/未就绪 → `503 NOT_READY`；`GET /v1/health` 不依赖 WebView。
- 版本化：URL 前缀 `/v1`；`health` 与 `state` 返回 `apiVersion: 1`；新增动作只增字段不改语义，破坏性变更升 `/v2`。

### 3.1 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/health` | 返回 `{"ok":true,"result":{"service":"bplayer-test-hook","apiVersion":1,"appVersion":"<版本>","buildKind":"debug MMdd-HHmm"}}`，不依赖 WebView |
| GET | `/v1/state` | 原生快照 + `window.__bplayerTest.snapshot()`：`{"ok":true,"result":{"apiVersion":1,"native":{"foreground":true,"playbackActive":false},"page":{...}}}` |
| POST | `/v1/action` | body `{"name":"<动作>","args":{...}}`，同步等待页面 promise settle 后返回该动作结果；未知顶层字段/非白名单 name/args 非对象 → `400 BAD_REQUEST` |

### 3.2 `GET /v1/state` 的 `page` 快照

```json
{"ok":true,"result":{"apiVersion":1,"native":{"foreground":true,"playbackActive":true},"page":{
  "testMode":true,"page":"/index.html","build":"debug 1222-0210","appVersion":"0.2.9",
  "playback":{"active":true,"loading":false,"name":"smoke.mp4","network":false,
    "time":1.25,"duration":30.0,"paused":false,"width":1920,"height":1080,"eof":false},
  "layers":{"top":null},
  "orientation":"override= shape=landscape requested=2 config=1 autoRotate=1 sw=845",
  "mpv":{"debug":"vo=gpu configured=yes size=2156x2344 hwdec=mediacodec ...","stats":{"time-pos":"1.25","duration":"30.0"}}
}}}
```

- `playback.name` 只含 basename；网络源 `/@network/...` 只给 `network:true` 与 basename，不泄露连接配置/凭据/目录；`testMode` 在非测试态为 `false`。
- `mpv.stats` 来自 `__bplayerMpvStats()`，失败给 `{}`；`mpv.debug` 来自 `AndroidMpv.debug()`。

### 3.3 动作表（`POST /v1/action`）

| name | args | 页面行为（复用产品函数） | result | 主要错误 |
|---|---|---|---|---|
| `back` | `{}` | 调 `window.__aAndroidBack()`（播放页→首页；首页再调会退出应用，客户端自行避免） | `{"handled":true,"top":null}` | `NOT_READY` |
| `loadVideo` | `{"path":"/sdcard/.../x.mp4"}`（1–1024 字符、无控制字符） | `await __BplayerDesktop.loadVideo(path, null)` | `{"name":"x.mp4","active":true}` | `INVALID_ARGS`、`NOT_READY`、`INTERNAL` |
| `play` | `{}` | `Bplayer.art.play()`，返回暂停态 | `{"paused":false}` | `PLAYER_NOT_READY`（409） |
| `pause` | `{}` | `Bplayer.art.pause()`，返回暂停态 | `{"paused":true}` | `PLAYER_NOT_READY` |
| `seek` | `{"seconds":0.5}`（有限数、`0≤s≤1e7`） | `Bplayer.art.currentTime = seconds` | `{"time":0.5}` | `INVALID_ARGS`、`PLAYER_NOT_READY` |
| `next` | `{}` | `__BplayerNextEpisode()`（手动下一集，返回是否可用） | `{"advanced":true}` | `NOT_READY` |
| `openLayer` | `{"id":"playlist"}`（`^[A-Za-z][A-Za-z0-9_]*$`） | `AndroidNavigation.open(id)`，调用后 `top !== id` 视为未知层 | `{"top":"playlist"}` | `INVALID_ARGS`、`UNKNOWN_LAYER`（400）、`NOT_READY` |
| `closeLayer` | `{}` 或 `{"id":"playlist"}` | `AndroidNavigation.close()` / `close(id)` | `{"closed":true,"top":null}` | `INVALID_ARGS`、`NOT_READY` |
| `click` | `{"testId":"btn-settings"}`（`^[a-z0-9][a-z0-9-]{0,63}$`） | `querySelector('[data-testid="…"]')` 取元素；需可见（宽高 > 0）且非禁用（`disabled`、`aria-disabled="true"`、`classList.contains("is-disabled")`）；调 `el.click()` | `{"testId":"btn-settings","tag":"button","id":"btnSettings"}` | `NOT_FOUND`（404）、`NOT_INTERACTABLE`（409）、`INVALID_ARGS` |

- 内部动作 `state`：仅由 `GET /v1/state` 经 `dispatch("state", "{}")` 调用，返回 `snapshot()`；不出现在公开 `actions` 列表中（`actions` 恰为上表 9 个）。
- 请求示例：`POST /v1/action` body `{"name":"loadVideo","args":{"path":"/sdcard/Download/bplayer-fixtures/smoke.mp4"}}`。
- 同步/轮询语义：`POST /v1/action` 只等动作函数自身的 Promise settle，**不等待**起播/缓冲/自然播完；起播、进度、片尾、浮层变化一律用 `GET /v1/state` 轮询（客户端 `waitFor`，间隔 100–250 ms，超时 15–30 s）。v1 不提供事件推送。
- 页面门面 `window.__bplayerTest = { version: 1, actions, active(), snapshot(), act(name, args), dispatch(id, name, argsJson) }`：`act` 入口先判 `AndroidUI.testHookActive()`，非测试态一律以 `TEST_MODE_DISABLED` 拒绝且无副作用；`click` 不读坐标、不派发触摸；源码无 `eval`、无 `elementFromPoint`、无 `Input.dispatch*`/`dispatchTouchEvent`。

## 4. `data-testid` 控件名清单（15 个）

`click` 动作只按 `data-testid` 查找；真实触摸/手势/布局回归继续走 `npm run check:device`。

| testid | 元素 | 位置与添加方式 |
|---|---|---|
| `btn-open-video` | `#btnOpenVideo` | `ui/index.html` 静态属性 |
| `btn-open-folder` | `#btnOpenFolder` | `ui/index.html` 静态属性 |
| `btn-playlist` | `#btnPlaylist` | `ui/index.html` 静态属性 |
| `btn-settings` | `#btnSettings` | `ui/index.html` 静态属性 |
| `settings-close` | `#settingsClose` | `ui/index.html` 静态属性 |
| `btn-subtitle-entry` | `#btnSubtitleEntry` | `ui/index.html` 静态属性 |
| `btn-audio-entry` | `#btnAudioEntry` | `ui/index.html` 静态属性 |
| `btn-danmaku-entry` | `#btnDanmakuEntry` | `ui/index.html` 静态属性 |
| `btn-block-entry` | `#btnBlockEntry` | `ui/index.html` 静态属性 |
| `subtitle-delay-reset` | `#subtitleDelayReset` | `ui/index.html` 静态属性 |
| `btn-update-action` | `#btnUpdateAction` | `ui/index.html` 静态属性 |
| `btn-update-cancel` | `#btnUpdateCancel` | `ui/index.html` 静态属性 |
| `player-back` | `#mBack` | `ui/android-shell.js` 模板字符串内 `data-testid="player-back"` |
| `player-rotate` | `#mRotateBtn` | `ui/android-shell.js` 模板字符串内 `data-testid="player-rotate"` |
| `ctl-next` | `#ctlNext` | `ui/index.html` `mountNextControl()` 里 `btn.setAttribute('data-testid', 'ctl-next')` |

## 5. 错误码与 HTTP 状态

服务端错误码（`error.code` → HTTP 状态）：

| 错误码 | HTTP | 含义 |
|---|---|---|
| `UNAUTHORIZED` | 401 | 缺少或错误的测试令牌 |
| `FORBIDDEN` | 403 | Host/Origin 不允许（任何 Origin 都拒绝） |
| `NOT_FOUND` | 404 | 未知端点，或 `click` 找不到 `data-testid` 控件 |
| `METHOD_NOT_ALLOWED` | 405 | 方法不符，响应带 `Allow` |
| `BAD_REQUEST` | 400 | 请求体缺失/非 JSON/含未知字段/动作名不在白名单/args 非对象 |
| `PAYLOAD_TOO_LARGE` | 413 | POST 体超过 65536 字节 |
| `BUSY` | 409 | 20 s 内拿不到分发锁（其他动作仍在执行） |
| `NOT_READY` | 503 | 页面门面未加载 / WebView 不存在 / 测试口未启动 |
| `ACTION_TIMEOUT` | 504 | 页面动作 15 s 内未回包 |
| `UNKNOWN_ACTION` | 400 | 页面门面收到未知动作（`dispatch` 直接调用时） |
| `INVALID_ARGS` | 400 | 动作参数不合法（类型/范围/格式） |
| `UNKNOWN_LAYER` | 400 | `openLayer` 的 id 不是已注册浮层 |
| `NOT_INTERACTABLE` | 409 | 控件不可见（宽高为 0）/被禁用（`disabled`、`aria-disabled="true"`、`.is-disabled`） |
| `PLAYER_NOT_READY` | 409 | `play`/`pause`/`seek` 时播放器尚未就绪 |
| `TEST_MODE_DISABLED` | 403 | 页面门面处在非测试态（`AndroidUI.testHookActive()` 非 true） |
| `INTERNAL` | 500 | 未预期内部错误（不回显堆栈/完整路径；页面回包超 256 KiB 时为内部 `RESPONSE_TOO_LARGE`，映射 500） |

客户端本地错误码（`TestHookError.code`，不来自服务端信封）：`NO_TOKEN`（缺 `BPLAYER_TEST_TOKEN`）、`UNREACHABLE`（连不上/地址无效）、`TIMEOUT`（请求或等待超时）、`BAD_RESPONSE`（非 JSON/信封格式不符）、`API_VERSION`（`apiVersion !== 1`）。

## 6. Node 客户端与 CLI

零依赖模块 `probe/bplayer-test-client.cjs`（只用 `node:http`/`node:https`）：

```js
const { createClient, TestHookError, EXIT } = require('./probe/bplayer-test-client.cjs');
const client = createClient({
  url: process.env.BPLAYER_TEST_URL || 'http://127.0.0.1:9333',
  token: process.env.BPLAYER_TEST_TOKEN,
  timeoutMs: 20000,
});
await client.health();                       // 校验 apiVersion===1，返回 result
await client.state();                        // 返回 result（含 apiVersion/native/page）
await client.action('click', { testId: 'btn-settings' });
await client.waitFor((s) => s.page.layers.top === 'settingsMask', { timeoutMs: 15000, intervalMs: 150 });
```

CLI（`require.main === module` 时才运行）：

```powershell
# 令牌只从环境变量 BPLAYER_TEST_TOKEN 读取，不接受 --token 参数
node probe/bplayer-test-client.cjs health
node probe/bplayer-test-client.cjs state
node probe/bplayer-test-client.cjs action click '{"testId":"btn-settings"}'
```

- 成功：stdout 只打 `{"ok":true,"result":...}`；失败：stderr 只打 `{"ok":false,"error":{"code":"...","message":"..."}}`；输出会脱敏令牌值。
- 退出码 `EXIT`：

| 退出码 | 名称 | 含义 |
|---|---|---|
| 0 | `OK` | 成功 |
| 2 | `USAGE` | 用法错误、`--token` 参数、缺 `BPLAYER_TEST_TOKEN`（`NO_TOKEN`） |
| 3 | `TRANSPORT` | 传输失败：`UNREACHABLE` / `TIMEOUT` / `BAD_RESPONSE` |
| 4 | `AUTH` | 认证/授权失败：`UNAUTHORIZED` / `FORBIDDEN` / `TEST_MODE_DISABLED` 或 HTTP 401/403 |
| 5 | `ACTION` | 动作或服务端其他错误（如 `NOT_FOUND`、`NOT_INTERACTABLE`、`INTERNAL`） |
| 6 | `VERSION` | `API_VERSION`（`health()` 的 `apiVersion !== 1`） |

## 7. 安全红线

- 仅回环 `127.0.0.1`；`Host` 必须等于 `127.0.0.1:<实际端口>`；存在任何 `Origin` 头即 `403 FORBIDDEN`。
- `BuildConfig.TEST_HOOKS` 仅 debug 为 `true`、release 恒 `false`；debug 包无合法 `bplayerTestToken` 也不监听端口。
- 令牌只走 `BPLAYER_TEST_TOKEN` 环境变量或 `am start --es`，不写入文件、不进日志、不进响应体、不进命令行参数（CLI 拒绝 `--token`）；比较用 SHA-256 + 常数时间。
- 不改 `AndroidManifest.xml`：不新增权限、不新增 exported 组件、不改 `android:debuggable`。不改版本号。
- 新增桥方法 `AndroidUI.testHookActive()` / `testHookReply()` 均先 `trustedPage()` 校验页面来源；`testHookReply` 只按随机 UUID 匹配挂起请求并限制 ≤ 262144 字符，不执行任何回传内容。
- 响应/日志不含网络凭据、完整媒体路径（只给 basename + `network` 布尔）、不记录 POST 原文；错误消息不回显 token/完整路径。
- 页面门面不提供 `eval`/任意 JS 字符串执行；`click` 只走 `querySelector('[data-testid="…"]')` + `.click()`，不按坐标、不派发触摸。

## 8. 验收命令（纯本机 + JVM）

```powershell
cd bplayer-android
npm run check:test-hooks     # 5 项纯 Node：id 契约、门禁、门面、客户端、防漂移
npm run check                # 既有 16 项（audio/navigation 为 main 已知红项）+ check:test-hooks
node --check ui/bplayer-test-hook.js
node --check ../probe/bplayer-test-client.cjs

cd src-tauri/gen/android
# 注意：工程有 universal/arm 等 productFlavor，任务名是 testUniversalDebugUnitTest（不是 testDebugUnitTest）
.\gradlew.bat :app:testUniversalDebugUnitTest --tests "com.danmuku.bplayer.android.TestHookPolicyTest" --tests "com.danmuku.bplayer.android.TestControlServerTest"
.\gradlew.bat :app:testUniversalDebugUnitTest    # 含全部既有 Kotlin 单测
```

设备端（需要已安装当前 debug/release 包与 adb 设备）：见 §2 的 `probe/test-hook-run.ps1`。

## 9. 已知边界

- 仅 debug 包可用；release 包即使带 `bplayerTestToken` 也不起端口。
- 仅应用前台有效：后台时 WebView 可能挂起页面 JS，HTTP 分发会等到 15 s 超时（504）。
- 不提供触摸手势/坐标：真实手势、旋转与布局回归继续沿用 `npm run check:device`（既有 CDP 坐标探针）。
- `back` 在首页会调 `AndroidUI.exitApp()` 退出应用，脚本只调一次（播放页→首页）。
- 端口 `9333` 被占用时静默不启动（`testHookActive()===false`）；先 `am force-stop` 再 `am start`，或换 `-Port`。
- 测试动作可能写入最近播放/续播记录（localStorage）；需要干净状态时清应用数据或使用独立夹具目录。不修改系统旋转/亮度/音量。
- `loadVideo` 目前面向本地可读路径；网络源路径的端到端自动化未在冒烟中覆盖。

## 10. 扩展步骤

- **新增动作**：在 `ui/bplayer-test-hook.js` 的 `handlers` 实现并校验参数（复用现有产品函数，补错误码）→ 把名字加进 `ACTIONS`（当前 9 个）→ 若需要服务端白名单接受新动作，把名字加进 `TestHookPolicy.ActionNames` → 在本文 §3.3 动作表加一行 `| \`name\` |` → 更新 `probe/test-hook-facade-check.cjs` 动作断言、`probe/test-id-contract-check.cjs` 无关但 `test-hook-contract-check.cjs` 的 `expectedActions` 同步 → 跑 `npm run check:test-hooks`。
- **新增 testid**：在 `ui/index.html`（静态属性或 `mountNextControl`）或 `ui/android-shell.js` 模板加 `data-testid`（放在 `id` 之后）→ 更新 `probe/test-id-contract-check.cjs` 清单与 `probe/test-hook-contract-check.cjs` 的 `testIds` → 在本文 §4 表格补一行 → 跑 `npm run check:test-hooks`。
- **新增端点/错误码**：`TestHookPolicy.route/statusForError` 与 `TestControlServer` 同步加路由/状态映射与 JUnit 测试 → 更新本文 §3/§5 → 破坏性变更必须升 `/v2`，不要改 `/v1` 语义。
- **新设备脚本**：通过 `probe/bplayer-test-client.cjs` 驱动，不引入坐标/触摸注入；同步检查 `probe/test-hook-contract-check.cjs` 的禁用模式清单。
