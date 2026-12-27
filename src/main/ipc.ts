import { BrowserWindow, clipboard, dialog, ipcMain, session, shell, app } from 'electron'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { AnalyzeHistoryEntry, AnalyzeOptions, EngineStatus, LiveRoom, PreviewInfo, ResourceItem, Settings, SettingsScope, UpdateInfo } from '../shared/types'
import { assertPreviewTarget, fetchTextPreview, previewEndpoint, previewUrl } from './previewServer'
import { checkForUpdate, FALLBACK_DOWNLOAD_URL, getTrustedUpdateInfo, isTrustedUpdateUrl, knownLocalInstallerPath } from './updater'
import { downloadBaiduFile, resolveBaiduShare } from './baidu'
import { analyzeUrls } from './analyze'
import { getSettings, resetSettings, saveSettings } from './settings'
import { applyProxy, isValidProxy } from './proxy'
import { DownloadQueue } from './queue'
import { openLoginWindow } from './sniff'
import { listLoginSites, resetLoginSitesCache } from './loginSites'
import { ffmpegBin, ffmpegVersion, runProcess } from './ffmpeg'
import { ytdlpBin } from './engines/ytdlp'
import { defaultDownloadDir } from './paths'
import { convertFile, extractAudioFile } from './convert'
import { isAudioFormat, type ConvertMode } from '../shared/convertFormats'
import { listPlugins, installPlugin, openPluginFolder, togglePlugin, uninstallPlugin, restoreOfficialSkills, revealPlugin, pluginStates, applyPluginStates } from './plugins'
import { listMediaSessions } from './nowplaying'
import { addLiveRoom, checkLiveRoomNow, listLiveRooms, removeLiveRoom, replaceLiveRooms, setLiveCheckIntervalSec, setLiveRoomFormat, setLiveRoomQuality, toggleLiveRoomAuto } from './liveMonitor'
import { addAnalyzeHistory, clearAnalyzeHistory, listAnalyzeHistory, removeAnalyzeHistory, replaceAnalyzeHistory } from './history'
import { denoStatus, ensureDenoRuntime } from './runtime'
import { getParseHotkeyStatus, refreshParseHotkey } from './hotkeys'
import { logoutNetdiskLogin, pollNetdiskLogin, probeNetdiskLoginState, startNetdiskLogin } from './netdisk/login'
import { restartClipboardWatcher } from './clipboardWatcher'
import {
  checkCoreUpdate,
  downloadCoreUpdate,
  resetCore,
  currentCoreVersion,
  bundledCoreVersion,
  coreOverrideActive,
  pendingCoreVersion,
  coreUpdateDir,
  type CoreChannel
} from './coreUpdater'

let ytdlpVersionCache: string | undefined
let ytdlpVersionPending = false
let ytdlpVersionEpoch = 0

/** 插件 id 只允许字母数字开头、字母数字._-，且不能是 . / .. 或包含 ..（防目录穿越） */
const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function assertPluginId(value: unknown): string {
  const id = String(value ?? '')
  if (!PLUGIN_ID_RE.test(id) || id === '.' || id === '..' || id.includes('..')) {
    throw new Error('插件 id 不合法')
  }
  return id
}

/** 更新安装包最小大小（1MB），过小的一律视为下载不完整 */
const MIN_INSTALLER_BYTES = 1024 * 1024

/** 可执行文件扩展名：shell:openPath 一律拒绝，避免 renderer 借“打开文件”执行程序 */
const EXECUTABLE_EXT_RE = /\.(exe|bat|cmd|ps1|psm1|com|scr|msi|vbs|vbe|js|jse|wsf|wsh|lnk|reg|hta|pif|cpl|jar|dll)$/i

/** Settings 已知字段白名单：settings:save 只接受这些键 */
const SETTINGS_KEYS: ReadonlySet<string> = new Set([
  'downloadDir',
  'maxConcurrent',
  'connections',
  'speedLimitKbps',
  'theme',
  'deepSniff',
  'useYtdlp',
  'openFolderAfter',
  'closeToTray',
  'proxy',
  'allowPrivatePreview',
  'kindPriority',
  'clipboardWatch',
  'clipboardNotifyStyle',
  'clipboardTypes',
  'clipboardPatterns',
  'clipboardWhitelist',
  'notifyOnComplete',
  'playSoundOnComplete',
  'checkUpdateOnStart',
  'coreChannel',
  'coreAutoCheck',
  'coreAutoDownload',
  'liveCheckIntervalSec',
  'autoFolder',
  'searchShortcut',
  'parseShortcut',
  'bilibiliDanmaku',
  'writeCover',
  'nickname',
  'avatar'
])

function pickSettingsChanges(patch: unknown): Partial<Settings> {
  const out: Record<string, unknown> = {}
  if (!patch || typeof patch !== 'object') return out as Partial<Settings>
  for (const key of Object.keys(patch)) {
    if (SETTINGS_KEYS.has(key)) out[key] = (patch as Record<string, unknown>)[key]
  }
  return out as Partial<Settings>
}

function isUncPath(target: string): boolean {
  return /^[\\/]{2}/.test(target)
}

/** target 是否位于 dir 内（含 dir 本身），按绝对路径比较（Windows 大小写不敏感） */
function isPathInsideDir(target: string, dir: string): boolean {
  if (!target || !dir) return false
  try {
    const relative = path.relative(path.resolve(dir), path.resolve(target))
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  } catch {
    return false
  }
}

