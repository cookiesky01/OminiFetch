import { LOGIN_RULES } from './loginRules'

export interface LoginHintContext {
  url?: string
  pageUrl?: string
  site?: string
  netdisk?: { provider?: string; shareUrl?: string }
}

export interface LoginHint {
  /** 站点或网盘显示名 */
  label: string
  /** 失败原因中的登录提示 */
  reason: string
  /** 123 云盘使用应用内扫码登录 */
  provider?: 'pan123'
  /** 内置浏览器打开的目标登录页 */
  loginUrl?: string
}

/** 下载/解析失败信息里明确要求登录或重新验证时才自动弹登录窗，避免普通网络错误误弹 */
const LOGIN_REQUIRED_RE =
  /需要登录|请先登录|重新登录|登录已过期|登录已失效|登录状态已失效|登录态(?:已)?失效|未登录|扫码登录|登录后才能|要求登录|需要.{0,6}登录|登录.{0,6}验证|安全验证|需要机构登录|登录 \/ 有权限限制/i

const NETDISK_LOGIN: Record<string, { label: string; provider?: 'pan123'; loginUrl?: string }> = {
  pan123: { label: '123云盘', provider: 'pan123' },
  baidu: { label: '百度网盘', loginUrl: 'https://pan.baidu.com' },
  quark: { label: '夸克网盘', loginUrl: 'https://pan.quark.cn' },
  mega: { label: 'Mega', loginUrl: 'https://mega.nz' }
}

const SITE_LOGIN_URLS: Record<string, string> = {
  'bilibili.com': 'https://www.bilibili.com',
  'douyin.com': 'https://www.douyin.com',
  'xiaohongshu.com': 'https://www.xiaohongshu.com',
  'youtube.com': 'https://www.youtube.com',
  'pan.baidu.com': 'https://pan.baidu.com',
  'pan.quark.cn': 'https://pan.quark.cn',
  'music.163.com': 'https://music.163.com',
  'weibo.com': 'https://weibo.com',
  'zhihu.com': 'https://www.zhihu.com',
  'y.qq.com': 'https://y.qq.com',
  'kns.cnki.net': 'https://kns.cnki.net',
  'wanfangdata.com.cn': 'https://www.wanfangdata.com.cn',
  'cqvip.com': 'https://www.cqvip.com'
}

/** 从失败信息与资源信息中推断需要登录的站点及登录入口；不需要登录时返回 null */
export function detectLoginRequired(error: string | undefined, ctx: LoginHintContext = {}): LoginHint | null {
  const message = String(error ?? '')
  const matched = LOGIN_REQUIRED_RE.exec(message)
  if (!matched) return null

  const provider = ctx.netdisk?.provider
  if (provider && NETDISK_LOGIN[provider]) {
    const entry = NETDISK_LOGIN[provider]
    return { label: entry.label, reason: message, provider: entry.provider, loginUrl: entry.loginUrl }
  }

  const rawUrl = ctx.pageUrl || ctx.url || ctx.netdisk?.shareUrl || ''
  let host = ''
  if (rawUrl) {
    try {
      host = new URL(rawUrl).hostname.toLowerCase()
    } catch {
      host = ''
    }
  }

  // 优先按已维护的登录站点规则匹配主域名
  for (const rule of LOGIN_RULES) {
    if (host === rule.host || host.endsWith('.' + rule.host)) {
      return { label: rule.label, reason: message, loginUrl: SITE_LOGIN_URLS[rule.host] || 'https://' + rule.host }
    }
  }
  for (const [domain, loginUrl] of Object.entries(SITE_LOGIN_URLS)) {
    if (host === domain || host.endsWith('.' + domain)) {
      return { label: ctx.site || domain, reason: message, loginUrl }
    }
  }

  // 兜底：用资源站点的 origin 打开内置浏览器登录；拒绝非 http(s) 地址
  if (host && /^https?:\/\//i.test(rawUrl)) {
    try {
      const origin = new URL(rawUrl).origin
      return { label: ctx.site || host, reason: message, loginUrl: origin }
    } catch {
      /* ignore */
    }
  }
  if (ctx.site) return { label: ctx.site, reason: message }
  return { label: '目标站点', reason: message }
}
