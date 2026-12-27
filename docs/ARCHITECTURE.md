# 架构设计

本文档说明 OmniFetch 的进程模型、核心数据流、模块划分、本地存储与构建发布结构。面向希望参与开发、排查问题或编写技能的开发者。

## 1. 技术栈与总体结构

| 层次 | 技术 |
| --- | --- |
| 桌面运行时 | Electron（主进程 + 预加载脚本 + 渲染进程） |
| 界面 | React 19 + TypeScript，electron-vite 构建 |
| 打包 | electron-builder，Windows x64 NSIS 安装包 |
| 媒体处理 | 内置 ffmpeg.exe（独立子进程） |
| 站点解析 | 内置 yt-dlp.exe、自研平台解析、第三方技能 |
| BT / 磁力 | WebTorrent + node-datachannel / utp-native 等原生模块 |
| 测试 | Node 内置 `node:test`（测试运行前由 `tests/prepare.mjs` 准备编译产物） |

应用以单窗口 + 系统托盘方式运行；所有解析、下载、转码、合并、直播监控都在主进程编排，渲染进程只负责界面与状态展示。应用只有一个实例（`requestSingleInstanceLock`），重复启动会激活已有窗口。

```
┌────────────────────────────── Electron 渲染进程 ──────────────────────────────┐
│ App.tsx / 各视图组件（React）                                                  │
│   taskStore.ts（任务外部 store + 摘要订阅）   api.ts（类型化的预加载 API 封装）  │
└───────────────────────────────▲───────────────────────────────────────────────┘
                                │ contextBridge / IPC（invoke + 事件）
┌───────────────────────────────┴──────── contextIsolation ──────────────────────┐
│ src/preload/index.ts：window.api，按需注册 / 取消事件监听                       │
└───────────────────────────────▲───────────────────────────────────────────────┘
                                │ ipcMain.handle / webContents.send
┌───────────────────────────────┴──────────────── 主进程 ────────────────────────┐
│ index.ts            窗口、托盘、单实例、生命周期、快捷键、直播监控、剪贴板        │
│ analyze.ts          解析编排（直链 / 页面 / 嗅探 / yt-dlp / 技能 / 网盘 / 社交）   │
│ queue.ts            下载队列、状态机、重试、持久化、后处理                       │
│ engines/*           下载引擎（http / hls / dash / ytdlp / netdisk / torrent 等） │
│ social/*            自研社交平台解析                                             │
│ netdisk/*           网盘适配器、登录与探测                                       │
│ media/*             m3u8 / mpd 解析                                              │
│ ffmpeg.ts / convert.ts / watermark.ts   媒体合并、探测、转码、去水印              │
│ updater.ts / coreUpdater.ts / runtime.ts  应用更新、yt-dlp 更新、Deno 运行时      │
│ plugins.ts          第三方技能加载与执行                                         │
│ sniff.ts            隐藏浏览器抓包                                               │
│ previewServer.ts    本地预览代理（CORS / Referer / HLS 重写）                    │
│ liveMonitor.ts      直播监控                                                     │
│ settings.ts / history.ts / paths.ts   本地持久化                                 │
└───────────────────────────────────────────────────────────────────────────────┘
```

`src/shared` 存放主进程与渲染层共用的类型（`types.ts`、`netdisk.ts`、`urls.ts`）。渲染层通过 `src/renderer/src/api.ts` 调用 `window.api`，不直接接触 Node / Electron API。

## 2. 目录结构

