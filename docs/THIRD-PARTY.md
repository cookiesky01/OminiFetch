# 第三方组件与许可

OmniFetch 源代码以 GPL-3.0-only 发布（见 [LICENSE](../LICENSE)）。程序运行时依赖或内置分发的第三方组件如下，各自遵循其原始许可：

| 组件 | 用途 | 许可 | 项目主页 |
| --- | --- | --- | --- |
| Electron | 桌面运行时 | MIT | https://github.com/electron/electron |
| React / React DOM | 界面框架 | MIT | https://github.com/facebook/react |
| Vite / electron-vite | 构建工具 | MIT | https://github.com/vitejs/vite |
| electron-builder | 安装包构建 | MIT | https://github.com/electron-userland/electron-builder |
| fast-xml-parser | DASH MPD 解析 | MIT | https://github.com/NaturalIntelligence/fast-xml-parser |
| hls.js | HLS 在线预览 | Apache-2.0 | https://github.com/video-dev/hls.js |
| highlight.js | 代码语法高亮 | BSD-3-Clause | https://github.com/highlightjs/highlight.js |
| ffmpeg | 分片合并、转码、探测 | GPL/LGPL（以实际构建为准） | https://ffmpeg.org/ |
| yt-dlp | 站点解析与下载 | Unlicense | https://github.com/yt-dlp/yt-dlp |
| WebTorrent | 磁力 / BT 种子下载 | MIT | https://github.com/webtorrent/webtorrent |
| node-datachannel | WebTorrent 的 WebRTC 原生绑定 | MPL-2.0 | https://github.com/murat-dogan/node-datachannel |

## 关于 ffmpeg

安装包内置 `ffmpeg.exe`（构建标识见应用「设置 → 内置引擎」）。媒体探测使用 ffmpeg 自身完成，不再附带 ffprobe。ffmpeg 是独立可执行程序，OmniFetch 通过子进程调用，不与其静态链接。若再分发本安装包，请同时遵守 ffmpeg 构建对应的 GPL/LGPL 条款，并保留其许可证与源码获取方式（https://ffmpeg.org/download.html）。

## 关于 yt-dlp

yt-dlp 采用 Unlicense（公有领域），可自由分发；其支持站点的使用条款由各站点自行规定。

## 关于 WebTorrent / BT

磁力与 BT 下载使用 WebTorrent（MIT）。其 WebRTC 支持依赖 node-datachannel（MPL-2.0），以预编译原生模块随安装包分发；MPL-2.0 的源码可从上面的项目主页获取。BT 下载只用于获取你有权下载的内容，下载完成后不做种。
