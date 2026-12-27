import type {
  AnalyzeHistoryEntry,
  AnalyzeOptions,
  AnalyzeProgress,
  AnalyzeResult,
  AppInfo,
  CoreUpdateInfo,
  DownloadTask,
  EngineStatus,
  HotkeyStatus,
  Kind,
  LiveRoom,
  MediaSessionInfo,
  PluginInfo,
  PreviewInfo,
  ResourceItem,
  Settings,
  SettingsScope,
  TaskLoginRequired,
  UpdateInfo
} from '../../shared/types'
import type { NetdiskLoginPoll, NetdiskLoginQr, NetdiskLoginState } from '../../shared/netdisk'
import type { ConvertMode } from '../../shared/convertFormats'

export interface OmniApi {
  appInfo: () => Promise<AppInfo>
  settings: {
    get: () => Promise<Settings>
    save: (patch: Partial<Settings>) => Promise<Settings>
  reset: (scope: SettingsScope) => Promise<Settings>
    defaultDir: () => Promise<string>
  }
  hotkeyStatus: () => Promise<HotkeyStatus>
  exportBackup: () => Promise<{ ok: boolean; canceled?: boolean; path?: string; liveRooms?: number; history?: number; tasks?: number; plugins?: number }>
  importBackup: () => Promise<{
    ok: boolean
    canceled?: boolean
    settings?: Settings
    liveRooms?: LiveRoom[]
    roomCount?: number
    historyCount?: number
    taskCount?: number
    pluginCount?: number
    warnings?: string[]
  }>
  history: {
    list: () => Promise<AnalyzeHistoryEntry[]>
    add: (payload: Pick<AnalyzeHistoryEntry, 'urls' | 'options' | 'results'>) => Promise<AnalyzeHistoryEntry | null>
    remove: (id: string) => Promise<AnalyzeHistoryEntry[]>
    clear: () => Promise<AnalyzeHistoryEntry[]>
  }
  engines: () => Promise<EngineStatus>
  checkUpdate: (force?: boolean) => Promise<UpdateInfo>
  quit: () => Promise<void>
  installUpdate: (installerPath: string, immediate?: boolean) => Promise<{ ok: boolean; error?: string; staged?: boolean; immediate?: boolean }>
  downloadUpdate: (info: UpdateInfo) => Promise<{ ok: boolean; path?: string; size?: number; error?: string; reused?: boolean }>
  resolveUpdate: (info: UpdateInfo) => Promise<{ ok: boolean; dlink?: string; filename?: string; size?: number; error?: string }>
  onUpdateProgress: (cb: (p: { received: number; total: number; percent: number }) => void) => () => void
  coreStatus: () => Promise<{ current: string; bundled: string; dir: string; activeOverride: boolean; pending?: string }>
  coreCheck: (channel?: 'stable' | 'nightly', force?: boolean) => Promise<CoreUpdateInfo>
  coreDownload: (info: CoreUpdateInfo) => Promise<{ ok: boolean; version?: string; error?: string; alreadyUpToDate?: boolean }>
  coreReset: () => Promise<{ ok: boolean }>
  denoStatus: () => Promise<{ installed: boolean; version?: string; path?: string }>
  installDeno: () => Promise<{ ok: boolean; version?: string; error?: string }>
  onDenoProgress: (cb: (p: { percent: number }) => void) => () => void
  onCoreProgress: (cb: (p: { received: number; total: number; percent: number }) => void) => () => void
  nowPlaying: () => Promise<MediaSessionInfo[]>
  pickConvertFiles: () => Promise<string[]>
  convertFiles: (files: string[], format: string, outDir: string, sameAsInput?: boolean, mode?: ConvertMode) => Promise<{ outputs: string[]; errors: string[] }>
  pluginsList: () => Promise<PluginInfo[]>
  installPlugin: () => Promise<{ ok: boolean; error?: string; plugin?: PluginInfo }>
  openPluginDir: () => Promise<string>
  togglePlugin: (id: string, enabled: boolean) => Promise<PluginInfo[]>
  revealPlugin: (id: string) => Promise<string>
  restoreOfficialSkills: () => Promise<PluginInfo[]>
  uninstallPlugin: (id: string) => Promise<PluginInfo[]>
  onClipboardDetected: (cb: (url: string) => void) => () => void
  onClipboardImport: (cb: (url: string) => void) => () => void
  onClipboardDetectedMulti: (cb: (urls: string[]) => void) => () => void
  onClipboardImportMulti: (cb: (urls: string[]) => void) => () => void
  liveRooms: () => Promise<LiveRoom[]>
  addLiveRoom: (platform: LiveRoom['platform'], input: string) => Promise<LiveRoom[]>
  removeLiveRoom: (id: string) => Promise<LiveRoom[]>
  toggleLiveRoom: (id: string, auto: boolean) => Promise<LiveRoom[]>
  setLiveRoomFormat: (id: string, format: string) => Promise<LiveRoom[]>
  setLiveRoomQuality: (id: string, quality: string) => Promise<LiveRoom[]>
  checkLiveRoom: (id: string) => Promise<LiveRoom[]>
  onLiveUpdate: (cb: (rooms: LiveRoom[]) => void) => () => void
  onLiveAuto: (cb: (payload: { room: LiveRoom; task?: unknown; error?: string }) => void) => () => void
  analyze: (urls: string[], options?: Partial<AnalyzeOptions>) => Promise<AnalyzeResult[]>
  cancelAnalyze: (runId?: string) => Promise<boolean>
  onAnalyzeProgress: (cb: (p: AnalyzeProgress) => void) => () => void
  onAnalyzeResult: (cb: (p: { runId: string; result: AnalyzeResult }) => void) => () => void
  onHotkeyParse: (cb: (urls: string[]) => void) => () => void
  sniffLogin: (url: string) => Promise<boolean>
  netdiskLoginStart: () => Promise<NetdiskLoginQr>
  netdiskLoginPoll: (uniId: string) => Promise<NetdiskLoginPoll>
  netdiskLoginState: () => Promise<NetdiskLoginState>
  netdiskLogout: () => Promise<NetdiskLoginState>
  preview: (item: ResourceItem) => Promise<PreviewInfo>
  tasks: () => Promise<DownloadTask[]>
  taskStats: () => Promise<{ total: number; active: number; queued: number; completed: number; failed: number }>
  onTaskUpdate: (cb: (task: DownloadTask) => void) => () => void
  onTaskRemove: (cb: (id: string) => void) => () => void
  onTaskLoginRequired: (cb: (payload: TaskLoginRequired) => void) => () => void
  download: {
    add: (items: ResourceItem[], dir?: string) => Promise<DownloadTask[]>
    pause: (id: string) => Promise<DownloadTask | undefined>
    resume: (id: string) => Promise<DownloadTask | undefined>
    cancel: (id: string) => Promise<DownloadTask | undefined>
    stop: (id: string) => Promise<DownloadTask | undefined>
    remove: (id: string) => Promise<DownloadTask | undefined>
    clearFinished: () => Promise<void>
  }
  pickDir: () => Promise<string | null>
  pickTextFile: () => Promise<string>
  openPath: (target: string) => Promise<string>
  copyText: (text: string) => Promise<boolean>
  loginSites: () => Promise<Array<{ host: string; label: string }>>
  getPathForFile: (file: File) => string
  reveal: (target: string) => Promise<void>
  openExternal: (url: string) => Promise<boolean>
  fileExists: (target: string) => Promise<boolean>
}