```text
src/
  main/
    index.ts               窗口与生命周期、托盘、单实例
    ipc.ts                 IPC 接口注册与参数校验
    analyze.ts             解析编排（2000+ 行）
    queue.ts               下载队列、任务状态机、持久化、后处理
    sniff.ts               内置浏览器抓包（隐藏窗口）
    previewServer.ts       本地预览代理
    ffmpeg.ts              ffmpeg 路径解析、探测、合并参数
    convert.ts             图片 / 音频 / 视频全格式互转与音轨无损分离
    watermark.ts           去水印（ffmpeg 模糊）
    settings.ts            配置读取、校验、合并、原子写入
    history.ts             解析记录（最近 40 条）
    plugins.ts             技能清单、安装、执行
    updater.ts             应用更新（GitHub Releases 优先，update.json 补充）
    coreUpdater.ts         yt-dlp 内核在线更新
    runtime.ts             Deno 运行时下载与校验
    hotkeys.ts             全局快捷键
    liveMonitor.ts         直播监控
    torrent.ts             磁力 / BT 探测
    proxy.ts               代理应用
    engines/
      index.ts             引擎分发（http / hls / dash / ytdlp / page / netdisk / baidu / merge / danmaku / torrent）
      http.ts              多连接直链下载
      hls.ts / dash.ts     流媒体下载
      ytdlp.ts             yt-dlp 下载
      page.ts              网页离线保存
      netdisk.ts / baidu.ts  网盘下载
      merge.ts             音视频合并
      danmaku.ts           弹幕 ASS
      torrent.ts           BT 下载
    media/                 m3u8 / mpd 解析
    netdisk/               百度 / 夸克 / 123 / Mega 适配与登录
    social/                抖音 / 快手 / 小红书 / TikTok / X / Instagram / 微博解析
    util/                  网络、Cookie、限速、重试、URL、文件系统等通用工具
  preload/index.ts         contextBridge API 与事件桥接
  renderer/
    index.html
    src/
      App.tsx              界面状态与视图切换
      taskStore.ts         任务外部 store 与摘要订阅
      api.ts               预加载 API 的类型封装
      components/          AnalyzeView / TasksView / SettingsView / PreviewModal 等视图
      styles.css           蓝白 / 蓝黑主题
  shared/                  共享类型、网盘识别、URL 工具
```

## 3. 解析管线

### 3.1 输入与 URL 提取

- `src/shared/urls.ts` 负责从整段文本提取链接、处理无协议链接与磁力链接、去重，并关联提取码。
- `src/renderer/src/App.tsx` 的 `runAnalyze` 在开始新解析时清空当前 `results` / `selected`，生成 `analyzeRunId`；流式结果按 `runId` 过滤，避免旧解析事件混入。
- 输入框内容在解析期间保留，解析成功后才清空；取消只取消当前 run。

### 3.2 编排顺序

`src/main/analyze.ts` 根据链接类型与选项决定路径，主要包括：

| 输入类型 | 处理路径 |
| --- | --- |
| 直链 / 媒体地址 | `probeUrl` 探测大小、MIME、类型；必要时解析 m3u8 / mpd |
| 网盘分享链接 | `netdisk/detect.ts` 识别平台与提取码 → 对应适配器 |
| 磁力 / `.torrent` | `torrent.ts` 读取种子元数据，生成文件列表 |
| 社交平台链接 | `social/*` 自研解析（抖音、快手、小红书、TikTok、X、Instagram、微博等） |
| B 站 / YouTube 等 | yt-dlp 探测（可复用内置浏览器 Cookie），B 站附加列表 / 字幕 / 弹幕；YouTube 可能需要 Deno 运行时 |
| 普通网页 | HTML 解析 + 页面内联 JSON / iframe / 链接提取；可选深度嗅探（隐藏浏览器捕获媒体请求） |
| 第三方技能 | `plugins.ts` 按 `match` 正则运行，通过受限 api 抓取 / 嗅探 / 调 yt-dlp |
| 学术链接 | arXiv / DOI / 出版社页面解析 |

解析是**流式**的：每发现一批结果会通过 `analyze:result` 事件推送，最终以 `AnalyzeResult` 汇总。解析过程中会发送 `analyze:progress` 事件，取消由 `analyze:cancel` 触发。

### 3.3 结果模型

解析结果统一成 `ResourceItem`（`src/shared/types.ts`），包含：

- 基础信息：`id`、`url`、`title`、`filename`、`kind`、`ext`、`size`、`duration`、`width` / `height`。
- 请求上下文：`headers`、`pageUrl`、`site`、`author`、`thumbnail`。
- 下载信息：`engine`、`format`、`variants`（多清晰度 / 线路）、`clip`、`live`、`downloadable`。
- 网盘信息：`netdisk`（平台、分享 ID、文件树等）。

解析完成后，渲染层把结果快照写入解析记录（`history:add`），主进程保存为 `analyze-history.json`（最多 40 条）。恢复历史结果时，渲染层先取消在途解析并递增 `analyzeSeq`，再替换结果，防止竞态覆盖。

