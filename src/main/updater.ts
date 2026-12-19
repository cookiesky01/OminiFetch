import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { UpdateInfo } from '../shared/types'
import { requestBuffer } from './util/net'
import { getSettings } from './settings'
import { RELEASES_API, cleanReleaseNotes, isNewerVersion, normalizeVersion, parseGithubRelease } from './util/updateCheck'

interface RemoteUpdate {
  version?: string
  url?: string
  notes?: string
  releaseDate?: string
  extractCode?: string
  installer?: string
  sha256?: string
  force?: boolean
  mirror?: string
  mirrors?: string[]
}

/** UpdateInfo 允许带安装包的 SHA-256（update.json 可选提供） */
export type UpdateInfoWithHash = UpdateInfo & { sha256?: string }

/**
 * 主进程最近一次检查得到的更新信息。
 * 更新下载/安装只能引用这里记录的值，renderer 传来的 sha256/mirrors/localPath 一律不作为信任依据。
 */
let trustedUpdate: UpdateInfoWithHash | null = null

export function getTrustedUpdateInfo(): UpdateInfoWithHash | null {
  return trustedUpdate
}

function rememberTrustedUpdate(info: UpdateInfoWithHash): UpdateInfoWithHash {
  trustedUpdate = info
  return info
}

export const FALLBACK_DOWNLOAD_URL = 'https://pan.baidu.com/s/1kwmaVx1uF_gL2PbgaaHgLw?pwd=2026'
export const FALLBACK_EXTRACT_CODE = '2026'

const SOURCES = [
  process.env.OMNI_UPDATE_URL,
  'https://omnifetch.cookiesky.cn/update.json',
  'https://cookiesky01.github.io/OminiFetch/update.json',
  'https://cdn.jsdelivr.net/gh/cookiesky01/OminiFetch@main/update.json',
  'https://fastly.jsdelivr.net/gh/cookiesky01/OminiFetch@main/update.json',
  'https://raw.githubusercontent.com/cookiesky01/OminiFetch/main/update.json',
  'https://cookiesky.cn/omnifetch/update.json'
].filter((value): value is string => typeof value === 'string' && value.length > 0)

const CACHE_TTL_MS = 2 * 60 * 60 * 1000
const MANUAL_COOLDOWN_MS = 60 * 1000
const CACHE_FILE = 'update-cache.json'
/** 安装包最小大小（1MB），过小的一律视为下载不完整 */
const MIN_INSTALLER_BYTES = 1024 * 1024
let lastManualCheckAt = 0
/** 最近一次 checkForUpdate 在本地目录发现的安装包路径（main 进程自己发现，可信） */
let lastLocalInstallerPath = ''

/** 固定可信下载域：GitHub 官方资源 + update.json 的多源归属域 + 已知 GitHub 加速镜像 */
const STATIC_TRUSTED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'pan.baidu.com',
  'omnifetch.cookiesky.cn',
  'cookiesky.cn',
  'cookiesky01.github.io',
  'cdn.jsdelivr.net',
  'fastly.jsdelivr.net',
  'ghproxy.net',
  'gh-proxy.com',
  'ghfast.top',
  'mirror.ghproxy.com'
])
/** 最近一次 update.json 清单里声明过的下载地址（镜像域名只有被清单声明过才信任） */
let manifestUrls = new Set<string>()

function rememberManifestUrls(info: UpdateInfo | null | undefined): void {
  const urls = new Set<string>()
  if (info) {
    for (const raw of [info.url, info.mirror, ...(info.mirrors ?? [])]) {
      if (typeof raw !== 'string' || !raw) continue
      try {
        const url = new URL(raw)
        if (url.protocol === 'https:') urls.add(url.href)
      } catch {
        /* 忽略非法链接 */
      }
    }
  }
  manifestUrls = urls
}

