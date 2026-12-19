// 从整段分享文本中提取链接（参考 link-downloader 的 core.extract_urls）：
// 去重、保持顺序、去掉结尾粘连的标点，并识别中文分享文本里的提取码补到百度网盘链接上。

import { rejoinBrokenUrls } from '../../shared/urls'

const URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi
const MAGNET_RE = /magnet:\?[^\s"'<>]+/gi

/** 去掉链接结尾粘上的标点；括号只在明显不配对时才去掉 */
function trimTail(url: string): string {
  let out = url
  while (out && '.,;:!?\'")]}'.includes(out[out.length - 1])) {
    const close = out[out.length - 1]
    const pair: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
    const open = pair[close]
    if (open && out.split(open).length >= out.split(close).length) break
    out = out.slice(0, -1)
  }
  return out
}

/** 从文本里识别「提取码：abcd」「密码 abcd」这类口令 */
function detectCode(text: string): string {
  const patterns = [
    /提取码[:：]?\s*([a-zA-Z0-9]{4,8})/,
    /(?:密码|口令)[:：]?\s*([a-zA-Z0-9]{4,8})/,
    /\bpwd[:：=]?\s*([a-zA-Z0-9]{4,8})/i
  ]
  for (const re of patterns) {
    const m = re.exec(text)
    if (m) return m[1]
  }
  return ''
}

const WEB_PROTOCOL = /^https?:$/

/**
 * 嗅探窗口是否允许从 base 导航到 target。
 * 只放行 http/https，并允许同一站点的子域之间跳转（登录常从 www 跳到 passport / auth 子域），
 * 其它跨站跳转仍然拦截，避免隐藏窗口被带离原站点。
 */
export function isSameSiteUrl(base: string, target: string): boolean {
  let from: URL
  let to: URL
  try {
    from = new URL(base)
    to = new URL(target)
  } catch {
    return false
  }
  if (!WEB_PROTOCOL.test(from.protocol) || !WEB_PROTOCOL.test(to.protocol)) return false
  const a = from.hostname.toLowerCase().replace(/\.$/, '')
  const b = to.hostname.toLowerCase().replace(/\.$/, '')
  if (!a || !b) return false
  if (a === b) return true
  return a.endsWith('.' + b) || b.endsWith('.' + a)
}

/** 提取全部链接（去重、保序） */
export function extractUrls(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const match of String(text || '').matchAll(URL_RE)) {
    let url = trimTail(match[0])
    if (url.length <= 10) continue
    if (!seen.has(url)) {
      seen.add(url)
      out.push(url)
    }
  }
  // 磁力链接不带 //
  for (const match of String(text || '').matchAll(MAGNET_RE)) {
    const url = trimTail(match[0])
    if (!seen.has(url)) {
      seen.add(url)
      out.push(url)
    }
  }
  return out
}

/** 网盘分享链接（允许省略协议，常见于手机端复制的分享文案） */
const NETDISK_URL_RE =
  /(?:https?:\/\/)?(?:(?:pan|yun)\.baidu\.com|pan\.quark\.cn|(?:www\.)?(?:123pan\.com|123pan\.cn|123684\.com|123865\.com|123912\.com|123592\.com)|(?:\d+\.)?share\.123pan\.cn|mega\.(?:nz|co\.nz|io))\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi

/** 给网盘链接补上文案里的提取码（必须放在 # 片段之前，否则参数不会发给服务器） */
function withPwd(url: string, code: string): string {
  if (!code) return url
  if (!/pan\.baidu\.com|pan\.quark\.cn|123pan\.|123\d{3}\.com|mega\./i.test(url)) return url
  if (/[?&](?:pwd|password|passcode|code)=/i.test(url)) return url
  const hashIndex = url.indexOf('#')
  const head = (hashIndex >= 0 ? url.slice(0, hashIndex) : url).replace(/[?&]+$/, '')
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : ''
  return head + (head.includes('?') ? '&' : '?') + 'pwd=' + encodeURIComponent(code) + hash
}

/** 提取网盘链接（含省略协议的写法），统一补成 https 开头 */
export function extractNetdiskUrls(text: string): string[] {
  const out: string[] = []
  for (const match of String(text || '').matchAll(NETDISK_URL_RE)) {
    let url = trimTail(match[0])
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url
    if (url.length > 10) out.push(url)
  }
  return [...new Set(out)]
}

/**
 * 从整段文本提取链接，并给网盘分享链接补上识别到的提取码（百度/夸克/123/Mega）。
 * 返回 { urls, text }：urls 可直接用于批量解析，text 为清洗后的多行文本（供输入框回填）。
 */
export function extractLinksFromText(text: string): { urls: string[]; text: string } {
  const source = rejoinBrokenUrls(text)
  const code = detectCode(source)
  const urls = [...new Set([...extractUrls(source), ...extractNetdiskUrls(source)])]
  const final = [...new Set(urls.map((url) => withPwd(url, code)))]
  return { urls: final, text: final.join('\n') }
}
