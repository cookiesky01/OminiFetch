# OmniFetch 文档

**OmniFetch（多元下载器）** 是一款面向 Windows 10/11 x64 的桌面工具：粘贴网页或分享链接，列出页面中可下载的视频、音频、图片、文档、代码、压缩包、字幕与网盘资源，并支持多连接下载、HLS/DASH 合并、在线预览、直播录制和格式转换。

当前版本：**1.7.2**（本地构建，正式发布以 GitHub Releases 为准）· 技术栈：Electron + React + TypeScript · 协议：GPL-3.0-only

[GitHub 仓库](https://github.com/cookiesky01/OminiFetch) · [下载 Release](https://github.com/cookiesky01/OminiFetch/releases) · [问题反馈](https://github.com/cookiesky01/OminiFetch/issues) · [更新日志](CHANGELOG.md)

![解析下载界面](screenshots/analyze-light.png)

## 核心能力

<div class="omni-grid" markdown>
<div class="omni-card" markdown>
**网页资源解析**
粘贴网页、直链或整段分享文本，自动列出页面中的可下载资源，支持多链接批量解析与流式展示。
</div>
<div class="omni-card" markdown>
**流媒体合并**
支持 m3u8 (HLS) 与 mpd (DASH) 分片下载、AES-128 分片解密、分离音轨下载，并使用内置 ffmpeg 无损封装为 MP4。
</div>
<div class="omni-card" markdown>
**磁力 / BT**
粘贴磁力链接或 `.torrent` 链接，列出种子文件后勾选下载；支持断点续传、暂停继续，下载完成后不做种。
</div>
<div class="omni-card" markdown>
**网盘资源**
支持百度网盘、夸克网盘、123 云盘与 Mega 分享链接，按真实文件夹层级展示，登录后解析直链下载。
</div>
<div class="omni-card" markdown>
**站点解析**
内置抖音、快手、小红书、TikTok、X、Instagram、微博等自研解析；B 站 / YouTube 等站点由内置 yt-dlp 覆盖，B 站还支持列表、弹幕与直播录制。
</div>
<div class="omni-card" markdown>
**下载与预览**
多连接分段并发、断点续传、全局限速、任务队列与历史；支持图片 / 视频 / 音频 / 文本 / PDF / HLS 在线预览与代码高亮，可选开启局域网预览。
</div>
<div class="omni-card" markdown>
**网页与格式处理**
任意网页可保存为单文件离线 HTML；内置全格式互转与「分离音频」（视频可转 WAV/MP3、音轨优先无损提取），并支持去水印与配置备份。
</div>
<div class="omni-card" markdown>
**本地优先**
下载、解析、登录态与任务记录都保存在本机；不上传用户数据，不依赖系统安装的 ffmpeg / Python / 浏览器。
</div>
</div>

## 快速开始

1. 在 [Releases](https://github.com/cookiesky01/OminiFetch/releases) 下载最新的 `OmniFetch-<版本>-Setup.exe`。
2. 运行安装向导，按提示选择安装目录并完成安装。
3. 打开 OmniFetch，在主输入框粘贴网页链接、分享文本或磁力链接，按 ++ctrl+enter++ 开始解析（输入框内 ++enter++ 为换行）。
4. 在解析结果中勾选资源，按需切换清晰度 / 输出格式，点击下载；任务进度在「下载任务」中查看。
5. 解析结果可随时在「解析记录」恢复；下载完成后可在设置中指定是否自动打开所在文件夹。

!!! note "关于安装包提示"
    OmniFetch 安装包目前未进行代码签名，Windows SmartScreen 可能提示“Windows 已保护你的电脑”。选择“更多信息 → 仍要运行”即可；校验安装包可对照 Release 中提供的 SHA-256。

## 系统要求

| 项目 | 要求 |
| --- | --- |
| 操作系统 | Windows 10 / 11 x64 |
| 运行环境 | 无需单独安装 Node.js、Python、ffmpeg 或浏览器 |
| 内置组件 | Chromium（Electron）、FFmpeg、yt-dlp |
| 网络 | 解析、下载与更新需要网络；代理可在设置中配置 |
| 磁盘 | 安装目录约 0.5 GB（含 Electron 运行时与内置二进制），另需预留下载文件空间 |

## 文档导航

- [用户指南](USER-GUIDE.md)：安装、界面、解析下载、队列、预览、设置与常见问题。
- [功能清单](FEATURES.md)：按模块整理的完整能力列表。
- [架构设计](ARCHITECTURE.md)：进程模型、目录结构、解析与下载管线、更新机制。
- [技能开发](PLUGINS.md)：编写第三方解析技能。
- [更新与发布](RELEASING.md)：版本规则、构建、发布与更新清单维护。
- [代码签名](SIGNING.md)：本地签名构建说明（仓库不包含证书）。
- [第三方许可](THIRD-PARTY.md)：Electron、ffmpeg、yt-dlp 等组件许可说明。
- [更新日志](CHANGELOG.md)：各版本变更明细。
- [已知问题](KNOWN-ISSUES.md) / [路线图](ROADMAP.md)：当前限制与后续候选方向。

## 数据与隐私

- 全部用户数据保存在本机，默认位于 `%APPDATA%\omnifetch`：设置、任务记录、解析记录、直播监控、技能配置、内置浏览器登录态、在线更新的解析内核等。
- 默认下载目录为用户「下载 / OmniFetch」，可在设置中修改。
- 配置备份会导出设置、直播监控、解析记录、下载历史与技能开关，**不包含**登录 Cookie 与已下载文件。
- 应用启动后可按设置检查应用更新与 yt-dlp 内核更新；应用更新优先访问 GitHub Releases API，失败时回退 `update.json` 更新源。

## 说明与许可

OmniFetch 仅用于下载你本人有权访问的公开资源，或自己账号已登录可见的内容。**不包含 DRM（Widevine / FairPlay / PlayReady）破解、付费墙绕过能力**；请遵守目标站点服务条款与当地法律。

本项目以 **GPL-3.0-only** 协议开源，详见仓库根目录 [LICENSE](https://github.com/cookiesky01/OminiFetch/blob/main/LICENSE)。
