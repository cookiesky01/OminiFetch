<div align="center">
  <img src="docs/assets/logo.png" width="96" alt="OmniFetch logo">
  <h1>OmniFetch 多元下载器</h1>
  <h3>粘贴链接，收下全部资源</h3>
  <p>面向 Windows 的本地桌面下载器：网页资源嗅探、HLS / DASH 合并、网盘与磁力解析、直播录制、在线预览与格式转换，收进一个客户端。<br>蓝白 / 蓝黑双主题，数据只留在本机。</p>

  <p>
    <a href="https://github.com/cookiesky01/OminiFetch/releases/latest"><img src="https://img.shields.io/github/v/release/cookiesky01/OminiFetch?style=flat-square&color=2f6feb&label=release" alt="Latest release"></a>
    <a href="LICENSE"><img src="https://img.shields.io/github/license/cookiesky01/OminiFetch?style=flat-square&color=2f6feb" alt="License"></a>
    <a href="https://ominifetch.readthedocs.io/"><img src="https://img.shields.io/badge/docs-Read%20the%20Docs-0891b2?style=flat-square" alt="Documentation"></a>
    <a href="https://github.com/cookiesky01/OminiFetch/stargazers"><img src="https://img.shields.io/github/stars/cookiesky01/OminiFetch?style=flat-square&color=f59e0b" alt="Stars"></a>
  </p>

  <p>
    <a href="#快速开始"><b>快速开始</b></a> ·
    <a href="#界面"><b>界面</b></a> ·
    <a href="#功能"><b>功能</b></a> ·
    <a href="docs/USER-GUIDE.md"><b>用户指南</b></a> ·
    <a href="https://ominifetch.readthedocs.io/"><b>在线文档</b></a> ·
    <a href="https://github.com/cookiesky01/OminiFetch/releases/latest"><b>下载</b></a>
  </p>
</div>

---

**OmniFetch** 是一个面向 Windows 的本地下载工具：把网页、站点、网盘、磁力/直播里的可下载资源集中列出来，支持批量解析、队列下载、在线预览、格式转换与更新校验。内置浏览器登录态、ffmpeg 与 yt-dlp，装完即用，不依赖系统安装 Python、ffmpeg 或浏览器。

> **当前版本 1.7.2（本地构建）**：新增全格式多元转换与「分离音频」、局域网预览开关；修复预览重定向安全校验、内核更新误报下载失败、需登录失败自动弹窗与 Windows 通知点击唤起主界面等问题。完整记录见 [docs/CHANGELOG.md](docs/CHANGELOG.md)。

## 亮点

- **一个入口，各种资源**：网页 / 直链 / 图集 / 文档 / 代码 / 字幕 / 压缩包，自动嗅探、分类计数、按类型筛选；支持多链接与整段分享文本，粘贴即可批量解析。
- **多引擎下载**：HTTP 多连接、HLS、DASH、yt-dlp、网页离线保存、网盘、磁力 / BT，按资源类型自动选择引擎；HLS 支持 AES-128 加密分片解密、分离音轨合并与断点续传。
- **站点专项解析**：内置 yt-dlp 覆盖 YouTube、Bilibili 等站点，同时自研抖音、快手、小红书、TikTok、X (Twitter)、Instagram、微博等图文/视频解析；B站支持 UP 主 / 收藏夹 / 合集 / 系列列表、字幕、弹幕 ASS 与烧录、片段下载。
- **网盘与磁力**：百度 / 夸克 / 123 云盘 / Mega 按真实文件夹层级展示，支持展开收起、整文件夹下载、提取码识别与登录验证；磁力与 `.torrent` 先列出文件，再勾选下载、断点续传、退出后可继续。
- **直播录制**：B站 / 抖音 / 斗鱼直播间加入监控，开播自动录制、下播自动保存；断流自动重连，暂停后继续不丢内容，斗鱼直链过期自动换新地址。
- **预览与处理**：图片、视频、音频、文本/代码、PDF 在线预览（可选开启局域网预览）；视频 / 音频 / 图片全格式互转（MP4 / MKV / WEBM / FLV / GIF、MP3 / M4A / WAV / FLAC / OGG / AAC、JPG / PNG / WEBP / BMP），并支持「分离音频」无损提取音轨；图片/视频框选去水印；封面保存与写入 MP4。
- **桌面级体验**：任务队列持久化、解析记录、全局搜索（`Ctrl+K`）、剪贴板监听、自定义全局快捷键、系统托盘、自动分类文件夹、全局限速、代理设置、配置备份迁移；蓝白 / 蓝黑暗色双主题。
- **更新也本地可控**：应用启动后检查 GitHub Releases 最新正式版并校验 SHA-256；`update.json` 仅作备用源与镜像补充；yt-dlp 内核与 YouTube Deno 组件支持在线更新与回退，所有数据保存在本机。

