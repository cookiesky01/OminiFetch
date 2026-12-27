import fs from 'node:fs'
import { Settings, SettingsScope } from '../shared/types'
import { defaultDownloadDir, legacyDefaultDir, migrateDownloadDir, userFile } from './paths'
import { writeFileAtomic } from './util/fsx'

const DEFAULTS: Settings = {
  downloadDir: '',
  maxConcurrent: 3,
  connections: 16,
  speedLimitKbps: 0,
  theme: 'system',
  deepSniff: true,
  useYtdlp: true,
  openFolderAfter: true,
  closeToTray: true,
  proxy: '',
  allowPrivatePreview: false,
  kindPriority: ['video', 'audio', 'image', 'document', 'code', 'archive', 'netdisk', 'subtitle', 'other'],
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

let cache: Settings | null = null
let writeChain: Promise<void> = Promise.resolve()

function persist(next: Settings): void {
  // 串行写盘：连续改开关/数字时，避免先发起的旧写入最后完成把新设置覆盖掉
  writeChain = writeChain
    .then(() => writeFileAtomic(file(), JSON.stringify(next, null, 2)))
    .catch((err) => {
      console.error('[settings] save failed', err)
    })
}

function file(): string {
  return userFile('settings.json')
}

export function getSettings(): Settings {
  if (cache) return { ...cache }
  let data: Partial<Settings> = {}
  try {
    data = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Settings>
  } catch {
    data = {}
  }
  const merged: Settings = { ...DEFAULTS, ...data }
  const firstRunWithTray = typeof data.closeToTray !== 'boolean'
  // 新版本首次启动：默认改为“下载后自动打开目录”
  if (firstRunWithTray) merged.openFolderAfter = true
  // 升级迁移：旧配置没有 clipboardNotifyStyle，说明还没见过新默认值，
  // 此时把“完成提示音”切到默认开启（之后用户仍可自己关闭）
  const legacySettings = typeof data.clipboardNotifyStyle !== 'string'
  if (legacySettings) {
    merged.clipboardNotifyStyle = 'system'
    merged.playSoundOnComplete = true
  }
  // 1.7.1：B 站弹幕默认改为开启；只迁移一次，用户之后手动关闭仍会保留
  let dirty = firstRunWithTray
  const rawVersion = Number((data as Partial<Settings>).settingsVersion) || 0
  if (rawVersion < 2) {
    merged.bilibiliDanmaku = true
    merged.settingsVersion = 2
    dirty = true
  }
  const oldDefault = legacyDefaultDir()
  if (!merged.downloadDir || (oldDefault && merged.downloadDir === oldDefault)) {
    const target = defaultDownloadDir()
    // 后台迁移：加 catch 防止未处理的 Promise 拒绝，迁移失败不影响本次读取
    if (merged.downloadDir === oldDefault) void migrateDownloadDir(oldDefault, target).catch(() => undefined)
    merged.downloadDir = target
    dirty = true
  }
  merged.maxConcurrent = clamp(merged.maxConcurrent, 1, 12)
  merged.connections = clamp(merged.connections, 1, 32)
  merged.speedLimitKbps = Math.max(0, merged.speedLimitKbps || 0)
  merged.liveCheckIntervalSec = clamp(
    Number.isFinite(merged.liveCheckIntervalSec) ? merged.liveCheckIntervalSec : DEFAULTS.liveCheckIntervalSec,
    15,
    300
  )
  merged.kindPriority = normalizePriority(merged.kindPriority)
  if (!Array.isArray(merged.clipboardTypes)) merged.clipboardTypes = [...DEFAULTS.clipboardTypes]
  if (!Array.isArray(merged.clipboardPatterns)) merged.clipboardPatterns = []
  if (!Array.isArray(merged.clipboardWhitelist)) merged.clipboardWhitelist = [...DEFAULTS.clipboardWhitelist]
  if (merged.coreChannel !== 'stable' && merged.coreChannel !== 'nightly') merged.coreChannel = 'stable'
  if (merged.theme !== 'light' && merged.theme !== 'dark') merged.theme = 'system'
  if (merged.autoFolder !== 'platform' && merged.autoFolder !== 'author') merged.autoFolder = 'none'
  merged.searchShortcut = normalizeShortcut(merged.searchShortcut)
  merged.parseShortcut = normalizeShortcut(merged.parseShortcut, 'Ctrl+Alt+D', true)
  merged.nickname = typeof merged.nickname === 'string' ? merged.nickname.slice(0, 40) : ''
  merged.avatar = typeof merged.avatar === 'string' && merged.avatar.startsWith('data:image/') && merged.avatar.length < 2_000_000 ? merged.avatar : ''
  if (merged.clipboardNotifyStyle !== 'system' && merged.clipboardNotifyStyle !== 'inapp') {
    merged.clipboardNotifyStyle = 'system'
  }
  for (const key of ['notifyOnComplete', 'playSoundOnComplete', 'checkUpdateOnStart', 'coreAutoCheck', 'coreAutoDownload', 'bilibiliDanmaku', 'writeCover', 'allowPrivatePreview'] as const) {
    if (typeof merged[key] !== 'boolean') merged[key] = DEFAULTS[key]
  }
  cache = merged
  if (dirty) {
    // 原子写（.tmp + rename），避免崩溃时留下截断的 settings.json；写链保证顺序
    persist(merged)
  }
  return { ...merged }
}

export function resetSettings(scope: SettingsScope): Settings {
  const current = getSettings()
  const defaults: Settings = {
    ...DEFAULTS,
    downloadDir: defaultDownloadDir(),
    kindPriority: [...DEFAULTS.kindPriority]
  }
  let next: Settings
  switch (scope) {
    case 'download':
      next = {
        ...current,
        downloadDir: defaults.downloadDir,
        maxConcurrent: defaults.maxConcurrent,
        connections: defaults.connections,
        speedLimitKbps: defaults.speedLimitKbps,
        liveCheckIntervalSec: defaults.liveCheckIntervalSec,
        proxy: defaults.proxy,
        autoFolder: defaults.autoFolder,
        writeCover: defaults.writeCover,
        openFolderAfter: defaults.openFolderAfter,
        closeToTray: defaults.closeToTray
      }
      break
    case 'parse':
      next = {
        ...current,
        deepSniff: defaults.deepSniff,
        useYtdlp: defaults.useYtdlp,
        bilibiliDanmaku: defaults.bilibiliDanmaku,
        allowPrivatePreview: defaults.allowPrivatePreview
      }
      break
    case 'appearance':
      next = { ...current, theme: defaults.theme, closeToTray: defaults.closeToTray }
      break
    case 'priority':
      next = { ...current, kindPriority: defaults.kindPriority }
      break
    case 'advanced':
      next = {
        ...current,
        clipboardWatch: defaults.clipboardWatch,
        clipboardTypes: [...defaults.clipboardTypes],
        clipboardPatterns: [...defaults.clipboardPatterns],
        clipboardWhitelist: [...defaults.clipboardWhitelist],
        searchShortcut: defaults.searchShortcut,
        parseShortcut: defaults.parseShortcut,
        closeToTray: defaults.closeToTray
      }
      break
    case 'all':
    default:
      next = defaults
      break
  }
  return saveSettings(next)
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const current = getSettings()
  const next: Settings = { ...current, ...patch }
  next.maxConcurrent = clamp(next.maxConcurrent, 1, 12)
  next.connections = clamp(next.connections, 1, 32)
  next.speedLimitKbps = Math.max(0, next.speedLimitKbps || 0)
  next.liveCheckIntervalSec = clamp(
    Number.isFinite(next.liveCheckIntervalSec) ? next.liveCheckIntervalSec : DEFAULTS.liveCheckIntervalSec,
    15,
    300
  )
  next.kindPriority = normalizePriority(next.kindPriority)
  if (next.theme !== 'light' && next.theme !== 'dark') next.theme = 'system'
  next.autoFolder = next.autoFolder === 'platform' || next.autoFolder === 'author' ? next.autoFolder : 'none'
  next.searchShortcut = normalizeShortcut(next.searchShortcut)
  next.parseShortcut = normalizeShortcut(next.parseShortcut, 'Ctrl+Alt+D', true)
  next.nickname = typeof next.nickname === 'string' ? next.nickname.slice(0, 40) : ''
  next.avatar = typeof next.avatar === 'string' && next.avatar.startsWith('data:image/') && next.avatar.length < 2_000_000 ? next.avatar : ''
  // 备份导入的字段可能类型不对：数组/开关必须归一化，否则剪贴板监听等读取 .length 会抛错
  next.clipboardTypes = Array.isArray(next.clipboardTypes)
    ? next.clipboardTypes.filter((item): item is string => typeof item === 'string')
    : [...DEFAULTS.clipboardTypes]
  next.clipboardPatterns = Array.isArray(next.clipboardPatterns)
    ? next.clipboardPatterns.filter((item): item is string => typeof item === 'string')
    : []
  next.clipboardWhitelist = Array.isArray(next.clipboardWhitelist)
    ? next.clipboardWhitelist.filter((item): item is string => typeof item === 'string')
    : [...DEFAULTS.clipboardWhitelist]
  if (next.clipboardNotifyStyle !== 'system' && next.clipboardNotifyStyle !== 'inapp') next.clipboardNotifyStyle = 'system'
  if (next.coreChannel !== 'stable' && next.coreChannel !== 'nightly') next.coreChannel = 'stable'
  for (const key of [
    'deepSniff',
    'useYtdlp',
    'openFolderAfter',
    'closeToTray',
    'clipboardWatch',
    'notifyOnComplete',
    'playSoundOnComplete',
    'checkUpdateOnStart',
    'coreAutoCheck',
    'coreAutoDownload',
    'bilibiliDanmaku',
    'writeCover',
    'allowPrivatePreview'
  ] as const) {
    if (typeof next[key] !== 'boolean') next[key] = DEFAULTS[key]
  }
  next.settingsVersion = 2
  if (!next.downloadDir) next.downloadDir = defaultDownloadDir()
  cache = next
  // 原子写（.tmp + rename），避免崩溃时留下截断的 settings.json；写链保证顺序
  persist(next)
  return { ...next }
}

const ALL_KINDS = ['video', 'audio', 'image', 'document', 'code', 'archive', 'netdisk', 'subtitle', 'other'] as const

function normalizePriority(value: unknown): Settings['kindPriority'] {
  const incoming = Array.isArray(value) ? value.filter((k): k is Settings['kindPriority'][number] => ALL_KINDS.includes(k as never)) : []
  const unique = [...new Set(incoming)]
  for (const kind of ALL_KINDS) if (!unique.includes(kind)) unique.push(kind)
  return unique
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min
  return Math.min(max, Math.max(min, Math.round(v)))
}

/** 快捷键规范化为 Ctrl+Alt+Shift+Key；不合法时回退默认值（allowEmpty 时回退为空=关闭） */
function normalizeShortcut(raw: unknown, fallback = DEFAULTS.searchShortcut, allowEmpty = false): string {
  const text = String(raw ?? '').trim()
  const empty = () => (allowEmpty ? '' : fallback)
  if (!text) return empty()
  let ctrl = false
  let alt = false
  let shift = false
  let meta = false
  let key = ''
  for (const part of text.split('+').map((item) => item.trim()).filter(Boolean)) {
    const lower = part.toLowerCase()
    if (lower === 'ctrl' || lower === 'control') ctrl = true
    else if (lower === 'alt') alt = true
    else if (lower === 'shift') shift = true
    else if (lower === 'meta' || lower === 'win' || lower === 'cmd') meta = true
    else key = part
  }
  if (!key) return empty()
  if (/^[a-z]$/i.test(key)) key = key.toUpperCase()
  else if (/^f([1-9]|1[0-2])$/i.test(key)) key = key.toUpperCase()
  else if (/^\d$/.test(key)) key = key
  else if (/^space$/i.test(key)) key = 'Space'
  else return empty()
  // 至少一个修饰键，避免把普通字母设为全局快捷键
  if (!ctrl && !alt && !shift && !meta) return empty()
  return [ctrl ? 'Ctrl' : '', alt ? 'Alt' : '', shift ? 'Shift' : '', meta ? 'Meta' : '', key]
    .filter(Boolean)
    .join('+')
}
