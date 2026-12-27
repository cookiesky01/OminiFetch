// 解析内核（yt-dlp）在线更新：从 GitHub releases 拉取官方 yt-dlp.exe，
// 校验 SHA-256 后写入 userData/core-update，重启或下次解析时优先使用。
// 参考 link-downloader 的 core_update.py：稳定版 / 预览版通道、检查、自动下载、恢复内置。

import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { app } from 'electron'
import { requestBuffer } from './util/net'
import { getSettings } from './settings'

const execFileAsync = promisify(execFile)

export type CoreChannel = 'stable' | 'nightly'

export interface CoreUpdateInfo {
  current: string
  latest: string
  hasUpdate: boolean
  channel: CoreChannel
  /** 已下载待生效的版本 */
  pending?: string
  downloadUrl?: string
  sha256?: string
  notes?: string
  checkFailed?: boolean
  activeOverride: boolean
}

const REPO = 'yt-dlp/yt-dlp'
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`
const API_PREVIEW = `https://api.github.com/repos/${REPO}/releases`

/** 内核只允许从 GitHub 官方地址下载 */
function isTrustedCoreUrl(raw: string): boolean {
  try {
    const url = new URL(String(raw || ''))
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return host === 'github.com' || host === 'objects.githubusercontent.com'
  } catch {
    return false
  }
}

/** 下载互斥：避免重复下载 / rename 竞争覆盖内核；在途时复用同一个 Promise 而不是报错 */
let activeDownload: Promise<{ ok: boolean; version?: string; error?: string; alreadyUpToDate?: boolean }> | null = null
/**
 * 记录近期 checkCoreUpdate 返回过的可信 (url, sha256) → 版本。
 * 用 Map 而不是单一「最后一次」：后台自动检查与手动检查并发时不会互相覆盖/清空，
 * 避免「内核信息与最近一次检查结果不一致」的误报。
 */
const checkedDownloads = new Map<string, { version: string; at: number }>()
const CHECKED_TTL = 30 * 60 * 1000

function downloadKey(url: string, sha256: string): string {
  return url + '\n' + sha256
}

function rememberCheckedDownload(url: string, sha256: string, version: string): void {
  if (!url || !sha256) return
  const now = Date.now()
  for (const [key, value] of checkedDownloads) {
    if (now - value.at > CHECKED_TTL) checkedDownloads.delete(key)
  }
  checkedDownloads.set(downloadKey(url, sha256), { version, at: now })
}

interface GhAsset {
  name: string
  browser_download_url: string
  size: number
  digest?: string
}

interface GhRelease {
  tag_name: string
  name?: string
  body?: string
  prerelease: boolean
  assets: GhAsset[]
}

function overrideDir(): string {
  return path.join(app.getPath('userData'), 'core-update')
}

function overrideExe(): string {
  return path.join(overrideDir(), 'yt-dlp.exe')
}

function versionFile(): string {
  return path.join(overrideDir(), 'version.json')
}

function resetMark(): string {
  return path.join(overrideDir(), '.reset')
}

interface VersionMeta {
  version: string
  channel: CoreChannel
}

function readMeta(): VersionMeta | null {
  try {
    const data = JSON.parse(fs.readFileSync(versionFile(), 'utf8')) as VersionMeta
    return data?.version ? data : null
  } catch {
    return null
  }
}

/**
 * 版本号缓存：yt-dlp 是 PyInstaller 单文件，冷启动一次要 1–3 秒。
 * 原来用 execFileSync 同步取版本号，每次打开「设置」都会把主进程整个卡住几秒
 * （设置页挂载时会调 core:status），界面表现为侧边栏点不动。改成异步 + 缓存。
 */
const VERSION_TTL = 10 * 60 * 1000
const versionCache = new Map<string, { value: string; at: number }>()

function clearVersionCache(): void {
  versionCache.clear()
}

async function readVersion(bin: string): Promise<string> {
  const cached = versionCache.get(bin)
  if (cached && Date.now() - cached.at < VERSION_TTL) return cached.value
  let value = ''
  try {
    const { stdout } = await execFileAsync(bin, ['--version'], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true
    })
    value = String(stdout).trim()
  } catch {
    value = ''
  }
  versionCache.set(bin, { value, at: Date.now() })
  return value
}