## 4. 下载管线

### 4.1 任务队列

`DownloadQueue`（`src/main/queue.ts`）管理全部任务：

- 状态：`queued` → `downloading` → `merging` → `completed`；或进入 `paused` / `failed` / `cancelled`。
- 同时任务数由 `settings.maxConcurrent` 控制（默认 3，1–12）；`pump()` 按优先级与重试退避时间调度。
- 每个任务保存内部字段（`controller`、`runId`、`retries`、`retryAt`、`settle` 等），对外只暴露 `DownloadTask`。
- 自动重试上限 2 次；403 / 404 等不可重试错误不重试；退避时间到达前不参与调度。
- 进度事件通过 `onUpdate` 发出，`handleProgress` 对速度 / ETA 每 500ms 计算一次、事件节流约 250ms。
- 队列每 2.5 秒执行一次兜底 `pump()`，防止异常导致 `active` 计数泄漏。
- 任务列表写入 `tasks.json`（异步写链 + 代次校验 + 退出前同步落盘）；写入临时文件后原子替换。
- 同时管理输出路径占用（`reservedOutputs`）避免并发写入同一目标；「打开文件夹」有 1 秒防抖。
- 全部任务完成时通过 `notify.ts` 触发系统通知与提示音。

### 4.2 引擎分发

`runEngine()` 根据任务的 `engine` 分发：

| 引擎 | 说明 |
| --- | --- |
| `http` | 多连接分段下载，Range 探测、断点续传、限速、重试；服务器忽略 Range 时降级单连接 |
| `hls` | 下载 m3u8 分片，支持 AES-128、BYTERANGE、分离音轨 |
| `dash` | 解析 MPD，音视频双轨并行 |
| `ytdlp` | 调用 yt-dlp，支持 Cookie、片段、运行时（Deno）与合并 |
| `netdisk` / `baidu` | 网盘直链解析与下载 |
| `torrent` | WebTorrent 下载与文件选择 |
| `merge` | 音视频合并任务 |
| `page` | 网页离线保存为单文件 HTML |
| `danmaku` | B 站弹幕生成 ASS |

下载完成后按任务选项执行后处理：移动临时文件到最终路径、写入封面、去水印、格式转换、字幕转换、清理临时目录等。后处理失败会保留已完成的主文件并给出明确错误信息。

### 4.3 重试、限流与断点

- `util/retry.ts`：识别 429 / 503，解析 `Retry-After`，实现指数退避与并发自适应下调。
- `util/pacer.ts`：全局限速令牌桶，多个并发连接共享同一时间线。
- `engines/http.ts` 等引擎维护分段进度、校验 `Content-Range`、连接看门狗、失败重试与取消；
- 分片 / 临时输出使用原子写入，进程被强制结束也不会留下损坏的最终文件。

## 5. 渲染层状态

- `App.tsx` 管理当前视图、设置、解析结果、选中的资源、弹窗等界面状态。
- `taskStore.ts` 是任务的外部 store：
  - `initTaskStore()` 引用计数订阅 `task:update` / `task:remove`，首次挂载时加载任务列表；组件卸载时释放。
  - 加载期间通过 `pendingOps` 记录事件日志，加载完成后按序回放，并只接受最新一次加载结果；`reloadInFlight` 仅在加载期间记录操作，避免长期下载导致事件队列无界增长。
  - `upsertTasks()` / `removeFinishedTasks()` 同时更新本地 store 并记录操作，用于下载后立即反馈。
  - `getTaskSummary()` / `useTaskSummary()` 基于 `useSyncExternalStore` 派生 `{ activeTasks, recentDownloads, downloadedKeys }`，在摘要不变时返回同一对象，避免每个进度事件都触发根组件重渲染。
- `TasksView` 使用 `useTasks()` 订阅完整任务列表；`LiveView` 与 `GlobalSearch` 各自按需读取任务数据。
- 视图与弹窗均静态导入（不在运行时做懒加载分包），以保持首屏与离线可用性。

## 6. 本地持久化