## 界面

> 截图位于 [`docs/screenshots/`](docs/screenshots/)，逐项操作说明见 [`docs/USER-GUIDE.md`](docs/USER-GUIDE.md)。

<table>
<tr>
<td width="50%"><img src="docs/screenshots/analyze-light.png" alt="解析下载（亮色）"><br><sub><b>解析下载（亮色）</b>：粘贴链接，自动列出全部可下载资源</sub></td>
<td width="50%"><img src="docs/screenshots/analyze-dark.png" alt="解析下载（暗色）"><br><sub><b>解析下载（暗色）</b>：蓝黑主题，资源分类与批量选择</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/tasks-dark.png" alt="下载任务"><br><sub><b>下载任务</b>：队列、进度、暂停 / 继续 / 取消与批量操作</sub></td>
<td><img src="docs/screenshots/preview-hls-light.png" alt="HLS 预览"><br><sub><b>HLS 预览</b>：本地代理 + hls.js，支持加密流与自定义请求头</sub></td>
</tr>
<tr>
<td><img src="docs/screenshots/preview-image-dark.jpg" alt="图片预览"><br><sub><b>媒体预览</b>：图片 / 视频 / 音频 / 文本 / 代码 / PDF</sub></td>
<td><img src="docs/screenshots/settings-light.png" alt="设置"><br><sub><b>设置</b>：下载、解析、解析内核、备份、外观等分区设置</sub></td>
</tr>
</table>

## 快速开始

### 1. 下载安装（Windows 10/11 x64）

- **GitHub Releases（推荐）**：<https://github.com/cookiesky01/OminiFetch/releases/latest>  
  下载 `OmniFetch-1.7.2-Setup.exe`（正式发布后提供；当前可先在项目根目录执行 `npm run dist` 本地构建）。安装包为中文 NSIS 向导，支持自选安装目录、桌面 / 开始菜单快捷方式与卸载器。
- **百度网盘（GitHub 访问不畅时）**：<https://pan.baidu.com/s/1kwmaVx1uF_gL2PbgaaHgLw?pwd=2026>，提取码 `2026`（镜像暂为 1.7.1，正式发布 1.7.2 后同步）。  
  也可以在应用内「设置 → 关于」点击手动下载，或使用应用内更新。

| 产物 | 说明 |
|---|---|
| `OmniFetch-1.7.2-Setup.exe` | Windows x64 安装版；内置 ffmpeg 与 yt-dlp，装完即用；含 GPL-3.0 许可页与卸载器 |

- **校验**：Release 资产提供 `digest`（SHA-256）时应用内更新会自动校验；也可从 `update.json` 获取 SHA-256，或本地执行 `Get-FileHash .\OmniFetch-1.7.2-Setup.exe -Algorithm SHA256`。
- **未签名**：首次运行 SmartScreen 可能提示“更多信息 → 仍要运行”；介意可自行从源码构建。
- **系统要求**：Windows 10/11 x64；无需手动安装 ffmpeg、Python 或浏览器。

### 2. 三步开始下载

1. **粘贴链接**：网页、直链、分享文本、网盘分享、B站链接或磁力链接都可以；Enter 换行、`Ctrl+Enter` 解析，一次可处理多条。
2. **勾选资源**：按视频 / 音频 / 图片 / 文档 / 代码 / 网盘 / 字幕等分类筛选，按大小或时长排序；视频可选清晰度，B站可选字幕与弹幕。
3. **批量下载**：选择下载目录后加入队列；下载中可暂停 / 继续 / 取消，完成后可预览、转换格式、去水印或打开所在文件夹。