/** 当前正在使用的内核版本（更新版优先） */
export async function currentCoreVersion(): Promise<string> {
  if (!fs.existsSync(resetMark())) {
    const meta = readMeta()
    // 覆盖版直接读版本文件，不需要启动进程
    if (meta && fs.existsSync(overrideExe())) return meta.version
  }
  const { ytdlpBin } = require('./engines/ytdlp') as typeof import('./engines/ytdlp')
  const bin = ytdlpBin()
  if (!bin) return ''
  return readVersion(bin)
}

export async function bundledCoreVersion(): Promise<string> {
  const { resolveBin } = require('./paths') as typeof import('./paths')
  const bin = resolveBin('yt-dlp.exe') || resolveBin('yt-dlp')
  if (!bin) return ''
  return readVersion(bin)
}

/** 是否有在线更新版本在使用 */
export function coreOverrideActive(): boolean {
  return !fs.existsSync(resetMark()) && !!readMeta() && fs.existsSync(overrideExe())
}

/** 待生效（已下载但还没重启）的版本：在线内核由 ytdlpBin 立即优先使用，不存在待生效状态 */
export function pendingCoreVersion(): string | undefined {
  return undefined
}

function isPrerelease(version: string): boolean {
  return /[-.](dev|pre|alpha|beta|rc)\d*/i.test(version) || /\.dev\d+/i.test(version)
}

function compare(a: string, b: string): number {
  const norm = (v: string) => String(v).replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0)
  const aa = norm(a)
  const bb = norm(b)
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    const d = (aa[i] ?? 0) - (bb[i] ?? 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

function pickAsset(release: GhRelease): GhAsset | undefined {
  return release.assets.find((a) => /^yt-dlp(_x86)?\.exe$/i.test(a.name) && !/arm64/i.test(a.name))
}

function toInfo(release: GhRelease, channel: CoreChannel, current: string): CoreUpdateInfo {
  const asset = pickAsset(release)
  const latest = String(release.tag_name || '').replace(/^v/i, '')
  return {
    current,
    latest,
    hasUpdate: compare(latest, current) > 0,
    channel,
    pending: pendingCoreVersion(),
    downloadUrl: asset?.browser_download_url,
    sha256: asset?.digest?.replace(/^sha256:/i, '') || undefined,
    notes: release.body ? String(release.body).slice(0, 2000) : release.name,
    activeOverride: coreOverrideActive()
  }
}

/** 检查内核更新（稳定版用 latest，预览版取最新 release 含 nightly） */
export async function checkCoreUpdate(channel?: CoreChannel, force = false): Promise<CoreUpdateInfo> {
  const ch = channel ?? (getSettings().coreChannel || 'stable')
  const current = await currentCoreVersion()
  const api = ch === 'nightly' ? API_PREVIEW + '?per_page=1' : API_LATEST
  try {
    const res = await requestBuffer(api, {
      timeoutMs: 15000,
      maxBytes: 2 * 1024 * 1024,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'OmniFetch-core-update',
        'Cache-Control': force ? 'no-cache' : 'default'
      }
    })
    if (res.status !== 200) throw new Error('GitHub API HTTP ' + res.status)
    const data = JSON.parse(res.body.toString('utf8')) as GhRelease | GhRelease[]
    const release = Array.isArray(data) ? data[0] : data
    if (!release?.tag_name) throw new Error(' GitHub 未返回版本信息')
    const info = toInfo(release, ch, current)
    // 记录本次检查结果：下载时只接受这里返回过的地址与哈希，防止 renderer 伪造
    if (info.downloadUrl && info.sha256) {
      rememberCheckedDownload(info.downloadUrl, info.sha256.toLowerCase(), info.latest)
    }
    return info
  } catch (err) {
    return {
      current,
      latest: current,
      hasUpdate: false,
      channel: ch,
      pending: pendingCoreVersion(),
      checkFailed: true,
      notes: '检查内核更新失败：' + (err as Error).message,
      activeOverride: coreOverrideActive()
    }
  }
}

type CoreProgress = (received: number, total: number) => void
const progressListeners = new Set<CoreProgress>()

export interface CoreDownloadResult {
  ok: boolean
  version?: string
  error?: string
  /** 目标版本已安装，无需重复下载（不算失败） */
  alreadyUpToDate?: boolean
}

