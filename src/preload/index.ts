import { contextBridge, ipcRenderer, webUtils } from 'electron'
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
  LiveRoom,
  MediaSessionInfo,
  PluginInfo,
  PreviewInfo,
  ResourceItem,
  Settings,
  SettingsScope,
  TaskLoginRequired,
  UpdateInfo
} from '../shared/types'
import type { NetdiskLoginPoll, NetdiskLoginQr, NetdiskLoginState } from '../shared/netdisk'
import type { ConvertMode } from '../shared/convertFormats'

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

const api: OmniApi = {
  appInfo: () => ipcRenderer.invoke('app:info'),
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    save: (patch) => ipcRenderer.invoke('settings:save', patch),
    reset: (scope) => ipcRenderer.invoke('settings:reset', scope),
    defaultDir: () => ipcRenderer.invoke('settings:defaultDir')
  },
  exportBackup: () => ipcRenderer.invoke('settings:export'),
  hotkeyStatus: () => ipcRenderer.invoke('hotkey:status'),
  importBackup: () => ipcRenderer.invoke('settings:import'),
  history: {
    list: () => ipcRenderer.invoke('history:list'),
    add: (payload) => ipcRenderer.invoke('history:add', payload),
    remove: (id) => ipcRenderer.invoke('history:remove', id),
    clear: () => ipcRenderer.invoke('history:clear')
  },
  engines: () => ipcRenderer.invoke('engine:status'),
  checkUpdate: (force?: boolean) => ipcRenderer.invoke('update:check', Boolean(force)),
  quit: () => ipcRenderer.invoke('app:quit'),
  installUpdate: (installerPath, immediate?: boolean) => ipcRenderer.invoke('update:install', installerPath, Boolean(immediate)),
  downloadUpdate: (info) => ipcRenderer.invoke('update:download', info),
  resolveUpdate: (info) => ipcRenderer.invoke('update:resolve', info),
  onUpdateProgress: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, p: { received: number; total: number; percent: number }) => cb(p)
    ipcRenderer.on('update:progress', handler)
    return () => ipcRenderer.removeListener('update:progress', handler)
  },
  coreStatus: () => ipcRenderer.invoke('core:status'),
  coreCheck: (channel, force) => ipcRenderer.invoke('core:check', channel, Boolean(force)),
  coreDownload: (info) => ipcRenderer.invoke('core:download', info),
  coreReset: () => ipcRenderer.invoke('core:reset'),
  denoStatus: () => ipcRenderer.invoke('runtime:deno-status'),
  installDeno: () => ipcRenderer.invoke('runtime:install-deno'),
  onDenoProgress: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, p: { percent: number }) => cb(p)
    ipcRenderer.on('runtime:deno-progress', handler)
    return () => ipcRenderer.removeListener('runtime:deno-progress', handler)
  },
  onCoreProgress: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, p: { received: number; total: number; percent: number }) => cb(p)
    ipcRenderer.on('core:progress', handler)
    return () => ipcRenderer.removeListener('core:progress', handler)
  },
  nowPlaying: () => ipcRenderer.invoke('nowplaying:list'),
  pickConvertFiles: () => ipcRenderer.invoke('convert:pick'),
  convertFiles: (files, format, outDir, sameAsInput, mode) => ipcRenderer.invoke('convert:run', { files, format, outDir, sameAsInput, mode }),
  pluginsList: () => ipcRenderer.invoke('plugins:list'),
  installPlugin: () => ipcRenderer.invoke('plugins:install'),
  openPluginDir: () => ipcRenderer.invoke('plugins:open-dir'),
  togglePlugin: (id, enabled) => ipcRenderer.invoke('plugins:toggle', id, enabled),
  revealPlugin: (id) => ipcRenderer.invoke('plugins:reveal', id),
  restoreOfficialSkills: () => ipcRenderer.invoke('plugins:restore-official'),
  uninstallPlugin: (id) => ipcRenderer.invoke('plugins:uninstall', id),
  onClipboardDetected: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, url: string) => cb(url)
    ipcRenderer.on('clipboard:detected', handler)
    return () => ipcRenderer.removeListener('clipboard:detected', handler)
  },
  onClipboardImport: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, url: string) => cb(url)
    ipcRenderer.on('clipboard:import', handler)
    return () => ipcRenderer.removeListener('clipboard:import', handler)
  },
  onClipboardDetectedMulti: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, urls: string[]) => cb(urls)
    ipcRenderer.on('clipboard:detected-multi', handler)
    return () => ipcRenderer.removeListener('clipboard:detected-multi', handler)
  },
  onClipboardImportMulti: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, urls: string[]) => cb(urls)
    ipcRenderer.on('clipboard:import-multi', handler)
    return () => ipcRenderer.removeListener('clipboard:import-multi', handler)
  },
  liveRooms: () => ipcRenderer.invoke('live:list'),
  addLiveRoom: (platform, input) => ipcRenderer.invoke('live:add', platform, input),
  removeLiveRoom: (id) => ipcRenderer.invoke('live:remove', id),
  toggleLiveRoom: (id, auto) => ipcRenderer.invoke('live:toggle', id, auto),
  setLiveRoomFormat: (id, format) => ipcRenderer.invoke('live:format', id, format),
  setLiveRoomQuality: (id, quality) => ipcRenderer.invoke('live:quality', id, quality),
  checkLiveRoom: (id) => ipcRenderer.invoke('live:check', id),
  onLiveUpdate: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, rooms: LiveRoom[]) => cb(rooms)
    ipcRenderer.on('live:update', handler)
    return () => ipcRenderer.removeListener('live:update', handler)
  },
  onLiveAuto: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { room: LiveRoom; task?: unknown; error?: string }) => cb(payload)
    ipcRenderer.on('live:auto', handler)
    return () => ipcRenderer.removeListener('live:auto', handler)
  },
  analyze: (urls, options) => ipcRenderer.invoke('analyze:urls', urls, options),
  cancelAnalyze: (runId) => ipcRenderer.invoke('analyze:cancel', runId),
  onAnalyzeProgress: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, p: AnalyzeProgress) => cb(p)
    ipcRenderer.on('analyze:progress', handler)
    return () => ipcRenderer.removeListener('analyze:progress', handler)
  },
  onAnalyzeResult: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, p: { runId: string; result: AnalyzeResult }) => cb(p)
    ipcRenderer.on('analyze:result', handler)
    return () => ipcRenderer.removeListener('analyze:result', handler)
  },
  onHotkeyParse: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, urls: string[]) => cb(urls)
    ipcRenderer.on('hotkey:parse', handler)
    return () => ipcRenderer.removeListener('hotkey:parse', handler)
  },
  sniffLogin: (url) => ipcRenderer.invoke('sniff:login', url),
  netdiskLoginStart: () => ipcRenderer.invoke('netdisk:login-start'),
  netdiskLoginPoll: (uniId) => ipcRenderer.invoke('netdisk:login-poll', uniId),
  netdiskLoginState: () => ipcRenderer.invoke('netdisk:login-state'),
  netdiskLogout: () => ipcRenderer.invoke('netdisk:logout'),
  preview: (item) => ipcRenderer.invoke('preview:open', item),
  tasks: () => ipcRenderer.invoke('tasks:list'),
  taskStats: () => ipcRenderer.invoke('tasks:stats'),
  onTaskUpdate: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, task: DownloadTask) => cb(task)
    ipcRenderer.on('task:update', handler)
    return () => ipcRenderer.removeListener('task:update', handler)
  },
  onTaskRemove: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, id: string) => cb(id)
    ipcRenderer.on('task:remove', handler)
    return () => ipcRenderer.removeListener('task:remove', handler)
  },
  onTaskLoginRequired: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: TaskLoginRequired) => cb(payload)
    ipcRenderer.on('task:login-required', handler)
    return () => ipcRenderer.removeListener('task:login-required', handler)
  },
  download: {
    add: (items, dir) => ipcRenderer.invoke('download:add', items, dir),
    pause: (id) => ipcRenderer.invoke('download:pause', id),
    resume: (id) => ipcRenderer.invoke('download:resume', id),
    cancel: (id) => ipcRenderer.invoke('download:cancel', id),
    stop: (id) => ipcRenderer.invoke('download:stop', id),
    remove: (id) => ipcRenderer.invoke('download:remove', id),
    clearFinished: () => ipcRenderer.invoke('download:clear')
  },
  pickDir: () => ipcRenderer.invoke('dialog:pickDir'),
  pickTextFile: () => ipcRenderer.invoke('dialog:pickText'),
  openPath: (target) => ipcRenderer.invoke('shell:openPath', target),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  loginSites: () => ipcRenderer.invoke('login:sites'),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  reveal: (target) => ipcRenderer.invoke('shell:reveal', target),
  openExternal: (url) => ipcRenderer.invoke('shell:external', url),
  fileExists: (target) => ipcRenderer.invoke('file:exists', target)
}

contextBridge.exposeInMainWorld('omni', api)