`paths.ts` 统一解析用户数据目录：打包后为 `%APPDATA%\omnifetch`，开发模式为 `%APPDATA%\omnifetch-dev`，避免与已安装版本争用单实例锁与任务文件。

| 文件 / 目录 | 说明 |
| --- | --- |
| `settings.json` | 设置；写入采用串行写链 + 临时文件原子替换 |
| `tasks.json` | 任务队列与下载历史 |
| `analyze-history.json` | 解析记录（最近 40 条） |
| `live-rooms.json` | 直播监控房间 |
| `plugins.json` / `plugins/` | 技能启用状态与技能目录 |
| `Persist/omni` | 内置浏览器分区会话 / Cookie（具体分区名见 `util/constants.ts`） |
| `core-update/` | 在线更新的 yt-dlp.exe、version.json、恢复标记 |
| `runtime/` | Deno 组件（deno.exe、deno.json） |
| `update-cache.json` | 应用更新检查缓存 |
| `backup-before-update/` | 更新前备份 settings / tasks / plugins / live-rooms |
| `tmp/` | 下载临时目录（位于用户数据目录下） |

默认下载目录为用户「下载」目录下的 `OmniFetch`；旧版本默认目录会在升级时迁移。

## 7. 内置组件与运行时

### 7.1 二进制路径

`resources/bin/ffmpeg.exe` 与 `resources/bin/yt-dlp.exe` 随安装包以 `extraResources` 放到安装目录 `resources\bin`（应用内通过 `resolveBin()` 相对当前运行路径查找）。开发模式下直接读取仓库 `resources/bin`。

- **ffmpeg**：分片合并、音视频封装、媒体探测（使用 ffmpeg 自身读取视频宽高，不再附带 ffprobe）、转码、去水印、封面写入。找不到 ffmpeg 时 HLS / DASH 合并会退化并提示。
- **yt-dlp**：站点探测与下载；支持在线更新。
- **Deno**：YouTube 验证脚本的 JS 运行时。首次需要时从 GitHub 下载并校验 SHA-256，存放到用户数据目录 `runtime/`。

### 7.2 yt-dlp 在线更新（coreUpdater）

- 只从 GitHub 官方 `yt-dlp/yt-dlp` Releases 获取，校验资产名称与 SHA-256 后写入 `core-update/yt-dlp.exe`。
- 更新完成后立即生效；激活的覆盖版本优先于安装目录内置版本。
- 支持稳定版 / 预览版通道、启动检查、自动下载、检查结果缓存与下载互斥。
- 「恢复内置版本」会清理覆盖文件，并在下次启动前完成切换。

### 7.3 应用更新（updater）

- 版本主来源：GitHub Releases API `latest`（`cookiesky01/OminiFetch`），忽略 draft / prerelease；资产必须是 `OmniFetch-<version>-Setup.exe`，资产版本必须与 tag 一致且 `size ≥ 1 MB`，有 `digest` 时作为 SHA-256 校验值。
- 补充/备用来源：环境变量 `OMNI_UPDATE_URL`、`omnifetch.cookiesky.cn`、GitHub Pages、jsDelivr（cdn / fastly）、GitHub Raw、`cookiesky.cn` 的 `update.json`（并发、每源 8 秒；GitHub 成功时最多等 1.5 秒）。同版本时合并清单的 `sha256` / `extractCode` / `notes` / `force` 与镜像，其中 `sha256` 仅在 Release 资产没有 digest 时补充；清单版本更高时使用清单。
- 只接受 HTTPS。下载主进程只使用最近一次 `update:check` 记录的受信任更新信息（忽略渲染进程传来的 sha256 / mirrors / localPath）；GitHub 资产限定本仓库路径，update.json 的域名必须在可信主机白名单中或由清单声明。
- 清单可选字段：`version`、`notes`、`releaseDate`、`url`、`extractCode`、`installer`、`sha256`、`force`、`mirror`、`mirrors`。
- 校验安装包大小下限（1 MB）与 SHA-256（Release digest 优先，清单只补缺失值）；本地安装包必须在文件名之外通过可信 SHA-256 校验才能复用，否则只能重新下载；支持镜像顺序回退、本地安装包复用与百度网盘兜底。
- 版本比较与 Release 解析逻辑位于 `src/main/util/updateCheck.ts`，由单元测试覆盖。
- 更新安装前备份关键配置文件；安装使用 NSIS 静默参数覆盖安装，不触碰用户数据目录。