/** 下载并校验新内核，写入 userData 覆盖目录。返回是否成功。 */
export async function downloadCoreUpdate(
  info: CoreUpdateInfo,
  onProgress?: CoreProgress
): Promise<CoreDownloadResult> {
  if (onProgress) progressListeners.add(onProgress)
  try {
    // 后台自动下载与设置页手动下载并发时复用同一个任务，不再报「正在下载中」的失败弹窗
    if (activeDownload) return activeDownload
    const task = (async (): Promise<CoreDownloadResult> => {
      if (!info.downloadUrl) return { ok: false, error: '这个版本没有可下载的 yt-dlp.exe' }
      const url = String(info.downloadUrl)
      // 只允许 GitHub 官方地址，防止 renderer 传入任意 URL（含内网 SSRF）
      if (!isTrustedCoreUrl(url)) return { ok: false, error: '内核下载地址不受信任（只允许 GitHub 官方地址）' }
      // sha256 必须存在，否则无法确认下载内容就是发布包
      const sha256 = typeof info.sha256 === 'string' ? info.sha256.trim().toLowerCase() : ''
      if (!/^[a-f0-9]{64}$/.test(sha256)) {
        return { ok: false, error: '缺少内核 SHA-256 校验值，已拒绝下载（请先检查更新）' }
      }
      // 只接受 checkCoreUpdate 最近返回过的地址与哈希，防止 renderer 伪造
      const checked = checkedDownloads.get(downloadKey(url, sha256))
      if (!checked || checked.version !== info.latest || Date.now() - checked.at > CHECKED_TTL) {
        return { ok: false, error: '内核信息与检查结果不一致，请重新检查更新' }
      }
      // 已安装目标版本（后台自动下载刚完成等）：直接返回成功，不弹下载失败
      const meta = readMeta()
      if (!fs.existsSync(resetMark()) && meta?.version === info.latest && fs.existsSync(overrideExe())) {
        return { ok: true, version: info.latest, alreadyUpToDate: true }
      }
      const dir = overrideDir()
      const tmp = path.join(dir, 'yt-dlp.exe.download')
      try {
        fs.mkdirSync(dir, { recursive: true })
        const res = await requestBuffer(url, {
          timeoutMs: 180000,
          maxBytes: 100 * 1024 * 1024,
          headers: { 'User-Agent': 'OmniFetch-core-update' }
        })
        if (res.status !== 200) throw new Error('下载失败 HTTP ' + res.status)
        const body = res.body
        for (const cb of progressListeners) cb(body.length, body.length)
        // 基本有效性检查：MZ 头（Windows 可执行文件）
        if (body.length < 1024 * 1024 || body[0] !== 0x4d || body[1] !== 0x5a) {
          throw new Error('下载的文件不是有效的 yt-dlp.exe')
        }
        // SHA-256 必须校验通过（缺失/不一致都拒绝安装）
        const digest = crypto.createHash('sha256').update(body).digest('hex')
        if (digest !== sha256) {
          throw new Error('内核文件校验不通过（可能下载不完整或被改动），已放弃安装')
        }
        fs.writeFileSync(tmp, body)
        fs.renameSync(tmp, overrideExe())
        fs.writeFileSync(versionFile(), JSON.stringify({ version: info.latest, channel: info.channel }, null, 2), 'utf8')
        try {
          fs.unlinkSync(resetMark())
        } catch {
          /* ignore */
        }
        // 内核文件换了，缓存的版本号作废
        clearVersionCache()
        return { ok: true, version: info.latest }
      } catch (err) {
        try {
          fs.rmSync(tmp, { force: true })
        } catch {
          /* ignore */
        }
        return { ok: false, error: (err as Error).message }
      }
    })()
    activeDownload = task
    return await task.finally(() => {
      if (activeDownload === task) activeDownload = null
    })
  } finally {
    if (onProgress) progressListeners.delete(onProgress)
  }
}

/** 恢复为内置内核：标记 .reset，下次启动生效（保留文件到下次启动再删，避免运行中混用） */
export function resetCore(): void {
  try {
    fs.writeFileSync(resetMark(), String(Date.now()), 'utf8')
    clearVersionCache()
    checkedDownloads.clear()
  } catch {
    /* ignore */
  }
}

/** 启动时清理：如果标记了恢复，删掉更新包，回到内置版本 */
export function applyPendingCoreReset(): void {
  try {
    if (!fs.existsSync(resetMark())) return
    fs.rmSync(overrideDir(), { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

/** 供 ytdlpBin 使用：返回当前可用的内核路径（更新版优先） */
export function resolveActiveCoreBin(): string {
  if (coreOverrideActive() && fs.existsSync(overrideExe())) return overrideExe()
  const { resolveBin } = require('./paths') as typeof import('./paths')
  return resolveBin(process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
}

export function coreUpdateDir(): string {
  return overrideDir()
}
