import type { Kind } from '../../shared/types'

const EXT_KIND: Record<string, Kind> = {}
const put = (kind: Kind, exts: string[]) => exts.forEach((e) => (EXT_KIND[e] = kind))

put('video', ['mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi', 'flv', 'wmv', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts', 'mxf', 'vob', 'rm', 'asf', 'wtv', '3gp', 'ogv', 'rmvb', 'f4v', 'm3u8', 'm3u', 'mpd'])
put('audio', ['mp3', 'm4a', 'm4b', 'aac', 'flac', 'wav', 'ogg', 'oga', 'opus', 'wma', 'ape', 'mka', 'amr', 'ac3', 'dts', 'mid', 'midi', 'aif', 'aiff', 'caf', 'voc'])
put('image', ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'tif', 'tiff', 'avif', 'heic', 'heif', 'jfif', 'jxl', 'dng'])
put('document', ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'rtf', 'epub', 'csv', 'json', 'xml', 'html', 'htm', 'mobi', 'azw3', 'azw', 'fb2', 'djvu', 'xps'])
put('code', ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'css', 'scss', 'less', 'vue', 'svelte', 'map', 'wasm'])
put('archive', ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'lz4', 'br', 'z', 'wim', 'iso', 'dmg', 'apk', 'exe', 'msi', 'cab', 'pkg', 'deb', 'rpm'])
put('subtitle', ['srt', 'ass', 'ssa', 'vtt', 'sub', 'lrc', 'smi', 'ttml', 'dfxp', 'sbv'])

// 顺序很重要：先匹配具体类型，再匹配通用类型
// （否则 application/vnd.apple.mpegurl 会被 vnd. 规则吃成「文档」、apk 也会被当成文档）
const MIME_KIND: Array<[RegExp, Kind]> = [
  [/^video\//i, 'video'],
  [/^audio\//i, 'audio'],
  [/^image\//i, 'image'],
  [/mpegurl|dash\+xml/i, 'video'],
  [
    /(vnd\.android\.package-archive|x-msdownload|x-msi|octet-stream|\/zip|\/rar|x-7z|x-rar|\/7z|x-tar|gzip|x-gzip|bzip2|x-xz|iso9660|x-iso)/i,
    'archive'
  ],
  [/^(application|text)\/(pdf|msword|vnd\.|rtf|epub|json|xml|plain|html|xhtml)/i, 'document'],
  [/(vtt|subrip|x-subrip|\/ass)/i, 'subtitle'],
  [/(javascript|ecmascript|text\/css|x-typescript)/i, 'code']
]

export function extOf(url: string): string {
  try {
    const u = new URL(url)
    const m = /\.([a-z0-9]{2,5})$/i.exec(u.pathname)
    return m ? m[1].toLowerCase() : ''
  } catch {
    const m = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(url)
    return m ? m[1].toLowerCase() : ''
  }
}

export function kindFromExt(ext: string): Kind {
  return EXT_KIND[ext.toLowerCase()] ?? 'other'
}

export function kindFromMime(mime: string): Kind | null {
  if (!mime) return null
  const clean = mime.split(';')[0].trim()
  for (const [re, kind] of MIME_KIND) {
    if (re.test(clean)) return kind
  }
  return null
}

export function isHls(url: string, contentType?: string): boolean {
  if (contentType && /mpegurl/i.test(contentType)) return true
  const e = extOf(url)
  return e === 'm3u8' || e === 'm3u'
}

export function isDash(url: string, contentType?: string): boolean {
  if (contentType && /dash\+xml/i.test(contentType)) return true
  return extOf(url) === 'mpd'
}

export function isPageLike(contentType: string | undefined, url: string): boolean {
  if (contentType && /text\/html|application\/xhtml/i.test(contentType)) return true
  if (!contentType) {
    const e = extOf(url)
    return e === '' || e === 'html' || e === 'htm' || e === 'php' || e === 'asp' || e === 'aspx' || e === 'jsp'
  }
  return false
}

export function siteOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）不能直接作为文件名，带扩展名也算 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export function sanitizeFilename(name: string): string {
  let out = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
  // 去掉结尾的点和空格（Windows 上这类文件名无法创建）
  out = out.replace(/[. ]+$/, '')
  // 命中保留名时加前缀，避免创建失败
  if (WINDOWS_RESERVED.test(out)) out = '_' + out
  out = out.slice(0, 120)
  // 截断后可能又出现结尾点/空格，再清理一次
  out = out.replace(/[. ]+$/, '')
  return out || 'download'
}

export function trimTitle(raw: string, max = 90): string {
  const t = raw.replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max) + '…' : t
}

/** 从 URL 猜测一个像样的文件名 */
export function filenameFromUrl(url: string): string {
  try {
    const u = new URL(url)
    const base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? '')
    if (base && /\.[a-z0-9]{2,5}$/i.test(base)) return base.replace(/\.[a-z0-9]{2,5}$/i, '')
    if (base) return base
    return u.hostname + (u.pathname === '/' ? '' : '_' + u.pathname.replace(/\//g, '_'))
  } catch {
    return 'download'
  }
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '未知'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let n = bytes
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return (n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + units[i]
}

export function formatDuration(seconds: number): string {
  if (!seconds || seconds < 0) return ''
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const pad = (v: number) => String(v).padStart(2, '0')
  return h > 0 ? h + ':' + pad(m) + ':' + pad(sec) : m + ':' + pad(sec)
}

/** 解析 ISO 8601 时长 PT1H2M3.4S -> 秒 */
export function parseIsoDuration(iso: string | undefined): number {
  if (!iso) return 0
  const m = /^P(?:([0-9.]+)Y)?(?:([0-9.]+)M)?(?:([0-9.]+)D)?(?:T(?:([0-9.]+)H)?(?:([0-9.]+)M)?(?:([0-9.]+)S)?)?$/i.exec(iso.trim())
  if (!m) return 0
  const [, y, mo, d, h, mi, s] = m
  const days = (Number(d) || 0) + (Number(mo) || 0) * 30 + (Number(y) || 0) * 365
  return days * 86400 + (Number(h) || 0) * 3600 + (Number(mi) || 0) * 60 + (Number(s) || 0)
}