> 更细的逐按钮说明、快捷键、FAQ 与数据迁移见 [`docs/USER-GUIDE.md`](docs/USER-GUIDE.md)；在线版见 <https://ominifetch.readthedocs.io/>。

## 功能

| 模块 | 能力 |
|---|---|
| 资源解析 | 网页 / 直链 / 图集 / 文档 / 代码 / 字幕 / 压缩包；多链接批量解析；按来源链接筛选；隐藏窗口深度嗅探（Shadow DOM、iframe、内联 JSON、懒加载）；停止解析 |
| 下载引擎 | HTTP 多连接分段、断点续传、自动重名、全局限速；HLS / DASH 分片下载与 ffmpeg 合并；AES-128 解密；分离音轨合并；429 / 503 退避与站点自适应降并发 |
| 站点解析 | 内置 yt-dlp（YouTube、Bilibili 等，多清晰度、自动合并、Cookie 复用、字幕）；自研抖音、快手、小红书、TikTok / X / Instagram、微博；B站 UP 主 / 收藏夹 / 合集 / 系列 / 稍后再看 |
| B站与直播 | B站 CC / AI 字幕、弹幕 ASS、弹幕烧录、片段下载；B站 / 抖音 / 斗鱼直播监控与自动录制，断流重连 |
| 网盘与磁力 | 百度 / 夸克 / 123 云盘 / Mega（文件夹层级、提取码、登录与验证码处理、Mega 解密）；磁力 / `.torrent` 文件勾选、续传、退出后继续 |
| 预览与处理 | 图片 / 视频 / 音频 / 文本 / 代码高亮 / PDF；HLS 本地代理预览；图片 / 音频 / 视频转换；去水印；封面保存与写入 MP4；网页另存单文件 HTML |
| 记录与管理 | 下载队列与历史持久化、退出后继续；解析记录搜索 / 分页 / 恢复 / 重新解析；全局搜索 `Ctrl+K`；剪贴板监听；自定义全局快捷键；托盘运行 |
| 个性化 | 蓝白 / 蓝黑 / 跟随系统主题；文件优先级拖拽排序；头像与称呼；自动分类文件夹；配置 JSON 备份与迁移 |
| 内核与组件 | 内置 ffmpeg / yt-dlp；yt-dlp 稳定版 / 预览版在线更新、自动下载、SHA-256 校验、恢复内置版本；YouTube Deno 组件按需下载与校验 |
| 技能生态 | 第三方解析插件（按 URL 正则匹配、返回资源，可调用抓取、嗅探与 yt-dlp）；[开发文档](docs/PLUGINS.md) |
| 学术资源 | arXiv PDF 直链；DOI 开放获取检索（OpenAlex / Unpaywall）；出版社 `citation_pdf_url` 提取；知网 / 万方 / 维普需登录后解析 |
| 网络与隐私 | 统一 HTTP / SOCKS5 代理；本地运行、不上传用户数据；所有设置、历史、登录态与内核更新存放在用户数据目录 |

逐项状态与边界见 [`docs/FEATURES.md`](docs/FEATURES.md)，已知限制见 [`docs/KNOWN-ISSUES.md`](docs/KNOWN-ISSUES.md)，规划见 [`docs/ROADMAP.md`](docs/ROADMAP.md)。

## 更新与发布

- **检查更新**：应用启动约 3 秒后自动检查一次（可在设置中关闭），也可在「设置 → 关于」手动检查。主来源为 GitHub Releases 的最新正式版（校验仓库、tag、资产名与 SHA-256 digest），`update.json` 仅在 GitHub 不可达或同版本补充镜像 / 强制更新 / 缺失哈希时使用。
- **应用内更新**：普通更新显示在顶部提示条，下载完成后需点击「安装并重启」；强制更新弹出不可关闭的窗口，安装或退出后才能继续使用。安装包被静默运行（`/S`），不会删除用户数据。
- **发布流程**：维护者在推送 `v*` 标签后，由 GitHub Actions 在 Windows 环境构建安装包、读取实际 SHA-256、同步 `update.json` 并上传 Release；日常推送不会自动发布。详见 [`docs/RELEASING.md`](docs/RELEASING.md)。
- **历史版本**：见 <https://github.com/cookiesky01/OminiFetch/releases>；版本变更见 [`docs/CHANGELOG.md`](docs/CHANGELOG.md)。

