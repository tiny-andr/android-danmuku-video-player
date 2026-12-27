# android-danmuku-video-player

欢迎查看 本播放器的PC版本[danmuku-video-player](https://github.com/tiny-andr/danmuku-video-player)

<p align="center">
  <img src="docs/home-portrait.jpg" width="44%" alt="首页：竖屏">
  <img src="docs/settings-portrait.jpg" width="44%" alt="设置：音轨与字幕开关">
</p>

<p align="center">
  <img src="docs/playback-landscape.jpg" width="100%" alt="播放：横屏弹幕">
</p>

<p align="center">
  <img src="docs/home-wide.jpg" width="72%" alt="首页：展开态双栏">
</p>

## 功能

- 直连 SMB / WebDAV / SFTP 播放，不需要先下载整片
- B 站 XML 与 JSON 弹幕，同目录自动配对，也能手动选任意位置的文件
- 外挂字幕（SRT / VTT / ASS / SSA）即时载入；内嵌文本与 PGS 位图字幕由 libmpv + libass 直接渲染，ASS 特效保留
- libmpv（mpv 0.42）原生解码：DTS / TrueHD / AC-3 / E-AC-3 直接解码，不转码、不落盘，原视频不动
- 折叠屏展开与折叠时自动重排，播放不中断

## 运行要求

- Android 8.0（API 26）及以上，arm64
- 系统 WebView（只承载界面与弹幕；解码、音频与字幕渲染都在 libmpv 里）

## 下载

安装包在 [GitHub Releases](https://github.com/tiny-andr/android-danmuku-video-player/releases/latest) 获取，文件名固定为 `<产品名称>-v<版本号>-android-arm64.apk`：

| 包 | 文件名 | 说明 |
|---|---|---|
| **正式包（推荐）** | `Bplayer-v<版本号>-android-arm64.apk` | 产品名 `Bplayer`，日常使用装这个 |
| debug 包 | `Bplayer-Debug-v<版本号>-android-arm64.apk` | 独立命名的产品 `Bplayer-Debug`，仅供调试；包名多 `.dbg` 后缀，与正式包不能互相覆盖安装 |

GitHub 的资产列表按文件名字母排序，`Bplayer-Debug-…` 会显示在 `Bplayer-v…` 上面——这是正常现象，请认准正式包文件名 `Bplayer-v…`（没有 `-Debug`）。两者都只含 `arm64-v8a` 原生库。发布说明会另附正式包的直达链接。

## 构建

需要 JDK 21、Android SDK、NDK `28.2.13676358`、Node 24。

libmpv 的 AAR（约 49 MiB）不在仓库里，首次构建前先拉取：

```powershell
pwsh -NoProfile -File bplayer-android/scripts/fetch-libmpv.ps1
```

脚本固定上游 v1.1.0 的下载地址并校验 SHA256，已存在且校验通过时直接跳过。AAR 的来源、版本、ABI 裁剪与许可证细节见 `research/libmpv-integration.md`。

```bash
cd bplayer-android
npm install
npm run android:build
```

产物：`bplayer-android/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`

## 许可证

GPL-3.0-or-later，Copyright (c) 2026 tiny-andr。

分发的 APK 里含预编译的 libmpv（`dev.jdtech.mpv:libmpv:1.1.0` 的 AAR）。它的 `libmpv.so` 链接了 GPL 版 FFmpeg（9.0.2，`--enable-gpl --enable-version3`），上游据此声明该二进制的实际许可证是 GPL-3.0-or-later；把这份二进制打进安装包的整包也必须按 GPLv3 分发，所以本仓库整体采用 GPL-3.0-or-later。分发二进制时请同时提供本仓库源码与 GPLv3 全文（见 `LICENSE`）。