declare global {
  interface Window {
    omni?: OmniApi
  }
}

const isElectron = typeof window !== 'undefined' && !!window.omni
export const api: OmniApi = (isElectron ? window.omni! : undefined) ?? createMockApi()
export const runningInElectron = isElectron

// ---------- 浏览器预览用 Mock（仅用于界面调试，不参与打包逻辑） ----------
function createMockApi(): OmniApi {
  const listeners: Array<(p: AnalyzeProgress) => void> = []
  const taskListeners: Array<(t: DownloadTask) => void> = []
  const demoBase = Date.now()
  const tasks: DownloadTask[] = [
    {
      id: 'demo-1',
      itemId: 'd1',
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      kind: 'video',
      title: '【4K】山海之间 · 示例视频',
      ext: 'mp4',
      savePath: 'C:\\Users\\demo\\Downloads\\OmniFetch\\山海之间.mp4',
      engine: 'ytdlp',
      status: 'completed',
      totalBytes: 486_000_000,
      receivedBytes: 486_000_000,
      speed: 0,
      eta: 0,
      progress: 1,
      stage: '已完成',
      createdAt: demoBase - 3_600_000,
      finishedAt: demoBase - 3_400_000,
      source: 'ytdlp',
      site: '哔哩哔哩'
    },
    {
      id: 'demo-2',
      itemId: 'd2',
      url: 'https://music.163.com/song?id=123456',
      kind: 'audio',
      title: '夜航 · 无损音轨',
      ext: 'flac',
      savePath: 'C:\\Users\\demo\\Downloads\\OmniFetch\\夜航.flac',
      engine: 'http',
      status: 'downloading',
      totalBytes: 68_000_000,
      receivedBytes: 24_000_000,
      speed: 6_800_000,
      eta: 7,
      progress: 0.35,
      stage: '下载中',
      createdAt: demoBase - 120_000,
      source: 'sniff',
      site: '网易云音乐'
    },
    {
      id: 'demo-3',
      itemId: 'd3',
      url: 'https://www.xiaohongshu.com/explore/123',
      kind: 'image',
      title: '旅行随手拍 · 图文笔记原图',
      ext: 'jpg',
      savePath: 'C:\\Users\\demo\\Downloads\\OmniFetch\\旅行随手拍.jpg',
      engine: 'http',
      status: 'paused',
      totalBytes: 8_400_000,
      receivedBytes: 3_100_000,
      speed: 0,
      eta: 0,
      progress: 0.37,
      stage: '已暂停',
      createdAt: demoBase - 900_000,
      source: 'sniff',
      site: '小红书'
    },
    {
      id: 'demo-4',
      itemId: 'd4',
      url: 'https://example.com/guide.pdf',
      kind: 'document',
      title: '使用指南 2026',
      ext: 'pdf',
      savePath: 'C:\\Users\\demo\\Downloads\\OmniFetch\\使用指南 2026.pdf',
      engine: 'http',
      status: 'queued',
      totalBytes: 12_000_000,
      receivedBytes: 0,
      speed: 0,
      eta: 0,
      progress: 0,
      stage: '等待中',
      createdAt: demoBase - 30_000,
      source: 'direct',
      site: '直链'
    },
    {
      id: 'demo-5',
      itemId: 'd5',
      url: 'https://github.com/example/release.zip',
      kind: 'archive',
      title: 'release-v3.2.0.zip',
      ext: 'zip',
      savePath: 'C:\\Users\\demo\\Downloads\\OmniFetch\\release-v3.2.0.zip',
      engine: 'http',
      status: 'failed',
      totalBytes: 96_000_000,
      receivedBytes: 41_000_000,
      speed: 0,
      eta: 0,
      progress: 0.43,
      stage: '失败',
      error: '连接超时',
      createdAt: demoBase - 7_200_000,
      finishedAt: demoBase - 7_100_000,
      source: 'direct',
      site: 'GitHub'
    }
  ]
  let mockPlugins: PluginInfo[] = [
    {
      id: 'douyin-official',
      name: '抖音官方解析',
      version: '1.0.0',
      description: '免登录解析抖音视频、图文与实况，支持多清晰度',
      author: 'cookiesky',
      match: 'douyin\\.com|iesdouyin\\.com',
      enabled: true,
      dir: 'C:////Users////demo////AppData////Roaming////omnifetch////plugins////douyin-official',
      official: true
    },
    {
      id: 'xhs-gallery',
      name: '小红书图文增强',
      version: '0.3.1',
      description: '解析小红书图文笔记原图与实况，支持 xhslink 短链',
      author: 'community',
      match: 'xiaohongshu\\.com|xhslink\\.com',
      enabled: false,
      dir: 'C:////Users////demo////AppData////Roaming////omnifetch////plugins////xhs-gallery'
    }
  ]

  let demoRooms: LiveRoom[] = [
    {
      id: 'room-1',
      platform: 'douyin',
      roomId: '123456789',
      url: 'https://live.douyin.com/123456789',
      title: '抖音示例主播 · 正在直播',
      autoDownload: true,
      format: 'mp4',
      quality: '',
      qualities: [
        { id: 'FULL_HD1', label: '原画 1080P' },
        { id: 'HD1', label: '高清 720P' }
      ],
      live: true,
      lastChecked: demoBase - 60_000
    },
    {
      id: 'room-2',
      platform: 'bilibili',
      roomId: '21452505',
      url: 'https://live.bilibili.com/21452505',
      title: 'B站示例直播间 · 未开播',
      autoDownload: false,
      format: 'mkv',
      live: false,
      lastChecked: demoBase - 120_000
    },
    {
      id: 'room-3',
      platform: 'xiaohongshu',
      roomId: 'xh-1024',
      url: 'https://www.xiaohongshu.com/live/1024',
      title: '小红书直播示例',
      autoDownload: true,
      format: 'mp4',
      live: true,
      lastChecked: demoBase - 45_000
    },
    {
      id: 'room-4',
      platform: 'douyu',
      roomId: '99999',
      url: 'https://www.douyu.com/99999',
      title: '斗鱼示例房间',
      autoDownload: false,
      format: 'mp4',
      live: false,
      lastChecked: demoBase - 90_000
    }
  ]

  let settings: Settings = {
    downloadDir: 'C:\\Users\\demo\\Downloads\\OmniFetch',
    maxConcurrent: 3,
    connections: 16,
    speedLimitKbps: 0,
    theme: 'system',
    deepSniff: true,
    useYtdlp: true,
    openFolderAfter: false,
    closeToTray: true,
    proxy: '',
    allowPrivatePreview: false,
    kindPriority: ['video', 'audio', 'image', 'document', 'code', 'archive', 'subtitle', 'other'],
    clipboardWatch: true,
    clipboardNotifyStyle: 'system',
    clipboardTypes: ['video', 'audio', 'image', 'document', 'code', 'archive', 'netdisk', 'page'],
    clipboardPatterns: [],
    clipboardWhitelist: ['kg.qq.com', 'bilibili.com', 'music.163.com'],
    notifyOnComplete: true,
    playSoundOnComplete: true,
    checkUpdateOnStart: true,
    coreChannel: 'stable',
    coreAutoCheck: true,
    coreAutoDownload: true,
    liveCheckIntervalSec: 30,
    autoFolder: 'none',
    searchShortcut: 'Ctrl+K',
    parseShortcut: 'Ctrl+Alt+D',
    bilibiliDanmaku: true,
    writeCover: true,
    nickname: '',
    avatar: '',
    settingsVersion: 2
  }

  const demoItems = (): ResourceItem[] => {
    const base: Array<Partial<ResourceItem> & { title: string; kind: Kind; url: string; ext: string }> = [
      {
        title: '【4K】城市夜景延时摄影 · 2026 年合集',
        kind: 'video',
        url: 'https://cdn.example.com/video/city-night-4k.m3u8',
        ext: 'mp4',
        size: 1_284_000_000,
        duration: 1864,
        engine: 'hls',
        source: 'sniff',
        site: 'bilibili.com',
        variants: [
          { id: 'v1', label: '2160p', url: 'https://cdn.example.com/4k.m3u8', height: 2160, bandwidth: 12_000_000, ext: 'mp4' },
          { id: 'v2', label: '1080p', url: 'https://cdn.example.com/1080.m3u8', height: 1080, bandwidth: 5_000_000, ext: 'mp4' },
          { id: 'v3', label: '720p', url: 'https://cdn.example.com/720.m3u8', height: 720, bandwidth: 2_500_000, ext: 'mp4' }
        ],
        selectedVariantId: 'v1',
        note: 'HLS · 2160p',
        thumbnail: ''
      },
      {
        title: 'Lo-Fi 专注学习歌单 · 3 小时无损',
        kind: 'audio',
        url: 'https://cdn.example.com/audio/lofi-3h.flac',
        ext: 'flac',
        size: 428_000_000,
        duration: 10_800,
        engine: 'http',
        source: 'page',
        site: 'music.163.com'
      },
      {
        title: '产品官网主视觉 · hero-banner-2x.png',
        kind: 'image',
        url: 'https://cdn.example.com/img/hero-banner-2x.png',
        ext: 'png',
        size: 3_842_000,
        engine: 'http',
        source: 'page',
        site: 'example.com'
      },
      {
        title: '2026 年度产品白皮书.pdf',
        kind: 'document',
        url: 'https://cdn.example.com/docs/whitepaper-2026.pdf',
        ext: 'pdf',
        size: 12_400_000,
        engine: 'http',
        source: 'page',
        site: 'example.com'
      },
      {
        title: '素材包 · design-assets.zip',
        kind: 'archive',
        url: 'https://cdn.example.com/pack/design-assets.zip',
        ext: 'zip',
        size: 268_000_000,
        engine: 'http',
        source: 'page',
        site: 'example.com'
      },
      {
        title: '访谈实录 · 中英双语字幕',
        kind: 'subtitle',
        url: 'https://cdn.example.com/sub/interview.zh-CN.srt',
        ext: 'srt',
        size: 84_000,
        engine: 'http',
        source: 'page',
        site: 'example.com'
      },
      {
        title: 'DASH 直播回放 · 1080p60',
        kind: 'video',
        url: 'https://cdn.example.com/stream/manifest.mpd',
        ext: 'mp4',
        size: 940_000_000,
        duration: 4210,
        engine: 'dash',
        source: 'direct',
        site: 'example.com',
        variants: [
          { id: 'd1', label: '1080p', url: 'https://cdn.example.com/stream/manifest.mpd', height: 1080, bandwidth: 6_000_000, formatId: 'dash:0:0', ext: 'mp4' },
          { id: 'd2', label: '720p', url: 'https://cdn.example.com/stream/manifest.mpd', height: 720, bandwidth: 3_000_000, formatId: 'dash:1:0', ext: 'mp4' }
        ],
        selectedVariantId: 'd1',
        note: 'DASH'
      },
      {
        title: 'YouTube · 官方预告片（多语言音轨）',
        kind: 'video',
        url: 'https://www.youtube.com/watch?v=demo',
        ext: 'mp4',
        size: 186_000_000,
        duration: 142,
        engine: 'ytdlp',
        source: 'ytdlp',
        site: 'youtube.com',
        variants: [
          { id: 'y1', label: '2160p', url: 'https://www.youtube.com/watch?v=demo', height: 2160, formatId: '313+251', ext: 'mp4' },
          { id: 'y2', label: '1080p', url: 'https://www.youtube.com/watch?v=demo', height: 1080, formatId: '137+251', ext: 'mp4' },
          { id: 'y3', label: '720p', url: 'https://www.youtube.com/watch?v=demo', height: 720, formatId: '136+251', ext: 'mp4' }
        ],
        selectedVariantId: 'y2',
        note: 'Youtube · 02:22'
      }
    ]
    return base.map((item, index) => ({
      id: 'demo-' + index,
      url: item.url,
      kind: item.kind,
      title: item.title,
      ext: item.ext,
      size: item.size,
      duration: item.duration,
      site: item.site,
      engine: item.engine,
      source: item.source,
      variants: item.variants,
      selectedVariantId: item.selectedVariantId,
      note: item.note,
      headers: { Referer: 'https://' + item.site + '/' },
      downloadable: true
    })) as ResourceItem[]
  }

  return {
    appInfo: async () => ({
      version: '1.0.0',
      electron: '预览模式',
      chrome: '-',
      node: '-',
      platform: 'win32',
      userData: 'C:\\Users\\demo\\AppData\\Roaming\\OmniFetch'
    }),
    settings: {
      get: async () => settings,
      save: async (patch) => ((settings = { ...settings, ...patch }), settings),
      reset: async () => settings,
      defaultDir: async () => settings.downloadDir
    },
    exportBackup: async () => ({ ok: false, canceled: true }),
    hotkeyStatus: async () => ({ shortcut: 'Ctrl+Alt+D', accelerator: 'Control+Alt+D', registered: true, active: 'Control+Alt+D' }),
    importBackup: async () => ({ ok: false, canceled: true }),
    history: {
      list: async () => [],
      add: async () => null,
      remove: async () => [],
      clear: async () => []
    },
    engines: async () => ({
      ffmpeg: true,
      ytdlp: true,
      ffmpegPath: 'resources\\bin\\ffmpeg.exe',
      ytdlpPath: 'resources\\bin\\yt-dlp.exe',
      ffmpegVersion: 'N-92722',
      ytdlpVersion: '2026.10.27'
    }),
    analyze: async (urls) => {
      const items = demoItems()
      for (let i = 0; i < urls.length; i++) {
        listeners.forEach((cb) => cb({ url: urls[i], stage: '深度嗅探页面请求', index: i + 1, total: urls.length }))
        await new Promise((r) => setTimeout(r, 500))
      }
      return urls.map((url) => ({
        url,
        pageTitle: '演示页面 · OmniFetch',
        items: items.map((item, index) => ({ ...item, id: item.id + '-' + index })),
        warnings: [],
        elapsed: 1200
      }))
    },
    cancelAnalyze: async () => true,
    onAnalyzeProgress: (cb) => {
      listeners.push(cb)
      return () => {
        const i = listeners.indexOf(cb)
        if (i >= 0) listeners.splice(i, 1)
      }
    },
    onAnalyzeResult: () => () => undefined,
    onHotkeyParse: () => () => undefined,
    downloadUpdate: async () => ({ ok: false, error: '演示模式不支持下载更新' }),
    resolveUpdate: async () => ({ ok: false, error: '演示模式不支持解析更新' }),
    onUpdateProgress: () => () => undefined,
    coreStatus: async () => ({ current: '', bundled: '', dir: '', activeOverride: false }),
    coreCheck: async (channel = 'stable') => ({ current: '', latest: '', hasUpdate: false, channel, activeOverride: false, checkFailed: true, notes: '演示模式不支持检查内核更新' }),
    coreDownload: async () => ({ ok: false, error: '演示模式不支持下载内核' }),
    coreReset: async () => ({ ok: false }),
    denoStatus: async () => ({ installed: false }),
    installDeno: async () => ({ ok: false, error: '演示模式不支持下载运行时' }),
    onDenoProgress: () => () => undefined,
    onCoreProgress: () => () => undefined,
    nowPlaying: async () => [],
    pickConvertFiles: async () => [],
    convertFiles: async () => ({ outputs: [], errors: [] }),
    pluginsList: async () => mockPlugins,
    installPlugin: async () => ({ ok: false, error: '演示模式不支持安装技能，请在桌面端操作' }),
    openPluginDir: async () => '',
    togglePlugin: async (id, enabled) => {
      mockPlugins = mockPlugins.map((plugin) => (plugin.id === id ? { ...plugin, enabled } : plugin))
      return mockPlugins
    },
    revealPlugin: async () => '',
    restoreOfficialSkills: async () => {
      if (!mockPlugins.some((plugin) => plugin.id === 'douyin-official')) {
        mockPlugins = [
          {
            id: 'douyin-official',
            name: '抖音官方解析',
            version: '1.0.0',
            description: '免登录解析抖音视频、图文与实况，支持多清晰度',
            author: 'cookiesky',
            match: 'douyin\\.com|iesdouyin\\.com',
            enabled: true,
            dir: 'C:////Users////demo////AppData////Roaming////omnifetch////plugins////douyin-official',
            official: true
          },
          ...mockPlugins
        ]
      }
      return mockPlugins
    },
    uninstallPlugin: async (id) => {
      mockPlugins = mockPlugins.filter((plugin) => plugin.id !== id)
      return mockPlugins
    },
    onClipboardDetected: () => () => undefined,
    onClipboardImport: () => () => undefined,
    onClipboardDetectedMulti: () => () => undefined,
    onClipboardImportMulti: () => () => undefined,
    liveRooms: async () => demoRooms,
    addLiveRoom: async (platform, input) => {
      demoRooms = [
        {
          id: 'room-' + (demoRooms.length + 1),
          platform,
          roomId: input.replace(/^https?:\/\/[^/]+\//, '') || String(demoRooms.length + 1),
          url: /^https?:/i.test(input) ? input : 'https://live.douyin.com/' + input,
          title: '演示直播间 ' + (demoRooms.length + 1),
          autoDownload: true,
          format: 'mp4',
          live: false
        },
        ...demoRooms
      ]
      return demoRooms
    },
    removeLiveRoom: async (id) => {
      demoRooms = demoRooms.filter((room) => room.id !== id)
      return demoRooms
    },
    toggleLiveRoom: async (id, auto) => {
      demoRooms = demoRooms.map((room) => (room.id === id ? { ...room, autoDownload: auto } : room))
      return demoRooms
    },
    setLiveRoomFormat: async (id, format) => {
      demoRooms = demoRooms.map((room) => (room.id === id ? { ...room, format } : room))
      return demoRooms
    },
    setLiveRoomQuality: async (id, quality) => {
      demoRooms = demoRooms.map((room) => (room.id === id ? { ...room, quality } : room))
      return demoRooms
    },
    checkLiveRoom: async () => demoRooms,
    onLiveUpdate: () => () => undefined,
    onLiveAuto: () => () => undefined,
    quit: async () => undefined,
    installUpdate: async () => ({ ok: false, error: '演示模式不支持安装更新' }),
    checkUpdate: async () => ({
      current: '1.1.0',
      latest: '1.1.0',
      hasUpdate: false,
      url: 'https://pan.baidu.com/s/1kwmaVx1uF_gL2PbgaaHgLw?pwd=2026',
      notes: '演示模式',
      releaseDate: '2026-10-27'
    }),
    sniffLogin: async () => true,
    netdiskLoginStart: async () => ({
      provider: 'pan123',
      uniId: 'demo',
      qrImage:
        'data:image/svg+xml;charset=utf-8,' +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320"><rect width="320" height="320" fill="#fff"/><text x="160" y="165" font-family="sans-serif" font-size="16" text-anchor="middle">演示模式：扫码登录不可用</text></svg>'
        ),
      hint: '演示模式：请在桌面端扫码登录 123 云盘'
    }),
    netdiskLoginPoll: async () => ({ status: 'waiting' }),
    netdiskLoginState: async () => ({ provider: 'pan123', loggedIn: false }),
    netdiskLogout: async () => ({ provider: 'pan123', loggedIn: false }),
    preview: async (item) => {
      if (item.kind === 'image') {
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2563eb"/><stop offset="1" stop-color="#22d3ee"/></linearGradient></defs><rect width="960" height="540" fill="url(#g)"/><text x="480" y="285" font-family="sans-serif" font-size="34" fill="#fff" text-anchor="middle">图片预览（演示）</text></svg>'
        return { type: 'image', src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), title: item.title }
      }
      if (item.kind === 'video' && item.engine === 'hls') {
        return { type: 'unsupported', title: item.title, note: '演示模式：HLS 预览需在桌面端运行', externalUrl: item.url }
      }
      return { type: 'unsupported', title: item.title, note: '演示模式暂不支持该类型预览', externalUrl: item.url }
    },
    tasks: async () => tasks,
    taskStats: async () => ({
      total: tasks.length,
      active: tasks.filter((t) => t.status === 'downloading').length,
      queued: tasks.filter((t) => t.status === 'queued').length,
      completed: tasks.filter((t) => t.status === 'completed').length,
      failed: tasks.filter((t) => t.status === 'failed').length
    }),
    onTaskUpdate: (cb) => {
      taskListeners.push(cb)
      return () => {
        const i = taskListeners.indexOf(cb)
        if (i >= 0) taskListeners.splice(i, 1)
      }
    },
    onTaskRemove: () => () => undefined,
    onTaskLoginRequired: () => () => undefined,
    download: (() => {
      // mock 模式的计时器统一登记，暂停/取消/删除/清除时都要停掉，避免叠加泄漏
      const timers = new Map<string, ReturnType<typeof setInterval>>()
      const stopTimer = (id: string) => {
        const timer = timers.get(id)
        if (timer) {
          clearInterval(timer)
          timers.delete(id)
        }
      }
      const notify = (task: DownloadTask) => taskListeners.forEach((cb) => cb({ ...task }))
      const startTimer = (task: DownloadTask) => {
        stopTimer(task.id)
        const timer = setInterval(() => {
          if (task.status !== 'downloading') {
            stopTimer(task.id)
            return
          }
          task.receivedBytes = Math.min(task.totalBytes, task.receivedBytes + task.totalBytes * 0.03)
          task.progress = task.receivedBytes / task.totalBytes
          task.speed = 6_800_000
          task.eta = Math.round((task.totalBytes - task.receivedBytes) / task.speed)
          task.stage = '下载中'
          if (task.progress >= 1) {
            task.status = 'completed'
            task.stage = '已完成'
            task.speed = 0
            task.eta = 0
            stopTimer(task.id)
          }
          notify(task)
        }, 600)
        timers.set(task.id, timer)
      }
      const find = (id: string) => tasks.find((t) => t.id === id)
      return {
        add: async (items: ResourceItem[]) => {
          const created = items.map((item) => {
            const total = item.size ?? 120_000_000
            const task: DownloadTask = {
              id: 'task-' + Math.random().toString(36).slice(2),
              itemId: item.id,
              url: item.url,
              kind: item.kind,
              title: item.title,
              ext: item.ext,
              savePath: settings.downloadDir + '\\' + item.title + '.' + item.ext,
              engine: item.engine,
              status: 'queued',
              totalBytes: total,
              receivedBytes: 0,
              speed: 0,
              eta: 0,
              progress: 0,
              stage: '等待中',
              createdAt: Date.now(),
              source: item.source,
              site: item.site
            }
            tasks.unshift(task)
            notify(task)
            return task
          })
          created.forEach((task) => {
            setTimeout(() => {
              if (task.status !== 'queued') return
              task.status = 'downloading'
              task.stage = '下载中'
              startTimer(task)
              notify(task)
            }, 400)
          })
          return created
        },
        pause: async (id: string) => {
          const task = find(id)
          if (!task || (task.status !== 'downloading' && task.status !== 'queued')) return
          task.status = 'paused'
          task.stage = '已暂停'
          task.speed = 0
          stopTimer(id)
          notify(task)
          return task
        },
        resume: async (id: string) => {
          const task = find(id)
          if (!task || (task.status !== 'paused' && task.status !== 'failed')) return task
          task.status = 'downloading'
          task.stage = '下载中'
          startTimer(task)
          notify(task)
          return task
        },
        cancel: async (id: string) => {
          const task = find(id)
          if (!task) return
          task.status = 'cancelled'
          task.stage = '已取消'
          task.speed = 0
          stopTimer(id)
          notify(task)
          return task
        },
        stop: async (id: string) => {
          const task = find(id)
          if (!task) return task
          task.status = 'completed'
          task.stage = '已完成'
          task.speed = 0
          stopTimer(id)
          notify(task)
          return task
        },
        remove: async (id: string) => {
          stopTimer(id)
          const index = tasks.findIndex((t) => t.id === id)
          if (index < 0) return undefined
          return tasks.splice(index, 1)[0]
        },
        clearFinished: async () => {
          for (let i = tasks.length - 1; i >= 0; i -= 1) {
            const status = tasks[i].status
            if (status === 'completed' || status === 'failed' || status === 'cancelled') {
              stopTimer(tasks[i].id)
              tasks.splice(i, 1)
            }
          }
        }
      }
    })(),
    pickDir: async () => 'C:\\Users\\demo\\Downloads\\OmniFetch',
    pickTextFile: async () => 'https://www.bilibili.com/video/BV1xx411c7mD\nhttps://www.youtube.com/watch?v=demo',
    openPath: async () => '',
    // 浏览器预览用的兜底：没有真实 Cookie，不假装已登录
    loginSites: async () => [],
    copyText: async (text) => {
      try {
        await navigator.clipboard.writeText(text)
      } catch {
        /* ignore */
      }
      return true
    },
    getPathForFile: () => '',
    reveal: async () => undefined,
    openExternal: async () => true,
    fileExists: async () => true
  }
}