> 当前发布版本尚未配置代码签名证书；正式安装包可在本地使用证书签名，仓库不包含证书、私钥或密码。详见 [`docs/SIGNING.md`](docs/SIGNING.md)。

## 数据与隐私

- **本地优先**：解析、下载、登录态、解析记录和任务记录都保存在本机，不上传用户数据；只有你主动使用的站点解析、内核更新、GitHub 更新检查或网盘接口会访问网络。
- **用户数据目录**：`%APPDATA%\omnifetch`（开发模式为 `%APPDATA%\omnifetch-dev`）。包含 `settings.json`、`tasks.json`、`live-rooms.json`、插件配置、解析记录、内置浏览器登录态与 `core-update\` 内核更新；`设置 → 关于 → 数据文件夹` 可直接打开。
- **覆盖安装不丢数据**：应用内更新只替换安装目录中的程序文件；更新前还会把关键配置快照到 `backup-before-update\`。卸载程序不会删除用户数据目录。
- **权限边界**：本工具仅用于下载你本人有权访问的公开资源，或自己账号已登录可见的内容；不包含 DRM 破解、付费墙绕过或绕过站点访问控制的能力。请遵守目标站点服务条款与当地法律。

## 从源码构建

要求：Node.js 22 LTS（或 20.19+；CI 使用 Node 24）与 npm；Windows x64。内置二进制不提交到仓库，本地构建前需准备 `resources/bin/ffmpeg.exe` 与 `resources/bin/yt-dlp.exe`（工作流中的下载步骤见 [`.github/workflows/release.yml`](.github/workflows/release.yml)）。

```powershell
npm ci
npm run dev        # 开发模式（Electron + Vite HMR）
npm run typecheck  # 主进程 / 渲染层类型检查
npm test           # node --test 单元测试（77 项）
npm run dist       # 构建 NSIS 安装包到 release/
npm run pack       # 只生成免安装目录 release/win-unpacked
```

文档本地预览：

```powershell
pip install -r docs/requirements.txt
mkdocs serve       # 或 mkdocs build --strict
```

## 文档

| 文档 | 内容 |
|---|---|
| [在线文档（Read the Docs）](https://ominifetch.readthedocs.io/) | 与仓库同步的在线阅读版，支持搜索与亮 / 暗主题 |
| [docs/USER-GUIDE.md](docs/USER-GUIDE.md) | 图文用户指南：安装、界面逐项操作、更新、FAQ、数据迁移与已知限制 |
| [docs/FEATURES.md](docs/FEATURES.md) | 功能逐项状态与边界 |
| [docs/KNOWN-ISSUES.md](docs/KNOWN-ISSUES.md) | 已知问题与兼容性说明 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 分层、下载队列、解析引擎与安全边界等设计说明 |
| [docs/RELEASING.md](docs/RELEASING.md) | 发布、构建、Release 上传与 update.json 维护 |
| [docs/PLUGINS.md](docs/PLUGINS.md) | 第三方解析技能开发指南 |
| [docs/SIGNING.md](docs/SIGNING.md) / [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md) | 代码签名与第三方许可 |
| [docs/ROADMAP.md](docs/ROADMAP.md) | 路线图与版本节奏 |
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | 版本变更历史 |

## 参与贡献

欢迎提交 Issue 与 Pull Request；请尽量附上 Windows 版本、应用版本、复现步骤与日志片段。提交前建议运行：

```powershell
npm run typecheck
npm test
npm run build
```

版本号、功能或限制发生变化时，请同步更新 [README.md](README.md)、[docs/CHANGELOG.md](docs/CHANGELOG.md) 以及 `docs/` 下的使用指南、功能清单与已知问题。**发布约定**：推送 `main` 与创建 Release 需维护者确认后手动执行，CI 只在 `v*` 标签或手动触发时构建；日常修改不会自动上传。

## 许可证

[GPL-3.0-only](LICENSE)。你可以自由运行、学习、修改和再分发本软件；基于本软件的衍生作品若对外分发，必须同样以 GPL-3.0 开源并提供相应源码。内置第三方组件（ffmpeg、yt-dlp、Electron、React、WebTorrent 等）遵循各自许可证，详见 [`docs/THIRD-PARTY.md`](docs/THIRD-PARTY.md)。