/** 更新包 / 镜像地址必须是 https，且 host 属于可信域或 update.json 清单声明过的地址 */
export function isTrustedUpdateUrl(raw: unknown): boolean {
  try {
    const url = new URL(String(raw ?? ''))
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    if (!STATIC_TRUSTED_HOSTS.has(host) && !manifestUrls.has(url.href)) return false
    let decodedPath = url.pathname
    try {
      decodedPath = decodeURIComponent(url.pathname)
    } catch {
      /* 保留原始 path */
    }
    const lowerPath = decodedPath.toLowerCase()
    switch (host) {
      case 'github.com':
        return lowerPath.startsWith('/cookiesky01/ominifetch/')
      case 'api.github.com':
        return lowerPath.startsWith('/repos/cookiesky01/ominifetch/')
      case 'raw.githubusercontent.com':
      case 'codeload.github.com':
        return lowerPath.startsWith('/cookiesky01/ominifetch/')
      case 'cookiesky01.github.io':
        return lowerPath.startsWith('/ominifetch/')
      case 'cdn.jsdelivr.net':
      case 'fastly.jsdelivr.net':
        return lowerPath.startsWith('/gh/cookiesky01/ominifetch@') || lowerPath.startsWith('/gh/cookiesky01/ominifetch/')
      case 'ghproxy.net':
      case 'gh-proxy.com':
      case 'ghfast.top':
      case 'mirror.ghproxy.com':
        return url.href.toLowerCase().includes('github.com/cookiesky01/ominifetch/')
      case 'objects.githubusercontent.com':
      case 'pan.baidu.com':
      case 'omnifetch.cookiesky.cn':
      case 'cookiesky.cn':
        return true
      default:
        // 不在静态白名单里的域名必须由 update.json 明确声明
        return manifestUrls.has(url.href)
    }
  } catch {
    return false
  }
}

interface UpdateCache {
  checkedAt: number
  info: UpdateInfo
}

function installDir(): string {
  if (process.env.PORTABLE_EXECUTABLE_DIR) return process.env.PORTABLE_EXECUTABLE_DIR
  try {
    return app.isPackaged ? path.dirname(app.getPath('exe')) : process.cwd()
  } catch {
    return process.cwd()
  }
}

function cachePath(): string {
  // 更新缓存优先放在安装目录（便携版随包走），不写系统用户缓存
  return path.join(installDir(), CACHE_FILE)
}

function fallbackCachePath(): string {
  // 安装目录不可写（如 Program Files 下）时回退到用户数据目录
  return path.join(app.getPath('userData'), CACHE_FILE)
}

function readCache(): UpdateCache | null {
  for (const file of [cachePath(), fallbackCachePath()]) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as UpdateCache
      if (!data || typeof data.checkedAt !== 'number' || !data.info?.latest) continue
      return data
    } catch {
      /* 尝试下一个位置 */
    }
  }
  return null
}

function writeCache(info: UpdateInfo): void {
  const payload = JSON.stringify({ checkedAt: Date.now(), info }, null, 2)
  for (const file of [cachePath(), fallbackCachePath()]) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, payload, 'utf8')
      fs.renameSync(tmp, file)
      return
    } catch {
      /* 安装目录不可写时回退 userData 目录 */
    }
  }
}

function fileSha256(file: string): string {
  try {
    const hash = crypto.createHash('sha256')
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

function localDirs(): string[] {
  const dirs = new Set<string>()
  try {
    dirs.add(getSettings().downloadDir)
  } catch {
    /* ignore */
  }
  try {
    dirs.add(path.dirname(app.getPath('exe')))
  } catch {
    /* ignore */
  }
  try {
    dirs.add(app.getPath('downloads'))
  } catch {
    /* ignore */
  }
  return [...dirs].filter(Boolean)
}

/** 更新源不可用时，也能发现用户已下载/手动放进目录的安装包（必须命中清单哈希才可信） */
function findLocalInstaller(current: string, cached?: UpdateInfo): UpdateInfo | null {
  const cachedSha256 = (cached as UpdateInfoWithHash | undefined)?.sha256
  const expectedSha256 = typeof cachedSha256 === 'string' ? cachedSha256.trim().toLowerCase() : ''
  // 没有可信哈希时无法确认本地同名 exe 的来源，宁可回退网盘/手动下载
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
    lastLocalInstallerPath = ''
    return null
  }
  let best: { version: string; file: string; sha256: string } | null = null
  for (const dir of localDirs()) {
    let names: string[] = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const match = /^OmniFetch-(.+)-Setup\.exe$/i.exec(name)
      if (!match) continue
      const version = match[1]
      if (!isNewerVersion(version, current)) continue
      const file = path.join(dir, name)
      try {
        const stat = fs.statSync(file)
        if (!stat.isFile() || stat.size < MIN_INSTALLER_BYTES) continue
      } catch {
        continue
      }
      // 本地文件必须与可信清单的 sha256 完全一致才允许复用（对不上直接忽略）
      if (fileSha256(file) !== expectedSha256) continue
      if (!best || isNewerVersion(version, best.version)) best = { version, file, sha256: expectedSha256 }
    }
  }
  if (!best) {
    lastLocalInstallerPath = ''
    return null
  }
  lastLocalInstallerPath = best.file
  const info: UpdateInfoWithHash = {
    current,
    latest: best.version,
    hasUpdate: true,
    url: FALLBACK_DOWNLOAD_URL,
    extractCode: FALLBACK_EXTRACT_CODE,
    installer: path.basename(best.file),
    localPath: best.file,
    force: cached?.latest === best.version ? Boolean(cached.force) : false,
    notes: '发现本地安装包，可直接安装，无需联网下载',
    source: 'local'
  }
  info.sha256 = best.sha256
  return info
}

