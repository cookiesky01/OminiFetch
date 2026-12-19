// 网盘分享链接识别（参考 link-downloader 的 pan/internal/share/detect.go）：
// 从任意分享文案里找出网盘链接、提取码和 Mega 密钥，并区分「支持的平台」与「暂不支持的网盘」。
import type { NetdiskProvider } from '../../shared/netdisk'

export interface NetdiskLink {
  provider: NetdiskProvider
  /** 分享 ID（百度是 surl，夸克是 pwd_id，123 是 shareKey，Mega 是 8 位节点 ID） */
  shareId: string
  /** 提取码 / 访问码 */
  pwd?: string
  /** 用于展示与重新解析的链接（去掉提取码参数前的原始链接） */
  url: string
  /** 平台私有参数：Mega 的 key（以及子目录节点 ID） */
  extra?: Record<string, string>
}

/** 候选链接：带协议的任意链接；也接受省略 https:// 的常见网盘域名 */
const CANDIDATE_RE =
  /(?:https?:\/\/|\b(?:pan\.baidu\.com|yun\.baidu\.com|pan\.quark\.cn|mega\.nz|mega\.co\.nz|mega\.io|www\.123pan\.com|123pan\.cn|123684\.com|123865\.com|123912\.com|123592\.com|\d+\.share\.123pan\.cn)\/)[^\s"'<>，。；！？、（）【】《》「」]+/gi

const CODE_RE = /(?:提取码|提取碼|访问码|訪問碼|密码|密碼|passcode|pwd|code)[\s:：=]*([A-Za-z0-9]{4,8})\b/i
const MEGA_KEY_RE = /(?:密钥|解密密钥|key)[\s:：=]*#?([A-Za-z0-9_-]{22,43})\b/i

/** 暂不支持的网盘网站（能识别出来，但解析不了，明确提示用户而不是当成普通网页） */
const UNSUPPORTED_HOSTS: Array<{ host: string; label: string }> = [
  { host: 'aliyundrive.com', label: '阿里云盘' },
  { host: 'alipan.com', label: '阿里云盘' },
  { host: 'cloud.189.cn', label: '天翼云盘' },
  { host: 'h5.cloud.189.cn', label: '天翼云盘' },
  { host: 'pan.xunlei.com', label: '迅雷云盘' },
  { host: 'drive.uc.cn', label: 'UC 网盘' },
  { host: 'fast.uc.cn', label: 'UC 网盘' },
  { host: '115.com', label: '115 网盘' },
  { host: '115cdn.com', label: '115 网盘' },
  { host: 'weiyun.com', label: '腾讯微云' },
  { host: 'caiyun.139.com', label: '移动云盘' },
  { host: 'yun.139.com', label: '移动云盘' }
]

function stripTail(raw: string): string {
  return raw.replace(/[.,;:!?'")\]}>]+$/, '')
}

/** 去掉协议，便于用统一的正则匹配 */
function bare(url: string): string {
  return url.replace(/^https?:\/\//i, '')
}

/** Mega 的 key 在 # 后面；旧格式 #!ID!KEY / #F!ID!KEY */
function normalizeMega(bareUrl: string, extra: Record<string, string>): { id: string; bareUrl: string } | null {
  const modern = /^mega\.(?:nz|co\.nz|io)\/(file|folder)\/([A-Za-z0-9_-]{8})(?:#([A-Za-z0-9_-]+))?(?:\/(file|folder)\/([A-Za-z0-9_-]{8}))?/i.exec(bareUrl)
  if (modern) {
    if (modern[3]) extra.key = modern[3]
    if (modern[4] && modern[5]) extra.sub = modern[4] + '/' + modern[5]
    return { id: modern[2], bareUrl: 'https://mega.nz/' + modern[1].toLowerCase() + '/' + modern[2] }
  }
  const old = /^mega\.(?:nz|co\.nz)\/#(F?)!([A-Za-z0-9_-]{8})(?:!([A-Za-z0-9_-]+))?(?:!([A-Za-z0-9_-]{8}))?/i.exec(bareUrl)
  if (old) {
    if (old[3]) extra.key = old[3]
    if (old[4]) extra.sub = 'file/' + old[4]
    return { id: old[2], bareUrl: 'https://mega.nz/' + (old[1] ? 'folder' : 'file') + '/' + old[2] }
  }
  return null
}

/** 解析单个链接；不是受支持的网盘分享时返回 null */
export function parseNetdiskLink(rawUrl: string): NetdiskLink | null {
  const raw = stripTail(String(rawUrl || '').trim())
  if (!raw) return null
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw
  const bareUrl = bare(withProtocol)
  const extra: Record<string, string> = {}
  const fromQuery = (name: string): string | undefined => {
    try {
      return new URL(withProtocol).searchParams.get(name) ?? undefined
    } catch {
      return undefined
    }
  }
  const pwdInUrl = fromQuery('pwd') ?? fromQuery('password') ?? fromQuery('code') ?? undefined

  let provider: NetdiskProvider | null = null
  let shareId = ''
  let url = ''
  const baidu =
    /^(?:pan|yun)\.baidu\.com\/s\/(1[A-Za-z0-9_-]+)/i.exec(bareUrl) ??
    /^(?:pan|yun)\.baidu\.com\/(?:share|wap)\/init\?(?:[^#]*&)?surl=([A-Za-z0-9_-]+)/i.exec(bareUrl)
  const quark = /^pan\.quark\.cn\/s\/([A-Za-z0-9]+)/i.exec(bareUrl)
  const pan123 =
    /^(?:www\.)?(?:123pan\.com|123pan\.cn|123684\.com|123865\.com|123912\.com|123592\.com)\/s\/([A-Za-z0-9_.-]+?)(?:\.html?)?(?:[?#]|$)/i.exec(
      bareUrl
    ) ?? /^\d+\.share\.123pan\.cn\/123pan\/([A-Za-z0-9_-]+)/i.exec(bareUrl)
  if (baidu) {
    provider = 'baidu'
    shareId = baidu[1]
    url = 'https://pan.baidu.com/s/' + shareId
  } else if (quark) {
    provider = 'quark'
    shareId = quark[1]
    url = 'https://pan.quark.cn/s/' + shareId
  } else if (pan123) {
    provider = 'pan123'
    shareId = pan123[1]
    url = 'https://www.123pan.com/s/' + shareId
  } else {
    const mega = normalizeMega(bareUrl, extra)
    if (mega) {
      provider = 'mega'
      shareId = mega.id
      url = mega.bareUrl
    }
  }
  if (!provider) return null
  const pwd = pwdInUrl || undefined
  return { provider, shareId, pwd, url, ...(Object.keys(extra).length ? { extra } : {}) }
}

/** 判断一个 URL 是否是受支持的网盘分享链接 */
export function isNetdiskShareUrl(url: string): boolean {
  return parseNetdiskLink(url) !== null
}

/** 识别链接属于哪个暂不支持的网盘；返回界面用的平台名 */
export function unsupportedNetdiskLabel(url: string): string | null {
  let host = ''
  try {
    host = new URL(/^https?:\/\//i.test(url) ? url : 'https://' + url).hostname.toLowerCase()
  } catch {
    return null
  }
  for (const item of UNSUPPORTED_HOSTS) {
    if (host === item.host || host.endsWith('.' + item.host)) {
      // 支持列表里的域名优先（例如 share.123pan.cn 在支持列表里）
      if (parseNetdiskLink(url)) return null
      return item.label
    }
  }
  return null
}

/**
 * 从整段分享文案里识别网盘链接（参考 link-downloader：提取码可能写在链接前后，密钥单独给出）。
 * 返回去重后的链接和暂不支持的网盘名。
 */
export function detectNetdiskLinks(text: string): { links: NetdiskLink[]; unsupported: string[] } {
  const source = String(text || '')
  const matches = [...source.matchAll(CANDIDATE_RE)]
  const links: NetdiskLink[] = []
  const unsupported: string[] = []
  const seen = new Set<string>()
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index]
    const start = match.index ?? 0
    const end = start + match[0].length
    const link = parseNetdiskLink(match[0])
    if (!link) {
      const label = unsupportedNetdiskLabel(match[0])
      if (label && !unsupported.includes(label)) unsupported.push(label)
      continue
    }
    // 提取码：链接里的 ?pwd= 优先；其次链接后面的文字；最后链接前面的文字
    if (!link.pwd) {
      const after = source.slice(end, index + 1 < matches.length ? matches[index + 1].index ?? source.length : source.length)
      const before = source.slice(index > 0 ? (matches[index - 1].index ?? 0) + matches[index - 1][0].length : 0, start)
      const afterCode = CODE_RE.exec(after)
      const beforeCodes = [...before.matchAll(new RegExp(CODE_RE.source, 'gi'))]
      const code = afterCode?.[1] ?? (beforeCodes.length ? beforeCodes[beforeCodes.length - 1][1] : undefined)
      if (code) link.pwd = code
    }
    if (link.provider === 'mega' && !link.extra?.key) {
      const rest = source.slice(end)
      const key = MEGA_KEY_RE.exec(rest)?.[1]
      if (key) link.extra = { ...(link.extra ?? {}), key }
    }
    const key = link.provider + ':' + link.shareId + ':' + (link.extra?.sub ?? '')
    if (seen.has(key)) continue
    seen.add(key)
    links.push(link)
  }
  return { links, unsupported }
}

/** 给网盘分享链接补上识别到的提取码（没有 pwd 参数时），供解析入口使用 */
export function withNetdiskPwd(link: NetdiskLink): string {
  if (!link.pwd) return link.url
  const separator = link.url.includes('?') ? '&' : '?'
  return link.url + separator + 'pwd=' + encodeURIComponent(link.pwd)
}