/** shell:openPath / file:exists 只允许访问下载目录与 userData，拒绝 UNC 与可执行文件 */
function resolveAllowedLocalPath(raw: unknown): string {
  const value = String(raw ?? '').trim()
  if (!value || value.includes('\0')) return ''
  const full = path.resolve(value)
  if (isUncPath(full)) return ''
  if (EXECUTABLE_EXT_RE.test(full)) return ''
  const dirs = [getSettings().downloadDir, app.getPath('userData')]
  return dirs.some((dir) => isPathInsideDir(full, dir)) ? full : ''
}

function isPeFile(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const header = Buffer.alloc(2)
      fs.readSync(fd, header, 0, 2, 0)
      return header[0] === 0x4d && header[1] === 0x5a
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return false
  }
}

function sha256File(file: string): string {
  try {
    const hash = createHash('sha256')
    const fd = fs.openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(1024 * 1024)
      let position = 0
      let read = 0
      while ((read = fs.readSync(fd, buffer, 0, buffer.length, position)) > 0) {
        hash.update(buffer.subarray(0, read))
        position += read
      }
    } finally {
      fs.closeSync(fd)
    }
    return hash.digest('hex')
  } catch {
    return ''
  }
}

function expectedInstallerSha256(info: unknown): string {
  const raw = (info as { sha256?: unknown } | null | undefined)?.sha256
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return /^[a-f0-9]{64}$/.test(value) ? value : ''
}

/** 本地安装包是否可复用：必须命中可信 SHA-256，且大小/MZ 合格（没有哈希一律不复用） */
function isReusableInstaller(file: string, sha256?: string): boolean {
  const expected = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : ''
  if (!/^[a-f0-9]{64}$/.test(expected)) return false
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size < MIN_INSTALLER_BYTES) return false
  } catch {
    return false
  }
  if (!isPeFile(file)) return false
  return sha256File(file) === expected
}

/** 登录窗口只允许 https 的公开站点，拒绝 localhost / 内网 IP / 其它协议 */
function isAllowedLoginUrl(raw: string): boolean {
  if (!raw) return false
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (!host || host === 'localhost' || host.endsWith('.localhost')) return false
    // IPv6 字面量与 IPv4 内网 / 回环 / 链路本地地址一律拒绝
    if (host.includes(':')) return false
    const parts = host.split('.')
    if (parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part))) {
      const [a, b] = [Number(parts[0]), Number(parts[1])]
      if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)) return false
      if (a === 172 && b >= 16 && b <= 31) return false
      if (a === 192 && b === 168) return false
      if (a === 100 && b >= 64 && b <= 127) return false
      if (a >= 224) return false
    }
    return true
  } catch {
    return false
  }
}

/** 内核更新 / 重置后让 engine:status 的 yt-dlp 版本缓存失效，设置页立刻显示新版本 */
function invalidateYtdlpVersionCache(): void {
  ytdlpVersionCache = undefined
  ytdlpVersionPending = false
  ytdlpVersionEpoch++
}

