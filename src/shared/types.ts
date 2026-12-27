// 共享类型定义：主进程 / 预加载 / 渲染进程共用

import type { NetdiskItemRef } from './netdisk'

export type Kind =
  | 'video'
  | 'audio'
  | 'image'
  | 'document'
  | 'code'
  | 'archive'
  | 'netdisk'
  | 'subtitle'
  | 'other'

export type EngineKind = 'http' | 'hls' | 'dash' | 'ytdlp' | 'page' | 'baidu' | 'netdisk' | 'merge' | 'danmaku' | 'torrent'

export interface Variant {
  id: string
  label: string
  url: string
  /** 同一清晰度的其他候选 CDN 直链（可选） */
  candidateUrls?: string[]
  ext?: string
  size?: number
  width?: number
  height?: number
  bandwidth?: number
  codec?: string
  note?: string
  /** yt-dlp 使用的 format selector */
  formatId?: string
  /** HLS 主清单里分离的音频轨（EXT-X-MEDIA）播放列表地址 */
  audioUrl?: string
}

export interface ResourceItem {
  id: string
  url: string
  kind: Kind
  title: string
  ext: string
  size?: number
  contentType?: string
  width?: number
  height?: number
  duration?: number
  site: string
  /** 作者 / UP 主 / 频道名（自动分文件夹用） */
  author?: string
  pageUrl?: string
  headers?: Record<string, string>
  engine: EngineKind
  variants?: Variant[]
  selectedVariantId?: string
  encrypted?: boolean
  source: 'direct' | 'page' | 'sniff' | 'ytdlp'
  downloadable: boolean
  note?: string
  thumbnail?: string
  /** 用户选择的输出格式（见 convertFormats，视频选音频格式即分离音轨），未设置表示原始格式 */
  format?: string
  /** 去水印区域（相对比例 0-1） */
  watermark?: { x: number; y: number; w: number; h: number }
  /** 只下载片段（秒），仅 yt-dlp 资源支持 */
  clip?: { start: number; end: number }
  /** 百度网盘文件（engine=baidu 时使用；旧任务兼容） */
  baidu?: { fid: string; filename: string; pwd?: string; shareUrl: string }
  /** 网盘资源文件（engine=netdisk 时使用，支持百度/夸克/123/Mega） */
  netdisk?: NetdiskItemRef
  /** 自动合并音轨（engine=merge 时使用：url 是视频直链，audioUrl 是音频直链） */
  audioUrl?: string
  /** 直播流（持续录制，可暂停） */
  live?: boolean
  /** 磁力 / BT 种子里的文件 */
  torrent?: { source: string; fileIndex: number; path: string; name: string }
  /** B 站视频元数据（弹幕版烧录用） */
  bilibili?: { cid: string; url: string }
  /** 下载完成后把弹幕烧进视频 */
  burnDanmaku?: boolean
  /** 关联的直播监控房间 */
  liveRoomId?: string
}

export interface LiveQuality {
  id: string
  label: string
}

export interface AnalyzeOptions {
  deepSniff: boolean
  useYtdlp: boolean
  liveQuality?: string
  /** 渲染层生成的解析 ID：请求还没返回时也能精确取消本次解析 */
  runId?: string
}

export interface AnalyzeProgress {
  url: string
  stage: string
  index: number
  total: number
}

export interface AnalyzeResult {
  url: string
  originalUrl?: string
  pageTitle?: string
  items: ResourceItem[]
  warnings: string[]
  elapsed: number
}

/** 解析记录：一次解析的入参、选项与结果快照（用于历史页恢复结果，不必重新联网） */
export interface AnalyzeHistoryEntry {
  id: string
  createdAt: number
  urls: string[]
  options: AnalyzeOptions
  results: AnalyzeResult[]
  itemCount: number
}

export interface DownloadStats {
  total: number
  active: number
  queued: number
  completed: number
  failed: number
}

export type TaskStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'merging'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface DownloadTask {
  id: string
  itemId: string
  url: string
  kind: Kind
  title: string
  ext: string
  savePath: string
  engine: EngineKind
  status: TaskStatus
  totalBytes: number
  receivedBytes: number
  speed: number
  eta: number
  progress: number
  stage?: string
  error?: string
  createdAt: number
  finishedAt?: number
  source?: string
  /** 来源站点名（如 哔哩哔哩 / 抖音 / 快手），用于任务分类与搜索 */
  site?: string
  live?: boolean
  liveRoomId?: string
}

/** 下载失败且判断需要重新登录时，主进程推送给渲染层以便直接弹出登录窗口 */
export interface TaskLoginRequired {
  taskId: string
  title: string
  label: string
  reason: string
  /** 123 云盘等使用应用内扫码登录 */
  provider?: 'pan123'
  /** 内置浏览器登录地址 */
  loginUrl?: string
}