### 7.4 内置浏览器与预览代理

- 内置浏览器使用独立 Electron 分区会话（`Util:PARTITION`）保存登录态，隐藏窗口加载页面并通过 `webRequest` / DOM 扫描捕获媒体资源。
- 预览服务（`previewServer.ts`）在本地启动 HTTP 代理，为 HLS 播放重写播放列表、转发分片与请求头，解决 CORS / Referer 限制。
- 渲染层用 hls.js 播放 HLS，其他媒体直接通过本地代理地址访问。

## 8. 安全与边界

- 主窗口 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: false`；渲染层只能通过预加载暴露的 `api` 访问主进程能力。
- 外链仅允许 `http(s)` 并通过 `shell.openExternal` 打开；窗口内导航被阻止。
- 技能以主进程权限运行，`vm` 隔离不等于安全沙箱，只应安装可信技能。
- 下载目录、种子内路径均做规范化与目录穿越校验。
- 不含 DRM 对抗或付费墙绕过；站点访问控制需用户自行完成验证 / 登录。
- GPL-3.0-only 许可；第三方组件许可见 [THIRD-PARTY.md](THIRD-PARTY.md)。

## 9. 构建与测试

### 9.1 开发与构建

`package.json` 脚本：

```bash
npm run dev        # electron-vite dev
npm run build      # electron-vite build（生成 out/）
npm run typecheck  # 主进程 + 渲染层 tsc --noEmit
npm run dist       # electron-vite build && electron-builder --win nsis
npm run pack       # electron-vite build && electron-builder --win --dir
npm test           # 先编译测试，再执行 node --test tests/*.test.mjs
```

### 9.2 打包配置要点

`electron-builder.yml`：

- `appId: com.omnifetch.desktop`，`productName: OmniFetch`，输出到 `release/`。
- 打包文件：`out/**/*`、`package.json`，排除 source map；`asar: true`。
- 原生模块 `node-datachannel`、`utp-native`、`bufferutil`、`utf-8-validate` 解包（`asarUnpack`）。
- 只保留 `zh-CN`、`en-US` 两种 Electron 语言包。
- `extraResources`：`resources/bin` → `bin`，`LICENSE`、`resources/icon.png`。
- NSIS：非一键安装、允许选择目录、创建桌面 / 开始菜单快捷方式、中文安装界面、安装后运行、不删除用户数据。
- 安装包文件名：`OmniFetch-${version}-Setup.exe`。

### 9.3 测试

`tests/` 使用 Node 原生测试运行器，覆盖：

- URL 提取与清洗（含换行网盘链接、提取码关联）
- 资源类型分类
- M3U8 解析（主清单、分离音轨、BYTERANGE、加密标记）
- 字幕转换（B 站 JSON / YouTube json3 / VTT）
- 网盘链接识别与登录探测
- 登录规则（哪些站点需要二次确认）
- 令牌桶限速与并发时间线
- 限流退避与并发自适应
- 代理规则解析
- 斗鱼签名与直播间号解析
- 站点自适应逻辑

当前基线为 77 项测试全部通过。

## 10. 关键设计决策

- **内置 ffmpeg / yt-dlp**：保证安装后开箱即用，不依赖系统环境；因此安装包体积主要由 Electron 运行时与媒体工具构成。
- **yt-dlp 独立更新**：站点改版频繁，将 yt-dlp 作为可在线更新的内核，避免每次都要发布新安装包。
- **不做视图懒加载**：界面切换保持即时，视图与依赖静态打包。
- **任务外部 store + 摘要订阅**：把高频任务进度事件从根组件状态中拆出，避免整个应用每个进度事件都重渲染。
- **流式解析 + runId 隔离**：长解析尽快显示结果，同时防止取消 / 新解析 / 历史恢复之间的竞态。
- **GitHub Release 为主、JSON 清单补充的更新系统**：版本与安装包直接来自 GitHub Releases，无需额外后端；`update.json` 提供镜像、强制更新与离线兜底。

更细的发布与清单维护步骤见 [RELEASING.md](RELEASING.md)。
