# OmniFetch · 多元下载器

[项目主页](https://omnifetch.cookiesky.cn/) · [使用文档](https://ominifetch.readthedocs.io/) · [cookiesky.cn](https://cookiesky.cn) · GPL-3.0 License · Windows 10/11 x64

作者：**cookiesky**（<https://cookiesky.cn>） · 源码：<https://github.com/cookiesky01/OminiFetch>

> **1.7.1（当前正式版）**：修复设置页「备份」选中后仍显示下载设置、无法看到导入/导出按钮；网盘资源改为按分享里的真实文件夹层级展示，支持展开/收起、文件夹全选和整文件夹下载；解析记录支持复选框、本页全选与批量删除；剪贴板监听默认开启，关闭后不再残留弹窗；解析快捷键被占用时会在设置和启动时明确提示，并可一键改用 `Ctrl+Shift+D`；「文件优先级」从外观页拆出为独立设置项；头像与称呼改为侧栏独立资料卡并增加首页问候预览。输入框改为 Enter 换行、Ctrl+Enter 解析，支持被换行拆开的网盘链接；解析后可按来源链接下拉筛选，B站弹幕默认开启，百度要求验证码时可从提示里直接打开内置浏览器验证并自动重新解析。  
> **上一版 1.7.0**：新增磁力/BT 下载、B站 UP 主/收藏夹/合集/系列列表、B站弹幕 ASS 与弹幕版烧录、只下载片段、封面保存与写入、解析记录页、全局搜索（Ctrl+K 可自定义）、解析剪贴板快捷键、自动分文件夹、最近下载/已下载标记、头像问候、YouTube Deno 运行时；备份扩展为设置+解析记录+下载历史+技能状态+直播监控；网盘分批首屏、选集弹窗、下载候选测速换线与分片续传同步加固。  
> **上一版 1.6.1**：新增解析记录页与配置导出/导入（个人设置、剪贴板规则、直播监控可换电脑迁移），侧栏资源分类可折叠；修复多连接分片失败后的文件句柄竞态、直播停止合并失败误删分段、百度网盘深层目录与超过 100 个文件不翻页、解析取消失误杀另一次解析、更新安装包校验与启动失败仍退出、123 云盘登录态谎报、设置开关被拉伸等问题；百度网盘同层目录并发解析，停止更及时。  
> **上一版 1.6.0**：下载稳定性与速度继续补齐——服务器限流（429 / 503）按 `Retry-After` 或指数退避自动等待，多连接分片共享冷却、HLS / DASH 分片与播放列表同样遵守；多连接被服务器忽略 Range 时自动降级单连接，新增 30 秒静默连接看门狗、`Content-Range` 起点校验、HLS / DASH 断点续传与分片原子落盘、直播停止不丢录像、斗鱼直播录制与断流自动换签名地址。识别侧补齐请求头（Referer / Origin / User-Agent）保真、`Content-Disposition` 文件名解析、媒体与文件类型大幅扩容、Shadow DOM 与懒加载页面采集、iframe / 内联 JSON 提取；界面统一为 v2 设计系统（7 档字号、WCAG AA 对比度、22–32px 命中区、单列设置页、弹窗焦点管理）。变更明细见 [docs/CHANGELOG.md](docs/CHANGELOG.md)。  
> **更早 1.5.0**：内置抖音 / 快手 / 小红书图文 / TikTok / X / Instagram 自研解析（免登录、无水印、多清晰度、图集与实况），粘贴分享文本自动提取全部链接；开源协议变更为 GPL-3.0。  
> 项目官网：<https://omnifetch.cookiesky.cn/>（源码内位于 `docs/`）· 使用文档：<https://ominifetch.readthedocs.io/>。

蓝白 / 蓝黑双主题的现代化桌面下载器（Windows 10/11 x64，Electron + React + TypeScript）。
粘贴任意链接即可列出页面上全部可下载资源，支持多选、批量、筛选、队列下载、在线预览、HLS/DASH 分片合并与 AES-128 解密。

![解析下载（亮色）](docs/screenshots/analyze-light.png)
![解析下载（暗色）](docs/screenshots/analyze-dark.png)

## 功能

- **资源解析**：输入网页 / 直链 / 图集 / 文档页，自动列出视频、音频、图片、文档、压缩包、字幕等全部可下载资源，并按类型分类与计数。
- **批量与筛选**：支持多行 URL 批量解析并聚合结果；分类筛选、关键词搜索、按大小/时长排序、全选/取消全选、多选后批量下载。
- **网页另存**：任意网页可一键保存为**单文件离线 HTML**（CSS、JS、图片自动内联），并单独列出页面中的 JS / CSS 等**代码文件**（新增「代码」分类）。
- **任务管理**：下载队列支持多选 / 全选，批量暂停、继续、取消、删除；支持清除已完成。
- **磁力 / BT**：粘贴磁力链接或 `.torrent` 链接，列出种子文件后勾选下载；断点续传、暂停继续、退出后继续，下载完成不做种。
- **B站列表**：UP 主主页、收藏夹、合集、系列、稍后再看直接列出视频，按卡片勾选下载；B站弹幕可下载为 ASS。
- **解析记录**：每次解析完成后自动保存结果快照，侧边栏「解析记录」可按关键词搜索、分页浏览、一键恢复结果或重新解析，也能单条删除 / 全部清空。
- **配置备份**：设置 → 备份可把个人设置、下载偏好、剪贴板规则、直播监控、解析记录、下载历史、技能启用状态导出为 JSON，换电脑后导入继续用；登录态与文件本身不会导出。
- **文件优先级**：设置中可调整各类型的显示优先级（上移/下移），解析结果按该顺序展示。
- **清晰度与格式**：视频可选 1080p/720p 等清晰度，音频可选不同码率；下载后可转换为 **MP4 / MKV / MP3 / M4A / FLAC / WAV**（视频优先无损封装，必要时转码）。
- **直链下载**：多连接分段并发（块大小按文件体积与连接数自适应，256KB–8MB）、断点续传、全局限速、自动重名处理；Chromium 拦截的请求自动回退 Node 网络栈重试。
- **流媒体合并**：m3u8 (HLS)、mpd (DASH) 分片下载后由内置 **ffmpeg** 无损合并为 mp4；支持 **HLS AES-128 加密分片解密** 与 **`#EXT-X-BYTERANGE` 区间分片**；DASH 音视频双轨并行拉取；HLS 主清单里的**分离音轨（`EXT-X-MEDIA`）自动下载并合并**，不会下出无声视频。
- **音视频分轨站点**：嗅探到「一条视频直链 + 一条音频直链」时，会额外给出一条「含音轨」条目，下载时自动合并；**纯视频条目和纯音频条目都保留**，想单独下音频直接选音频条目即可。
- **社交平台自研解析**：内置自研解析器，覆盖 yt-dlp 官方支持薄弱的平台，免登录即可下载：
  - **抖音**：分享链接免登录、无水印，可选 540p / 720p / 1080p / 原画（作者上传原文件）；图文帖下载全部图片与实况（Live Photo）。
  - **快手**：分享链接免登录，H.264 / H.265 两种编码，支持图集作品。
  - **小红书**：图文笔记（原图、实况）与视频笔记，`xhslink.com` 短链也能解析。
  - **TikTok / X (Twitter) / Instagram**：公开图文帖的全部原图（多图轮播）。
  - **微博**：登录后补充原声视频（高清/标清）与图集原图；未登录时仍由内置 yt-dlp 兜底。
  - **B站 / YouTube / 微博等**：继续由内置 yt-dlp 覆盖，自动音视频合并、多清晰度；解析时复用内置浏览器登录态（Cookie）。
- **站点平台**：内置 yt-dlp，覆盖 YouTube / Bilibili / 抖音等站点，自动音视频合并；解析时自动复用内置浏览器登录态（Cookie）。
- **网盘资源**：百度 / 夸克 / 123 云盘 / Mega 分享链接直接列出文件（识别 `?pwd=`、文案里的「提取码」），按文件解析直链后交给多连接引擎；夸克、123 用内置浏览器登录态或扫码登录，Mega 匿名可下、端到端加密内容下载后自动 AES-128-CTR 解密还原。
- **直播录制**：B 站 / 抖音 / 斗鱼直播间可加入监控，开播自动录制、下播自动停止保存；断流自动重连续录、暂停后继续不丢内容，斗鱼直链过期自动换新签名地址。
- **多站点登录**：内置浏览器支持任意网站登录（默认 Bilibili，内置知网 / 万方 / 维普 / 微博 / 抖音 / YouTube 等常用入口），登录态持久保存，解析与下载自动复用。
- **登录态嗅探**：登录后对页面做网络抓包 + DOM 扫描，捕获真实媒体直链（仅限你本人有权访问的内容）。
- **停止解析**：解析过程中可随时停止，修改链接后重新解析；输入框内容跨页面保留，解析成功后才清空。
- **代码高亮预览**：JS / TS / CSS / HTML / JSON / Markdown 等代码文件在预览中自动语法高亮。
- **去水印（可选）**：图片 / 视频预览时可框选水印区域并调整坐标，下载完成后自动用 ffmpeg 模糊覆盖。
- **设置排版**：单列卡片布局，分组更清晰；文件优先级支持拖拽排序、输入编号，也可用 ↑↓ 微调。
- **格式转换**：侧边栏「格式转换」支持图片 / 音频 / 视频本地转码（内置 ffmpeg）。
- **剪贴板监听**：复制分享文本后自动识别，一次提取其中**全部链接**（去重、识别提取码）并批量解析；输入框「粘贴」按钮同样会提取整段文本里的所有链接；设置里可选择监听的链接类型或自定义正则。
- **监测正在播放**：读取 Windows 媒体会话，查看当前播放的软件/标题，辅助定位可嗅探内容。
- **技能生态**：支持安装第三方解析插件，为更多站点扩展解析能力；开发文档见 [docs/PLUGINS.md](docs/PLUGINS.md)。
- **返回顶部**：资源列表滚动超过一屏后，右下角出现「↑」按钮，一键平滑回顶。
- **恢复默认**：下载 / 解析 / 外观 / 文件优先级可分别恢复默认，也可一键全部重置。
- **更新检查**：以 GitHub Releases API 的 latest 正式版为准（校验 tag / 资产名 / 仓库来源 / SHA-256 digest），`update.json` 仅作备用源与镜像、强制更新、哈希补充；支持应用内下载更新包。
- **学术资源**：arXiv 自动给出 PDF 直链；DOI 链接自动检索开放获取版本（OpenAlex / Unpaywall）；出版社页面自动提取 `citation_pdf_url`。知网/万方/维普等需机构登录的内容，请先用内置浏览器登录后再解析（CAJ 需 CAJViewer 打开）。
- **字幕**：B 站视频可列出 CC / AI 字幕（登录后可见），下载时自动转成 SRT；其他站点由站点解析引擎返回的字幕（vtt / srt / json）也会列出。
- **在线预览**：图片、视频、音频、文本/字幕、PDF 可直接在应用内预览；HLS 通过本地代理 + hls.js 播放（含加密流），避免浏览器 CORS / Referer 限制。
- **双主题**：蓝白亮色 / 蓝黑暗色 / 跟随系统，即时切换。
- **任务持久化**：下载队列写入本地配置文件，重启后保留记录，可继续。
- **网络代理**：设置里可填 `127.0.0.1:7890` 或 `socks5://host:port`，解析、下载、预览统一走该线路；留空即直连，回车即生效。
- **纯本地**：不上传任何数据，不依赖系统安装的 ffmpeg / Python / 浏览器。

![下载任务](docs/screenshots/tasks-dark.png)
![HLS 预览](docs/screenshots/preview-hls-light.png)
![图片预览](docs/screenshots/preview-image-dark.png)

## 官网 / GitHub Pages

官网静态文件在 `docs/`（含 `.nojekyll`、截图与 `update.json`）。启用方式：GitHub 仓库 → **Settings → Pages → Build and deployment → Source: Deploy from a branch → Branch: `main` / `docs`**，保存后访问 <https://cookiesky01.github.io/OminiFetch/>。更新检查会同时读取该地址下的 `update.json`。

## 安装

下载 `release/` 下最新的 `OmniFetch-*-Setup.exe`（当前发布版为 1.7.1；需要自行构建时执行 `npm run dist`）。NSIS 中文安装向导，含 GPL-3.0 许可页、可选安装目录、桌面/开始菜单快捷方式与卸载器。
安装包已内置 ffmpeg / yt-dlp，装完即用，无需配置环境变量（媒体探测由 ffmpeg 完成，不再附带 ffprobe）。
默认下载目录为**用户「下载 / OmniFetch」**（无需手写路径），可在设置中修改；开启「下载后自动打开目录」后，每个任务完成会自动弹出所在文件夹。

> 未签名安装包首次运行可能被 SmartScreen 提示，选择“更多信息 → 仍要运行”即可。

### 升级与覆盖安装（数据不丢）

应用内更新会下载安装包并静默覆盖安装（`/S`），全程不触碰你的个人数据。所有用户数据都集中在 **用户数据目录 `%APPDATA%\omnifetch`**（设置 → 关于 → 数据文件夹 可直接打开），而不是安装目录：

- `settings.json`：全部设置（含内核通道、通知开关）
- `tasks.json`：下载历史与任务记录
- `live-rooms.json`：直播监控房间
- `plugins.json` / `plugins\`：技能配置与插件
- `Persist\omni`：内置浏览器的登录态 / Cookie（B站、小红书、抖音等扫码登录状态）
- `core-update\`：在线更新的解析内核

因为覆盖安装只替换安装目录里的程序文件，上述数据原样保留；更新前还会把关键配置再快照一份到 `backup-before-update\` 作为保险。网页离线保存、去水印等临时文件仅存在于运行期，任务记录不受影响。卸载程序同样不会删除用户数据目录。

## 开发

```bash
npm install
npm run dev        # 开发模式（Electron + Vite HMR）
npm run typecheck  # 主进程 / 渲染层类型检查
npm run dist       # 构建 NSIS 安装包到 release/
npm run pack       # 只生成免安装目录 release/win-unpacked
```

内置二进制放在 `resources/bin`（dev 与打包后都由 `resolveBin()` 相对运行路径查找）：

| 文件 | 用途 |
| --- | --- |
| ffmpeg.exe | 分片合并、音视频封装、媒体探测 |
| yt-dlp.exe | 站点解析与下载 |

## 目录结构

```
src/
  main/                 主进程
    index.ts            窗口与生命周期
    ipc.ts              IPC 接口
    analyze.ts          URL 解析编排（直链 / 页面 / 嗅探 / 站点）
    sniff.ts            内置浏览器抓包（隐藏窗口）
    previewServer.ts    本地预览代理（CORS / Referer / HLS 重写）
    queue.ts            下载队列与任务持久化
    engines/            http / hls / dash / ytdlp 四种下载引擎
    media/              m3u8 / mpd 解析器
    ffmpeg.ts           ffmpeg 调用与合并
  preload/index.ts      contextBridge API
  renderer/             React 界面（双主题）
  shared/types.ts       共享类型
```

## 自动更新

应用启动 3 秒后自动检查软件更新（可在设置中关闭），也可在「设置 → 关于 → 检查更新」手动触发。版本以 GitHub Releases 的 **latest 正式版** 为准：

1. 读取 `https://api.github.com/repos/cookiesky01/OminiFetch/releases/latest`，忽略 draft / prerelease。
2. 只接受仓库内 `OmniFetch-<version>-Setup.exe` 资产：资产名里的版本必须与 tag 一致，且 `size ≥ 1 MB`；GitHub 返回的 `digest` 为 `sha256:<hex>` 时用于安装包完整性校验。
3. 同时（最多等待 1.5 秒）读取根目录与 `docs/` 下的 [update.json](update.json) 作为补充：同版本可补镜像 / `force` / `sha256` / 更新说明；GitHub 不可达时则作为备用版本源。
4. 远程源全部失败时才依次回退：已下载的本地安装包 → 2 小时内的旧缓存 → 百度网盘手动入口。

`update.json` 的清单来源为 `OMNI_UPDATE_URL`（如设置）、官网 `omnifetch.cookiesky.cn`、GitHub Pages、jsDelivr（cdn / fastly）、GitHub Raw、`cookiesky.cn`。发布新版本时创建 GitHub Release 并上传安装包即可，`update.json` 不是必填清单，但可用于国内镜像与强制更新开关。

## 数字签名

发布者：**cookiesky**（<https://cookiesky.cn>）。正式安装包由发布者在本地使用代码签名证书签名，**开源仓库不包含任何证书、私钥或密码**；未配置证书时构建会跳过签名。签名步骤见 [docs/SIGNING.md](docs/SIGNING.md)。

## 第三方许可

OmniFetch 自身以 **GPL-3.0-only** 协议开源（见 [LICENSE](LICENSE)）。内置的第三方组件遵循各自协议，详见 [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md)。其中 ffmpeg 以独立可执行文件分发，遵循其 GPL/LGPL 许可；yt-dlp 为 Unlicense。

## 发布与更新（维护者）

完整发布步骤（构建、上传 Release、更新清单、清理旧版本、强制更新开关）见 [docs/RELEASING.md](docs/RELEASING.md)。

在 GitHub 发布新版本后，可编辑根目录 `update.json`（并同步 `docs/update.json`）补充镜像、强制更新等策略：

```json
{
  "version": "1.7.1",
  "url": "https://pan.baidu.com/s/...",
  "extractCode": "2026",
  "installer": "OmniFetch-1.7.1-Setup.exe",
  "force": false,
  "mirror": ""
}
```

- `force: true`：强制更新。客户端会弹出**不可关闭**的更新窗口，必须下载安装或退出，适合安全修复或破坏性变更；默认 `false`（普通可选更新）。该开关只在客户端生效，官网页面不展示。
- `mirror` / `mirrors`：安装包的**直链**地址（可选，支持多个）。填写后「应用内下载」按顺序尝试这些直链，全部失败才回退百度网盘解析。当前版本已把安装包上传到 GitHub Release，并通过 `ghproxy.net` / `gh-proxy.com` / `ghfast.top` 做国内加速镜像。
- 百度网盘对匿名直链有风控，未登录时可能返回 errno 2/-9，此时客户端会在应用内提示重试/登录百度，而不是自动跳转网页。

## 合规说明

本工具仅用于下载你本人有权访问的公开资源，或自己账号已登录可见的内容。
**不包含 DRM（Widevine / FairPlay / PlayReady）破解、付费墙绕过能力**。请遵守目标站点服务条款与当地法律。

## 许可

GPL-3.0-only，见 [LICENSE](LICENSE)。本项目以 GNU General Public License v3.0 发布：你可以自由运行、学习、修改和再分发本软件，但基于本软件的衍生作品若对外分发，必须同样以 GPL-3.0 开源并提供相应源码。