export interface Settings {
  downloadDir: string
  maxConcurrent: number
  connections: number
  speedLimitKbps: number
  theme: 'light' | 'dark' | 'system'
  deepSniff: boolean
  useYtdlp: boolean
  openFolderAfter: boolean
  /** 关闭窗口时隐藏到系统托盘，不退出程序 */
  closeToTray: boolean
  proxy: string
  /** 允许预览本机/局域网地址（NAS、内网服务器）；默认关闭，开启后预览代理可访问内网 */
  allowPrivatePreview: boolean
  /** 解析结果中文件类型的显示优先级（从高到低） */
  kindPriority: Kind[]
  /** 监听剪贴板中的链接（高级选项） */
  clipboardWatch: boolean
  /** 新链接提醒方式：system=右下角通知，inapp=应用内提示条 */
  clipboardNotifyStyle: 'system' | 'inapp'
  /** 监听哪些类型的链接：video/audio/image/document/archive/code/baidu/page */
  clipboardTypes: string[]
  /** 自定义链接正则（每行一个），命中后也会监听 */
  clipboardPatterns: string[]
  /** 链接白名单（域名或包含匹配），默认全民K歌 / B站 / 网易云 */
  clipboardWhitelist: string[]
  /** 下载全部完成时弹系统通知 */
  notifyOnComplete: boolean
  /** 一批任务全部完成时播放提示音 */
  playSoundOnComplete: boolean
  /** 启动时检查软件新版本 */
  checkUpdateOnStart: boolean
  /** 解析内核更新通道：稳定版 / 预览版 */
  coreChannel: 'stable' | 'nightly'
  /** 启动时检查解析内核新版本 */
  coreAutoCheck: boolean
  /** 发现内核新版本时自动下载（重启生效） */
  coreAutoDownload: boolean
  /** 直播开播检查间隔（秒），默认 30，范围 15-300 */
  liveCheckIntervalSec: number
  /** 下载目录下自动分文件夹：不分类 / 按平台 / 按平台+作者 */
  autoFolder: 'none' | 'platform' | 'author'
  /** 全局搜索快捷键（如 Ctrl+K、Ctrl+Shift+F） */
  searchShortcut: string
  /** 全局「解析剪贴板」快捷键（如 Ctrl+Alt+D，留空关闭） */
  parseShortcut: string
  /** 解析 B 站视频时同时列出弹幕（下载为 ASS） */
  bilibiliDanmaku: boolean
  /** 内部配置迁移版本，不在设置页展示 */
  settingsVersion?: number
  /** 视频下载完成后把封面写入文件（资源管理器缩略图可见） */
  writeCover: boolean
  /** 首页称呼（可为空） */
  nickname: string
  /** 头像 data URL（本地保存，可为空） */
  avatar: string
}

export type SettingsScope = 'download' | 'parse' | 'appearance' | 'priority' | 'advanced' | 'all'

/** 全局「解析剪贴板」快捷键的实际注册状态 */
export interface HotkeyStatus {
  /** 设置里保存的组合 */
  shortcut: string
  /** 转换后的 Electron accelerator */
  accelerator: string
  /** 设置里的组合是否已经成功注册 */
  registered: boolean
  /** 当前实际生效的组合（注册失败时可能是旧快捷键） */
  active: string
  error?: string
}

export interface CoreUpdateInfo {
  current: string
  latest: string
  hasUpdate: boolean
  channel: 'stable' | 'nightly'
  pending?: string
  downloadUrl?: string
  sha256?: string
  notes?: string
  checkFailed?: boolean
  activeOverride: boolean
}

export interface EngineStatus {
  ffmpeg: boolean
  ytdlp: boolean
  ffmpegPath: string
  ytdlpPath: string
  ffmpegVersion?: string
  ytdlpVersion?: string
}

export interface LiveRoom {
  id: string
  platform: 'douyin' | 'bilibili' | 'douyu' | 'xiaohongshu' | 'kuaishou'
  roomId: string
  url: string
  title?: string
  autoDownload: boolean
  format?: string
  quality?: string
  qualities?: LiveQuality[]
  live: boolean
  lastChecked?: number
  lastError?: string
}

export interface PluginInfo {
  id: string
  name: string
  version: string
  description?: string
  author?: string
  match: string
  enabled: boolean
  dir: string
  official?: boolean
}

export interface MediaSessionInfo {
  app: string
  title: string
  artist?: string
  status: string
  url?: string
}

export interface UpdateInfo {
  current: string
  latest: string
  hasUpdate: boolean
  url: string
  notes?: string
  releaseDate?: string
  extractCode?: string
  source?: string
  checkFailed?: boolean
  installer?: string
  force?: boolean
  mirror?: string
  mirrors?: string[]
  /** 安装包 SHA-256（GitHub Release digest 或 update.json 提供） */
  sha256?: string
  cached?: boolean
  localPath?: string
}

export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
  platform: string
  userData: string
}

export type PreviewType = 'image' | 'video' | 'hls' | 'audio' | 'text' | 'pdf' | 'unsupported'

export interface PreviewInfo {
  type: PreviewType
  src?: string
  text?: string
  ext?: string
  title: string
  note?: string
  externalUrl?: string
  downloadUrl?: string
}

export interface SniffCapture {
  url: string
  contentType: string
  resourceType: string
  status: number
  size?: number
  /** 命中该请求时页面发送的 Referer/Origin/UA，部分 CDN 防盗链需要原样回放 */
  headers?: Record<string, string>
  /** Content-Disposition 里的原始文件名，嗅探到的直链常常没有可读路径 */
  filename?: string
}

export interface SniffOutcome {
  pageUrl: string
  pageTitle: string
  captures: SniffCapture[]
  domUrls: string[]
  warnings: string[]
}