/** 供 ipc 使用：只有 main 进程刚刚发现的本地安装包才允许 renderer 引用其路径 */
export function knownLocalInstallerPath(): string {
  return lastLocalInstallerPath
}

function withCurrent(cached: UpdateInfo, current: string): UpdateInfo {
  return {
    ...cached,
    current,
    hasUpdate: isNewerVersion(cached.latest, current),
    cached: true,
    checkFailed: false
  }
}

function manifestToUpdate(data: RemoteUpdate, latest: string, current: string, source: string): UpdateInfoWithHash {
  const info: UpdateInfoWithHash = {
    current,
    latest,
    hasUpdate: isNewerVersion(latest, current),
    url: typeof data.url === 'string' && data.url ? data.url : FALLBACK_DOWNLOAD_URL,
    notes: cleanReleaseNotes(data.notes),
    releaseDate: typeof data.releaseDate === 'string' ? data.releaseDate : undefined,
    extractCode: typeof data.extractCode === 'string' && data.extractCode ? data.extractCode : FALLBACK_EXTRACT_CODE,
    installer: typeof data.installer === 'string' && data.installer ? data.installer : undefined,
    force: Boolean(data.force),
    mirror: typeof data.mirror === 'string' && data.mirror ? data.mirror : undefined,
    mirrors: Array.isArray(data.mirrors) ? data.mirrors.filter((url): url is string => typeof url === 'string' && Boolean(url)) : undefined,
    source
  }
  const hash = typeof data.sha256 === 'string' ? data.sha256.trim().toLowerCase() : ''
  if (/^[a-f0-9]{64}$/.test(hash)) info.sha256 = hash
  return info
}

/** 并发拉取所有 update.json 镜像，按 SOURCES 顺序取第一个有效清单（每个最多 8 秒） */
async function fetchManifestUpdate(current: string): Promise<UpdateInfoWithHash | null> {
  const results = await Promise.all(
    SOURCES.map(async (source) => {
      try {
        const response = await requestBuffer(source, {
          timeoutMs: 8000,
          maxBytes: 512 * 1024,
          headers: {
            'Cache-Control': 'no-cache',
            Accept: 'application/vnd.github.raw+json, application/json, */*'
          }
        })
        if (response.status !== 200) return null
        const data = JSON.parse(response.body.toString('utf8')) as RemoteUpdate
        const latest = normalizeVersion(data?.version)
        if (!latest) return null
        return manifestToUpdate(data, latest, current, source)
      } catch {
        return null
      }
    })
  )
  for (const info of results) {
    if (!info) continue
    rememberManifestUrls(info)
    return info
  }
  return null
}

/** 以 GitHub Releases API 为第一数据源：真实 tag + 实际资产 + GitHub 计算的 sha256 digest */
async function fetchGithubRelease(current: string): Promise<UpdateInfoWithHash | null> {
  try {
    const response = await requestBuffer(RELEASES_API, {
      timeoutMs: 12000,
      maxBytes: 512 * 1024,
      headers: {
        'Cache-Control': 'no-cache',
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      }
    })
    if (response.status !== 200) return null
    const parsed = parseGithubRelease(JSON.parse(response.body.toString('utf8')))
    if (!parsed) return null
    const info: UpdateInfoWithHash = {
      current,
      latest: parsed.version,
      hasUpdate: isNewerVersion(parsed.version, current),
      url: parsed.url,
      notes: parsed.notes,
      releaseDate: parsed.releaseDate,
      installer: parsed.installer,
      mirror: parsed.mirrors[0],
      mirrors: [...parsed.mirrors, parsed.url],
      force: false,
      source: 'github-release'
    }
    if (parsed.sha256) info.sha256 = parsed.sha256
    return info
  } catch {
    return null
  }
}

