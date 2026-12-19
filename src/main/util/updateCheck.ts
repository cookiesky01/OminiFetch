// 应用更新检查的纯逻辑（不依赖 Electron，便于单测）：
// 版本比较、GitHub Releases 资产解析、更新说明清理。

export const UPDATE_REPO = 'cookiesky01/OminiFetch'
export const RELEASES_API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`

export interface GithubReleaseAsset {
  name?: string
  browser_download_url?: string
  size?: number
  digest?: string
}

export interface GithubRelease {
  tag_name?: string
  body?: string
  draft?: boolean
  prerelease?: boolean
  published_at?: string
  assets?: GithubReleaseAsset[]
}

export interface ParsedGithubRelease {
  version: string
  /** 安装包 GitHub 直链 */
  url: string
  installer: string
  sha256?: string
  notes?: string
  releaseDate?: string
  /** 安装包加速镜像（仅 https 可信代理），不含直链 */
  mirrors: string[]
}

const VERSION_RE = /^\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/
const ASSET_RE = /^OmniFetch-([0-9A-Za-z][0-9A-Za-z._-]*)-Setup\.exe$/i
const MIN_INSTALLER_BYTES = 1024 * 1024
const MAX_NOTES_LENGTH = 1500

/** 规范化版本号：去 v 前缀并校验格式；非法返回空串 */
export function normalizeVersion(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const value = raw.trim().replace(/^v/i, '')
  return VERSION_RE.test(value) ? value : ''
}

function splitVersion(value: string): { core: number[]; pre: string } {
  const clean = value.replace(/^v/i, '')
  const dash = clean.indexOf('-')
  const core = dash >= 0 ? clean.slice(0, dash) : clean
  return {
    core: core.split('.').map((part) => Number.parseInt(part, 10) || 0),
    pre: dash >= 0 ? clean.slice(dash + 1) : ''
  }
}

/** 比较版本号：latest > current 返回 1；支持 1.7.1 / 1.7.1-beta.2（预发布低于正式版） */
export function compareVersions(latest: string, current: string): number {
  const a = splitVersion(latest)
  const b = splitVersion(current)
  const length = Math.max(a.core.length, b.core.length)
  for (let i = 0; i < length; i++) {
    const left = a.core[i] ?? 0
    const right = b.core[i] ?? 0
    if (left !== right) return left > right ? 1 : -1
  }
  if (!a.pre && !b.pre) return 0
  if (!a.pre) return 1
  if (!b.pre) return -1
  return a.pre.localeCompare(b.pre, undefined, { numeric: true })
}

/** 任一版本不合法时返回 false，避免把奇怪的文件名当更新 */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = normalizeVersion(latest)
  const b = normalizeVersion(current)
  if (!a || !b) return false
  return compareVersions(a, b) > 0
}

export function cleanReleaseNotes(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim()
  if (!text) return undefined
  return text.length > MAX_NOTES_LENGTH ? text.slice(0, MAX_NOTES_LENGTH).trimEnd() + '…' : text
}

function releaseMirrors(assetUrl: string): string[] {
  // 与 update.json 中使用的加速入口保持一致；下载前仍会经过 isTrustedUpdateUrl 白名单校验
  return ['ghproxy.net', 'gh-proxy.com', 'ghfast.top'].map((host) => `https://${host}/${assetUrl}`)
}

function assetUrlAllowed(raw: string): boolean {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return false
    if (url.hostname.toLowerCase() !== 'github.com') return false
    return new RegExp(`^/${UPDATE_REPO}/releases/download/`, 'i').test(url.pathname)
  } catch {
    return false
  }
}

/**
 * 解析 GitHub `releases/latest` 响应：
 * - 忽略草稿 / 预发布（latest 接口本身也不会返回预发布）
 * - 只接受本仓库的 OmniFetch-<version>-Setup.exe 资产
 * - 资产版本必须与 tag 版本一致，避免 tag 与文件对不上时误报更新
 * - 优先使用资产自带的 sha256 digest（GitHub 新版本 API 会返回）
 */
export function parseGithubRelease(raw: unknown): ParsedGithubRelease | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as GithubRelease
  if (data.draft === true || data.prerelease === true) return null
  const tagVersion = normalizeVersion(data.tag_name)
  const assets = Array.isArray(data.assets) ? data.assets : []
  const candidates: Array<{ name: string; version: string; url: string; digest: string }> = []
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue
    const name = typeof asset.name === 'string' ? asset.name.trim() : ''
    const match = ASSET_RE.exec(name)
    if (!match) continue
    const version = normalizeVersion(match[1])
    if (!version) continue
    const url = typeof asset.browser_download_url === 'string' ? asset.browser_download_url.trim() : ''
    if (!assetUrlAllowed(url)) continue
    if (typeof asset.size === 'number' && asset.size > 0 && asset.size < MIN_INSTALLER_BYTES) continue
    candidates.push({ name, version, url, digest: typeof asset.digest === 'string' ? asset.digest : '' })
  }
  if (!candidates.length) return null
  let chosen: (typeof candidates)[number] | undefined
  if (tagVersion) {
    chosen = candidates.find((item) => item.version === tagVersion)
    if (!chosen) return null
  } else {
    chosen = [...candidates].sort((a, b) => compareVersions(a.version, b.version)).at(-1)
  }
  if (!chosen) return null
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(chosen.digest.trim())
  const published = typeof data.published_at === 'string' ? Date.parse(data.published_at) : Number.NaN
  return {
    version: tagVersion || chosen.version,
    url: chosen.url,
    installer: chosen.name,
    sha256: digest ? digest[1].toLowerCase() : undefined,
    notes: cleanReleaseNotes(data.body),
    releaseDate: Number.isFinite(published) ? new Date(published).toISOString().slice(0, 10) : undefined,
    mirrors: releaseMirrors(chosen.url)
  }
}