export function registerIpc(queue: DownloadQueue, getWindow: () => BrowserWindow | null): void {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    userData: app.getPath('userData')
  }))

  ipcMain.handle('update:check', (_e, force?: boolean) => checkForUpdate(Boolean(force)))

  // ---- 解析内核（yt-dlp）在线更新 ----
  // 版本号要启动 yt-dlp 才能拿到（冷启动 1–3 秒），必须异步 + 缓存，
  // 否则每次打开「设置」主进程都会被卡住
  ipcMain.handle('core:status', async () => {
    const [current, bundled] = await Promise.all([currentCoreVersion(), bundledCoreVersion()])
    return {
      current,
      bundled,
      dir: coreUpdateDir(),
      activeOverride: coreOverrideActive(),
      pending: pendingCoreVersion()
    }
  })
  ipcMain.handle('core:check', (_e, channel?: CoreChannel, force?: boolean) => checkCoreUpdate(channel, Boolean(force)))
  ipcMain.handle('core:download', async (_e, info) => {
    const win = getWindow()
    const result = await downloadCoreUpdate(info, (received, total) => {
      try {
        win?.webContents.send('core:progress', { received, total, percent: total > 0 ? received / total : 0 })
      } catch {
        /* ignore */
      }
    })
    // 内核文件变了：engine:status 的版本缓存作废，设置页立刻显示新版本
    if (result.ok) invalidateYtdlpVersionCache()
    return result
  })
  ipcMain.handle('core:reset', () => {
    resetCore()
    invalidateYtdlpVersionCache()
    return { ok: true }
  })

  ipcMain.handle('runtime:deno-status', () => denoStatus())
  ipcMain.handle('runtime:install-deno', async () => {
    const win = getWindow()
    try {
      const status = await ensureDenoRuntime((percent) => {
        try {
          win?.webContents.send('runtime:deno-progress', { percent })
        } catch {
          /* ignore */
        }
      })
      invalidateYtdlpVersionCache()
      return { ok: true, ...status }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  })

  ipcMain.handle('app:quit', () => app.quit())
  // 只有经过 update:download 校验（可信来源 + 大小/MZ + 可选 SHA-256）的安装包才允许执行
  const verifiedInstallers = new Set<string>()
  const rememberInstaller = (file: string): void => {
    verifiedInstallers.add(path.resolve(file).toLowerCase())
  }
  // 安装包安装：只接受下载目录 / userData 下的 .exe，校验通过后直接拉起静默安装器。
  // 不再拼 .cmd + schtasks（既可能命令注入，也会在系统里留下计划任务）。
  let updateInstalling = false
  ipcMain.handle('update:install', async (_e, installerPath: string, immediate?: boolean) => {
    if (updateInstalling) return { ok: false, error: '更新包正在安装中' }
    try {
      const raw = String(installerPath || '').trim()
      if (!raw || raw.includes('\0')) return { ok: false, error: '安装包路径无效' }
      // installer 只接受 basename 且必须是 .exe
      const name = path.basename(raw)
      if (!/\.exe$/i.test(name) || name === '.' || name === '..') return { ok: false, error: '只允许安装 .exe 更新包' }
      const full = path.resolve(raw)
      if (isUncPath(full)) return { ok: false, error: '安装包路径无效' }
      if (!verifiedInstallers.has(full.toLowerCase())) {
        return { ok: false, error: '安装包未经本应用校验，已拒绝安装（请重新点击“下载并更新”）' }
      }
      const userData = app.getPath('userData')
      if (!isPathInsideDir(full, getSettings().downloadDir) && !isPathInsideDir(full, userData)) {
        return { ok: false, error: '安装包必须位于下载目录内' }
      }
      let stat: fs.Stats | null = null
      try {
        stat = fs.statSync(full)
      } catch {
        stat = null
      }
      if (!stat || !stat.isFile() || stat.size < MIN_INSTALLER_BYTES) return { ok: false, error: '安装包不完整' }
      if (!isPeFile(full)) return { ok: false, error: '安装包不是有效的 Windows 可执行文件' }
      // 覆盖安装前备份用户数据（设置 / 任务历史 / 插件 / 直播房间 / 登录态配置）。
      // 这些数据平时就放在 userData（AppData\omnifetch），安装包不会删除；这里再做一份快照作为保险。
      try {
        const backupDir = path.join(userData, 'backup-before-update')
        fs.mkdirSync(backupDir, { recursive: true })
        for (const backupName of ['settings.json', 'tasks.json', 'plugins.json', 'live-rooms.json']) {
          const src = path.join(userData, backupName)
          if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupDir, backupName))
        }
      } catch {
        /* 备份失败不阻塞安装 */
      }
      updateInstalling = true
      // 静默安装：/S 交给 NSIS；detached + unref 让安装器脱离本进程独立运行。
      // 必须等 spawn 成功再退出，否则安装器被杀软拦截时程序会直接消失、更新却没发生。
      // 静默安装：/S 交给 NSIS；--force-run 让静默安装完成后自动重新打开新版
      const child = spawn(full, ['/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true })
      const spawned = await new Promise<boolean>((resolve) => {
        child.once('spawn', () => resolve(true))
        child.once('error', () => resolve(false))
      })
      if (!spawned) {
        updateInstalling = false
        return { ok: false, error: '安装程序启动失败（可能被杀毒软件拦截）' }
      }
      child.unref()
      // 先把结果回给 renderer，再退出主程序，避免安装器覆盖正在运行的 exe 失败
      setTimeout(() => app.quit(), 400)
      return { ok: true, staged: true, immediate: Boolean(immediate) }
    } catch (err) {
      updateInstalling = false
      return { ok: false, error: (err as Error).message }
    }
  })

  let updateDownloading = false
  ipcMain.handle('update:resolve', async (_e, info: UpdateInfo) => {
    try {
      const source = String(info?.url || FALLBACK_DOWNLOAD_URL)
      if (!/pan\.baidu\.com/i.test(source)) return { ok: true, dlink: source }
      let cookies = ''
      try {
        const stored = await session.fromPartition('persist:omni').cookies.get({ domain: '.baidu.com' })
        cookies = stored.map((cookie: Electron.Cookie) => cookie.name + '=' + cookie.value).join('; ')
      } catch {
        /* ignore */
      }
      const resolved = await resolveBaiduShare(source, info?.extractCode, cookies, info?.latest)
      return { ok: true, dlink: resolved.dlink, filename: resolved.filename, size: resolved.size }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  })

  ipcMain.handle('update:download', async (_e, requested: UpdateInfo) => {
    if (updateDownloading) return { ok: false, error: '更新包正在下载中' }
    // 信任边界在主进程：只使用最近一次 update:check 记录的结果，
    // 忽略 renderer 传来的 sha256 / mirrors / localPath（防止渲染进程被注入后借更新通道执行任意 exe）
    const trusted = getTrustedUpdateInfo()
    if (!trusted || !trusted.hasUpdate) return { ok: false, error: '没有可用的更新，请先检查更新' }
    if (!requested || requested.latest !== trusted.latest) {
      return { ok: false, error: '更新信息已变化，请重新检查更新' }
    }
    const info = trusted
    const expectedSha256 = expectedInstallerSha256(info)
    // 本地已有安装包：位置可信（下载目录/userData，或 main 进程自己发现过的包），
    // 且大小、MZ 头与 SHA-256 都合格才复用
    try {
      const localPath = String(info?.localPath || '')
      if (localPath) {
        const full = path.resolve(localPath)
        const downloadDir = path.resolve(getSettings().downloadDir)
        const dirs = [downloadDir, app.getPath('userData')]
        const trusted = Boolean(knownLocalInstallerPath()) && path.resolve(knownLocalInstallerPath()) === full
        if (!isUncPath(full) && (trusted || dirs.some((dir) => isPathInsideDir(full, dir))) && isReusableInstaller(full, expectedSha256)) {
          if (dirs.some((dir) => isPathInsideDir(full, dir))) {
            rememberInstaller(full)
            return { ok: true, path: full, size: fs.statSync(full).size, reused: true, local: true }
          }
          // Downloads 等目录发现的手动安装包：复制进下载目录再复用（安装只接受下载目录内的包）
          const name = path.basename(full)
          const copyDest = path.resolve(downloadDir, name)
          if (/^[^\\/]+\.exe$/i.test(name) && isPathInsideDir(copyDest, downloadDir) && path.dirname(copyDest) === downloadDir) {
            fs.mkdirSync(downloadDir, { recursive: true })
            fs.copyFileSync(full, copyDest)
            if (isReusableInstaller(copyDest, expectedSha256)) {
              rememberInstaller(copyDest)
              return { ok: true, path: copyDest, size: fs.statSync(copyDest).size, reused: true, local: true }
            }
          }
        }
      }
    } catch {
      /* 本地路径无效时忽略，继续走下载 */
    }
    updateDownloading = true
    const win = getWindow()
    const controller = new AbortController()
    try {
      const downloadDir = path.resolve(getSettings().downloadDir)
      fs.mkdirSync(downloadDir, { recursive: true })
      const rawVersion = String(info?.latest && info.latest !== info.current ? info.latest : 'latest')
      const version = rawVersion.replace(/[^A-Za-z0-9._-]/g, '') || 'latest'
      // installer 只取 basename 且必须 .exe，其它一律退回默认文件名
      const requestedName = path.basename(String(info?.installer || ''))
      const installerName =
        /^[^\\/]+\.exe$/i.test(requestedName) && requestedName !== '..' ? requestedName : 'OmniFetch-' + version + '-Setup.exe'
      let dest = path.resolve(downloadDir, installerName)
      // path.resolve 后再次确认 dest 就在下载目录下（防 .. 路径穿越）
      if (!isPathInsideDir(dest, downloadDir) || path.dirname(dest) !== downloadDir) {
        return { ok: false, error: '安装包保存路径不合法' }
      }
      // 下载目录里已有同版本安装包（手动下载 / 上次残留）时优先复用
      try {
        if (!isReusableInstaller(dest, expectedSha256)) {
          const candidate = fs
            .readdirSync(downloadDir)
            .filter((name) => /^OmniFetch-.*Setup\.exe$/i.test(name) && (name.includes(version) || name.includes(String(info?.latest || ''))))
            .map((name) => path.join(downloadDir, name))
            .find((file) => isReusableInstaller(file, expectedSha256))
          if (candidate) dest = candidate
        }
        if (isReusableInstaller(dest, expectedSha256)) {
          rememberInstaller(dest)
          return { ok: true, path: dest, size: fs.statSync(dest).size, reused: true }
        }
      } catch {
        /* ignore */
      }
      // 远程地址只允许 https + 可信域名（GitHub 官方 / update.json 归属域 / 清单声明过的镜像）
      const source = String(info?.url || FALLBACK_DOWNLOAD_URL)
      if (!isTrustedUpdateUrl(source)) return { ok: false, error: '更新源地址不受信任，已拒绝下载' }
      const mirrors = [info?.mirror, ...(info?.mirrors ?? [])].filter(
        (value): value is string => typeof value === 'string' && value.length > 0 && isTrustedUpdateUrl(value)
      )
      const report = (received: number, total: number) => {
        try {
          win?.webContents.send('update:progress', {
            received,
            total,
            percent: total > 0 ? Math.min(1, received / total) : 0
          })
        } catch {
          /* ignore */
        }
      }
      const userAgent =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
      const save = async (target: string, referer?: string) => {
        fs.rmSync(dest, { force: true })
        await downloadBaiduFile(target, dest, report, controller.signal, referer, userAgent)
        // 下载完成后再校验一次 SHA-256（update.json 提供 hash 时）
        if (expectedSha256 && sha256File(dest) !== expectedSha256) {
          fs.rmSync(dest, { force: true })
          throw new Error('更新包 SHA-256 校验不通过，已删除下载文件')
        }
        rememberInstaller(dest)
        return { ok: true as const, path: dest, size: fs.statSync(dest).size }
      }
      // 镜像全部失败后还要回退尝试主源（清单里的 mirrors 不一定包含 source）；
      // 百度网盘主源需要走下面的 resolveBaiduShare 流程，不在这里直接下载
      const candidates = mirrors.filter((url) => url !== source && !/pan\.baidu\.com/i.test(url))
      if (!/pan\.baidu\.com/i.test(source)) candidates.push(source)
      let lastError: Error | null = null
      for (const candidate of candidates) {
        if (!isTrustedUpdateUrl(candidate)) continue
        try {
          return await save(candidate, 'https://github.com/')
        } catch (err) {
          lastError = err as Error
        }
      }
      if (lastError && !/pan\.baidu\.com/i.test(source)) throw lastError
      if (/pan\.baidu\.com/i.test(source)) {
        let cookies = ''
        try {
          const stored = await session.fromPartition('persist:omni').cookies.get({ domain: '.baidu.com' })
          cookies = stored.map((cookie: Electron.Cookie) => cookie.name + '=' + cookie.value).join('; ')
        } catch {
          /* 未登录时忽略 */
        }
        const resolved = await resolveBaiduShare(source, info?.extractCode, cookies, info?.latest, undefined, controller.signal)
        return await save(resolved.dlink)
      }
      return await save(source, 'https://github.com/')
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    } finally {
      updateDownloading = false
    }
  })

  ipcMain.handle('settings:get', () => getSettings())
  ipcMain.handle('settings:reset', async (_e, scope: SettingsScope) => {
    const before = getSettings()
    const next = resetSettings(scope ?? 'all')
    // 恢复默认可能把直播检查间隔改回 30 秒，定时器同步跟上
    if (next.liveCheckIntervalSec !== before.liveCheckIntervalSec) {
      setLiveCheckIntervalSec(next.liveCheckIntervalSec)
    }
    restartClipboardWatcher(getWindow())
    refreshParseHotkey()
    // 代理可能被重置，立即生效
    try {
      await applyProxy(next.proxy || '', true)
    } catch {
      /* 恢复默认时代理为直连，失败不影响设置本身 */
    }
    return next
  })

  ipcMain.handle('convert:pick', async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? undefined!, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '媒体与图片', extensions: ['mp4', 'mkv', 'webm', 'mov', 'avi', 'flv', 'mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    })
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle(
    'convert:run',
    async (_e, payload: { files: string[]; format: string; outDir: string; sameAsInput?: boolean; mode?: ConvertMode }) => {
      const outputs: string[] = []
      const errors: string[] = []
      const fallback = payload.outDir || getSettings().downloadDir
      const mode = payload.mode === 'extract' ? 'extract' : 'convert'
      if (mode === 'extract' && !isAudioFormat(payload.format)) {
        return { outputs, errors: ['分离音频只能选择音频格式'] }
      }
      for (const file of payload.files.slice(0, 50)) {
        try {
          const dir = payload.sameAsInput ? path.dirname(file) : fallback
          outputs.push(mode === 'extract' ? await extractAudioFile(file, payload.format, dir) : await convertFile(file, payload.format, dir))
        } catch (err) {
          errors.push(path.basename(file) + '：' + (err as Error).message)
        }
      }
      if (outputs.length && getSettings().openFolderAfter) {
        void shell.openPath(path.dirname(outputs[0]))
      }
      return { outputs, errors }
    }
  )

  ipcMain.handle('nowplaying:list', () => listMediaSessions())
  ipcMain.handle('live:list', () => listLiveRooms())
  ipcMain.handle('live:add', (_e, platform: LiveRoom['platform'], input: string) => addLiveRoom(platform, input))
  ipcMain.handle('live:remove', (_e, id: string) => removeLiveRoom(id))
  ipcMain.handle('live:toggle', (_e, id: string, auto: boolean) => toggleLiveRoomAuto(id, auto))
  ipcMain.handle('live:format', (_e, id: string, format: string) => setLiveRoomFormat(id, format))
  ipcMain.handle('live:quality', (_e, id: string, quality: string) => setLiveRoomQuality(id, quality))
  ipcMain.handle('live:check', (_e, id: string) => checkLiveRoomNow(id))
  ipcMain.handle('plugins:list', () => listPlugins())
  ipcMain.handle('plugins:open-dir', () => openPluginFolder())
  // 插件 id 统一严格校验，防止 '..' 之类的 id 把递归删除落到用户数据目录
  ipcMain.handle('plugins:toggle', (_e, id: string, enabled: boolean) => togglePlugin(assertPluginId(id), enabled))
  ipcMain.handle('plugins:reveal', (_e, id: string) => revealPlugin(assertPluginId(id)))
  ipcMain.handle('plugins:restore-official', () => restoreOfficialSkills())
  ipcMain.handle('plugins:uninstall', (_e, id: string) => uninstallPlugin(assertPluginId(id)))
  ipcMain.handle('plugins:install', async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? undefined!, { properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return { ok: false, error: '已取消' }
    try {
      const plugin = installPlugin(result.filePaths[0])
      return { ok: true, plugin }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  })

  ipcMain.handle('settings:save', async (_e, patch: Partial<Settings>) => {
    // 只接受 Settings 里已知的字段，防止 renderer 往配置里塞任意键
    const changes = pickSettingsChanges(patch)
    const current = getSettings()
    // 代理先试应用成功再落盘；失败回滚旧代理，避免“已保存但没生效”
    if ('proxy' in changes) {
      const rawProxy = changes.proxy ?? ''
      if (!isValidProxy(rawProxy)) {
        throw new Error('代理地址格式不正确：填 host:port（如 127.0.0.1:7890）或 socks5://host:port')
      }
      try {
        await applyProxy(rawProxy, true)
      } catch (err) {
        try {
          await applyProxy(current.proxy || '', true)
        } catch {
          /* 回滚失败时保持原设置，不影响报错 */
        }
        throw new Error('代理应用失败：' + (err as Error).message)
      }
    }
    const next = saveSettings(changes)
    // 直播检查间隔变化后立刻重建定时器，无需重启应用
    if ('liveCheckIntervalSec' in changes && next.liveCheckIntervalSec !== current.liveCheckIntervalSec) {
      setLiveCheckIntervalSec(next.liveCheckIntervalSec)
    }
    if ('clipboardWatch' in changes || 'clipboardTypes' in changes || 'clipboardPatterns' in changes) {
      restartClipboardWatcher(getWindow())
    }
    if ('parseShortcut' in changes) refreshParseHotkey()
    // 并发数 / 限速改完立刻生效，不用等队列 2.5s 的兜底轮询
    queue.refreshSettings()
    return next
  })
  ipcMain.handle('settings:defaultDir', () => defaultDownloadDir())
  ipcMain.handle('hotkey:status', () => getParseHotkeyStatus())

  // ---- 设置 / 直播监控备份（换电脑时导入） ----
  ipcMain.handle('settings:export', async () => {
    const win = getWindow()
    const stamp = new Date().toISOString().slice(0, 10)
    const result = await dialog.showSaveDialog(win ?? undefined!, {
      title: '导出 OmniFetch 设置',
      defaultPath: path.join(getSettings().downloadDir, 'OmniFetch-备份-' + stamp + '.json'),
      filters: [{ name: 'JSON 备份', extensions: ['json'] }]
    })
    if (result.canceled || !result.filePath) return { ok: false, canceled: true }
    const payload = {
      app: 'OmniFetch',
      kind: 'omnifetch-backup',
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: getSettings(),
      liveRooms: listLiveRooms(),
      analyzeHistory: listAnalyzeHistory(),
      tasks: queue.exportHistory(),
      plugins: pluginStates()
    }
    await fs.promises.writeFile(result.filePath, JSON.stringify(payload, null, 2), 'utf8')
    return {
      ok: true,
      path: result.filePath,
      liveRooms: payload.liveRooms.length,
      history: payload.analyzeHistory.length,
      tasks: payload.tasks.length,
      plugins: Object.keys(payload.plugins).length
    }
  })

  ipcMain.handle('settings:import', async () => {
    const win = getWindow()
    const result = await dialog.showOpenDialog(win ?? undefined!, {
      title: '导入 OmniFetch 设置',
      properties: ['openFile'],
      filters: [{ name: 'JSON 备份', extensions: ['json'] }]
    })
    if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true }
    const target = result.filePaths[0]
    const stat = await fs.promises.stat(target)
    if (stat.size > 30 * 1024 * 1024) throw new Error('备份文件过大（超过 30MB）')
    const data = JSON.parse(await fs.promises.readFile(target, 'utf8')) as {
      kind?: unknown
      settings?: unknown
      liveRooms?: unknown
      analyzeHistory?: unknown
      tasks?: unknown
      plugins?: unknown
    }
    if (data.kind !== undefined && data.kind !== 'omnifetch-backup') {
      throw new Error('不是 OmniFetch 备份文件')
    }
    const hasSettings = Boolean(data.settings) && typeof data.settings === 'object'
    const hasRooms = Array.isArray(data.liveRooms)
    const hasHistory = Array.isArray(data.analyzeHistory)
    const hasTasks = Array.isArray(data.tasks)
    const hasPlugins = Boolean(data.plugins) && typeof data.plugins === 'object'
    if (!hasSettings && !hasRooms && !hasHistory && !hasTasks && !hasPlugins) {
      throw new Error('不是 OmniFetch 备份文件')
    }
    const warnings: string[] = []
    const patch: Partial<Settings> = hasSettings ? pickSettingsChanges(data.settings) : {}
    // 换电脑后原下载目录可能不存在：回退到本机默认目录，避免下载立即失败
    if (typeof patch.downloadDir === 'string' && patch.downloadDir) {
      try {
        if (!fs.statSync(patch.downloadDir).isDirectory()) throw new Error('not a dir')
      } catch {
        warnings.push('备份里的下载目录在本机不存在，已改用默认下载目录')
        patch.downloadDir = defaultDownloadDir()
      }
    }
    if (typeof patch.proxy === 'string' && patch.proxy && !isValidProxy(patch.proxy)) {
      warnings.push('备份里的代理地址格式无效，已跳过')
      delete patch.proxy
    }
    const current = getSettings()
    const next = saveSettings(patch)
    if (next.proxy !== current.proxy) {
      try {
        await applyProxy(next.proxy || '', true)
      } catch (err) {
        warnings.push('代理应用失败：' + (err as Error).message)
      }
    }
    if (next.liveCheckIntervalSec !== current.liveCheckIntervalSec) {
      setLiveCheckIntervalSec(next.liveCheckIntervalSec)
    }
    restartClipboardWatcher(getWindow())
    queue.refreshSettings()
    refreshParseHotkey()
    const liveRooms = hasRooms ? replaceLiveRooms(data.liveRooms) : listLiveRooms()
    const analyzeHistory = hasHistory ? replaceAnalyzeHistory(data.analyzeHistory) : listAnalyzeHistory()
    const importedTasks = hasTasks ? queue.importHistory(data.tasks) : 0
    const plugins = hasPlugins ? applyPluginStates(data.plugins) : listPlugins()
    return {
      ok: true,
      settings: next,
      liveRooms,
      roomCount: liveRooms.length,
      historyCount: analyzeHistory.length,
      taskCount: importedTasks,
      pluginCount: plugins.length,
      warnings
    }
  })

  // ---- 解析记录 ----
  ipcMain.handle('history:list', () => listAnalyzeHistory())
  ipcMain.handle('history:add', (_e, payload: Omit<AnalyzeHistoryEntry, 'id' | 'createdAt' | 'itemCount'>) =>
    addAnalyzeHistory(payload)
  )
  ipcMain.handle('history:remove', (_e, id: string) => removeAnalyzeHistory(String(id || '')))
  ipcMain.handle('history:clear', () => clearAnalyzeHistory())

  ipcMain.handle('engine:status', async (): Promise<EngineStatus> => {
    const ffmpegPath = ffmpegBin()
    const ytdlpPath = ytdlpBin()
    const ffmpegVer = ffmpegPath ? await ffmpegVersion() : undefined
    // yt-dlp 是 PyInstaller 单文件，启动一次要 1-2 秒；缓存起来，启动时不阻塞界面
    let ytdlpVer = ytdlpVersionCache
    if (ytdlpPath && ytdlpVer === undefined && !ytdlpVersionPending) {
      ytdlpVersionPending = true
      const epoch = ytdlpVersionEpoch
      void runProcess(ytdlpPath, ['--version'], 20000)
        .then((res) => {
          if (epoch === ytdlpVersionEpoch) ytdlpVersionCache = res.stdout.trim().split(/\s/)[0] || ''
        })
        .catch(() => {
          if (epoch === ytdlpVersionEpoch) ytdlpVersionCache = ''
        })
        .finally(() => {
          if (epoch === ytdlpVersionEpoch) ytdlpVersionPending = false
        })
    }
    ytdlpVer = ytdlpVersionCache
    return {
      ffmpeg: !!ffmpegPath,
      ytdlp: !!ytdlpPath,
      ffmpegPath,
      ytdlpPath,
      ffmpegVersion: ffmpegVer,
      ytdlpVersion: ytdlpVer
    }
  })

  // 并发解析：每次解析用独立 controller，按 runId 管理；analyze:cancel 可按 id 精确取消。
  // 旧 renderer 不传 runId 时按「取消全部」处理，保持兼容。
  const analysisRuns = new Map<string, AbortController>()

  ipcMain.handle('analyze:cancel', (_e, runId?: string) => {
    const target = typeof runId === 'string' ? runId : ''
    if (target) {
      const controller = analysisRuns.get(target)
      if (!controller) return false
      controller.abort()
      analysisRuns.delete(target)
      return true
    }
    for (const controller of analysisRuns.values()) controller.abort()
    analysisRuns.clear()
    return true
  })

  ipcMain.handle('analyze:urls', async (_e, urls: string[], options?: Partial<AnalyzeOptions>) => {
    const settings = getSettings()
    const clean = (Array.isArray(urls) ? urls : []).map((u) => String(u ?? '').trim()).filter(Boolean).slice(0, 100)
    const win = getWindow()
    const controller = new AbortController()
    const requestedRunId = typeof options?.runId === 'string' ? options.runId.trim() : ''
    // renderer 预先给出 runId 时沿用它，这样解析尚未返回也能按 id 精确取消
    const runId = /^[A-Za-z0-9._-]{8,64}$/.test(requestedRunId) ? requestedRunId : randomUUID()
    analysisRuns.set(runId, controller)
    try {
      const results = await analyzeUrls(clean, {
        deepSniff: options?.deepSniff ?? settings.deepSniff,
        useYtdlp: options?.useYtdlp ?? settings.useYtdlp,
        liveQuality: options?.liveQuality,
        bilibiliDanmaku: settings.bilibiliDanmaku,
        signal: controller.signal,
        onProgress: (p) => {
          try {
            win?.webContents.send('analyze:progress', p)
          } catch {
            /* ignore */
          }
        },
        onResult: (result) => {
          try {
            win?.webContents.send('analyze:result', { runId, result })
          } catch {
            /* ignore */
          }
        }
      })
      // 保持旧返回值（AnalyzeResult[]）不变，把 runId 挂在数组上供新 renderer 精确取消
      return Object.assign(results, { runId })
    } finally {
      // 只清理自己这一次，避免并发解析互相覆盖
      analysisRuns.delete(runId)
    }
  })

  ipcMain.handle('sniff:login', async (_e, url: string) => {
    const target = String(url || '').trim()
    // 登录窗口只允许 https 的公开站点，拒绝 localhost / 内网 IP / 其它协议
    if (!isAllowedLoginUrl(target)) return false
    await openLoginWindow(target)
    // 登录窗口刚关，可能刚写入登录 Cookie：作废缓存，让界面立刻重新判断
    resetLoginSitesCache()
    return true
  })

  // 网盘应用内登录（123 云盘扫码）：二维码在主进程生成，令牌加密落盘
  ipcMain.handle('netdisk:login-start', () => startNetdiskLogin())
  ipcMain.handle('netdisk:login-poll', (_e, uniId: string) => pollNetdiskLogin(String(uniId || '')))
  ipcMain.handle('netdisk:login-state', () => probeNetdiskLoginState())
  ipcMain.handle('netdisk:logout', () => logoutNetdiskLogin())

  ipcMain.handle('tasks:list', () => queue.list())
  ipcMain.handle('tasks:stats', () => queue.stats())
  ipcMain.handle('download:add', (_e, items: ResourceItem[], dir?: string) => {
    const valid = (Array.isArray(items) ? items : []).filter((i) => i && typeof i.url === 'string')
    return queue.addItems(valid, dir)
  })
  ipcMain.handle('download:pause', (_e, id: string) => queue.pause(String(id)))

  /**
   * 直播暂停后继续录制：任务里存的是带 expire/sign 的直链，暂停久了（或重启后）已失效。
   * 继续前先用直播间地址重新解析拿新直链；解析失败（主播暂时离线等）仍用旧地址尝试，
   * 失败时由引擎的「连续连接失败」保护给出明确错误。
   */
  const refreshLiveSourceForResume = async (id: string): Promise<void> => {
    const task = queue.get(id)
    if (!task?.live || !task.liveRoomId) return
    const room = listLiveRooms().find((item) => item.id === task.liveRoomId)
    if (!room) return
    try {
      const results = await analyzeUrls([room.url], {
        deepSniff: true,
        useYtdlp: true,
        liveQuality: room.quality
      })
      const item = (results[0]?.items ?? []).find((entry) => entry.live)
      if (item?.url) queue.refreshLiveSource(id, item.url, item.headers)
    } catch {
      /* 解析失败：保留旧地址继续尝试 */
    }
  }

  ipcMain.handle('download:resume', async (_e, id: string) => {
    const key = String(id)
    await refreshLiveSourceForResume(key)
    return queue.resume(key)
  })
  ipcMain.handle('download:cancel', (_e, id: string) => queue.cancel(String(id)))
  ipcMain.handle('download:stop', (_e, id: string) => queue.stop(String(id)))
  ipcMain.handle('download:remove', (_e, id: string) => queue.remove(String(id)))
  ipcMain.handle('download:clear', () => queue.clearFinished())

  ipcMain.handle('dialog:pickText', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择包含链接的文本文件',
      properties: ['openFile'],
      filters: [
        { name: '文本文件', extensions: ['txt', 'md', 'log', 'csv'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths.length) return ''
    try {
      return fs.readFileSync(result.filePaths[0], 'utf8').slice(0, 2 * 1024 * 1024)
    } catch {
      return ''
    }
  })

  ipcMain.handle('dialog:pickDir', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择下载目录',
      defaultPath: getSettings().downloadDir,
      properties: ['openDirectory', 'createDirectory']
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths.length) return null
    return result.filePaths[0]
  })

  ipcMain.handle('login:sites', () => listLoginSites())

  ipcMain.handle('clipboard:write', (_e, text: string) => {
    try {
      clipboard.writeText(String(text ?? ''))
      return true
    } catch {
      return false
    }
  })
  ipcMain.handle('shell:openPath', async (_e, target: string) => {
    // 只允许打开下载目录 / 用户数据目录里的普通文件或文件夹，拒绝 UNC 与可执行文件
    const p = resolveAllowedLocalPath(target)
    if (!p) return '不允许打开该路径'
    return shell.openPath(p)
  })

  ipcMain.handle('shell:reveal', (_e, target: string) => {
    const raw = String(target || '').trim()
    if (!raw || raw.includes('\0')) return
    const full = path.resolve(raw)
    if (isUncPath(full)) return
    // 与 shell:openPath 同样的范围限制；这里只定位/打开父目录，不做可执行扩展名拦截
    const dirs = [getSettings().downloadDir, app.getPath('userData')]
    if (!dirs.some((dir) => isPathInsideDir(full, dir))) return
    if (fs.existsSync(full)) {
      shell.showItemInFolder(full)
      return
    }
    const dir = path.dirname(full)
    if (dirs.some((item) => isPathInsideDir(dir, item)) && fs.existsSync(dir)) {
      void shell.openPath(dir).catch(() => undefined)
    }
  })

  ipcMain.handle('shell:external', async (_e, url: string) => {
    const target = String(url || '')
    if (!/^https?:/i.test(target)) return false
    await shell.openExternal(target)
    return true
  })

  ipcMain.handle('preview:open', async (_e, item: ResourceItem): Promise<PreviewInfo> => {
    const title = item?.title || '预览'
    if (!item || !item.url) return { type: 'unsupported', title, note: '缺少资源地址' }
    if (item.engine === 'torrent') {
      return { type: 'unsupported', title, note: 'BT 种子文件需要下载后播放', externalUrl: item.pageUrl }
    }
    const referer = item.pageUrl ?? ''
    const externalUrl = item.pageUrl ?? item.url
    await previewEndpoint()
    const variant = item.variants?.find((v) => v.id === item.selectedVariantId) ?? item.variants?.[0]

    if (item.engine === 'hls') {
      const playlistUrl = variant?.url ?? item.url
      return {
        type: 'hls',
        src: previewUrl(playlistUrl, '/hls', referer),
        title,
        note: 'HLS 流预览（自动解密）',
        externalUrl
      }
    }
    if (item.engine === 'dash' || item.engine === 'ytdlp' || item.engine === 'merge') {
      return {
        type: 'unsupported',
        title,
        note:
          item.engine === 'dash'
            ? 'DASH 流由音视频双轨组成，需下载后合并播放'
            : item.engine === 'merge'
              ? '该条目是「视频 + 音轨」自动配对，下载后才会合并成带声音的成品'
              : '站点视频需要合并音视频轨，下载后即可播放',
        externalUrl
      }
    }
    if (item.kind === 'image') {
      return { type: 'image', src: previewUrl(item.url, '/file', referer), title, externalUrl }
    }
    if (item.kind === 'audio') {
      return { type: 'audio', src: previewUrl(item.url, '/file', referer), title, note: '在线试听', externalUrl }
    }
    if (item.kind === 'video') {
      const playable = ['mp4', 'webm', 'm4v', 'mov', 'ogv'].includes(item.ext)
      if (playable) {
        return { type: 'video', src: previewUrl(item.url, '/file', referer), title, note: '在线播放', externalUrl }
      }
      const hint =
        item.ext === 'mkv'
          ? 'MKV 容器无法在应用内播放：可下载后在本地播放器打开，或在卡片上把输出格式改为 MP4 再下载/预览'
          : '该格式（.' + item.ext + '）无法在应用内播放，请下载后使用本地播放器'
      return { type: 'unsupported', title, note: hint, externalUrl }
    }
    if (item.kind === 'document' || item.kind === 'subtitle' || item.kind === 'code') {
      if (item.ext === 'pdf') {
        return { type: 'pdf', src: previewUrl(item.url, '/file', referer), title, externalUrl }
      }
      if (['txt', 'md', 'json', 'xml', 'csv', 'srt', 'ass', 'ssa', 'vtt', 'lrc', 'm3u8', 'mpd', 'html', 'htm', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'css', 'scss', 'less', 'vue', 'svelte', 'map', 'svg'].includes(item.ext)) {
        try {
          // 文本预览直接在主进程拉取，必须和本地预览代理一样做 SSRF 校验，
          // 否则页面里指向 127.0.0.1 / 内网的链接会带着登录 Cookie 被读取并回显
          await assertPreviewTarget(item.url)
          const text = await fetchTextPreview(item.url, referer, 2 * 1024 * 1024)
          return { type: 'text', text: text.slice(0, 400000), ext: item.ext, title, note: '文本预览', externalUrl }
        } catch (err) {
          return { type: 'unsupported', title, note: '文本加载失败：' + (err as Error).message, externalUrl }
        }
      }
      return { type: 'unsupported', title, note: '该文档格式暂不支持应用内预览，请下载后查看', externalUrl }
    }
    return { type: 'unsupported', title, note: '该类型暂不支持预览', externalUrl }
  })

  ipcMain.handle('file:exists', (_e, target: string) => {
    try {
      // 与 shell:openPath 同样的范围限制，避免 renderer 拿它探测本机任意路径
      const p = resolveAllowedLocalPath(target)
      return p ? fs.existsSync(p) : false
    } catch {
      return false
    }
  })
}