/** 等待 promise，超时返回 null（用于让 update.json 只做可选补充，不拖慢 GitHub 检查） */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      done = true
      resolve(null)
    }, ms)
    promise.then(
      (value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(null)
      }
    )
  })
}

/** 同版本 release 与 update.json 合并：清单只补缺失的 sha256 / 镜像 / 强制更新标记，下载直链仍以 Release 资产为准 */
export function mergeReleaseManifest(release: UpdateInfoWithHash, manifest: UpdateInfoWithHash): UpdateInfoWithHash {
  const merged: UpdateInfoWithHash = { ...release }
  // GitHub Release 资产自带的 digest 优先；manifest 仅在 Release 没有摘要时补充，不能覆盖
  if (!merged.sha256 && manifest.sha256) merged.sha256 = manifest.sha256
  if (manifest.extractCode) merged.extractCode = manifest.extractCode
  if (!merged.notes && manifest.notes) merged.notes = manifest.notes
  merged.force = Boolean(manifest.force)
  const urls: string[] = []
  const push = (value: string | undefined): void => {
    if (typeof value === 'string' && value && !urls.includes(value)) urls.push(value)
  }
  for (const url of release.mirrors ?? []) push(url)
  push(manifest.mirror)
  for (const url of manifest.mirrors ?? []) push(url)
  push(release.url)
  push(manifest.url)
  merged.mirror = urls[0]
  merged.mirrors = urls
  merged.source = 'github-release+update.json'
  return merged
}

export async function checkForUpdate(force = false): Promise<UpdateInfo> {
  if (force) {
    const remain = MANUAL_COOLDOWN_MS - (Date.now() - lastManualCheckAt)
    if (remain > 0) {
      throw new Error('手动检查更新每分钟只能一次，请 ' + Math.ceil(remain / 1000) + ' 秒后再试')
    }
  }
  const current = app.getVersion()
  const cached = readCache()
  rememberManifestUrls(cached?.info)
  if (!force && cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) {
    return rememberTrustedUpdate(withCurrent(cached.info, current))
  }

  // 软件版本以 GitHub Releases 的 latest 为准；update.json 作为备用源和补充（sha256 / force / 镜像）。
  const manifestPromise = fetchManifestUpdate(current).catch(() => null)
  const releaseInfo = await fetchGithubRelease(current)
  const manifestInfo = releaseInfo ? await settleWithin(manifestPromise, 1500) : await manifestPromise
  let info: UpdateInfoWithHash | null = null
  if (releaseInfo) {
    if (manifestInfo && isNewerVersion(manifestInfo.latest, releaseInfo.latest)) info = manifestInfo
    else if (manifestInfo && manifestInfo.latest === releaseInfo.latest) info = mergeReleaseManifest(releaseInfo, manifestInfo)
    else info = releaseInfo
  } else {
    info = manifestInfo
  }
  if (info) {
    rememberManifestUrls(info)
    writeCache(info)
    rememberTrustedUpdate(info)
    // 手动检查成功（拿到有效结果）后才写冷却时间，失败可立即重试
    if (force) lastManualCheckAt = Date.now()
    return info
  }

  // 远程源都不可用时，才退回本地安装包 / 旧缓存 / 网盘入口
  const local = findLocalInstaller(current, cached?.info)
  if (local) {
    rememberTrustedUpdate(local)
    if (force) lastManualCheckAt = Date.now()
    return local
  }
  if (cached) return rememberTrustedUpdate(withCurrent(cached.info, current))
  return rememberTrustedUpdate({
    current,
    latest: current,
    hasUpdate: false,
    url: FALLBACK_DOWNLOAD_URL,
    extractCode: FALLBACK_EXTRACT_CODE,
    notes: '更新源暂不可达，可手动下载最新版',
    checkFailed: true,
    source: 'fallback'
  })
}
