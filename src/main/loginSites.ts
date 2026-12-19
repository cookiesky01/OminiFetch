import { session } from 'electron'
import { PARTITION } from './util/constants'
import { requestBuffer } from './util/net'
import { hasAuthCookie, LOGIN_RULES, type LoginRule } from './util/loginRules'
import { parseBaiduLoginProbe } from './util/loginProbe'

/**
 * 小红书的 `web_session` 游客也会拿到（实测页面仍是 loggedIn:false），
 * 所以必须读页面里的登录标记确认。
 */
async function verifyXiaohongshu(): Promise<boolean> {
  const res = await requestBuffer('https://www.xiaohongshu.com/explore', {
    headers: {
      Referer: 'https://www.xiaohongshu.com/',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    },
    timeoutMs: 15000,
    maxBytes: 3 * 1024 * 1024
  })
  return /"loggedIn"\s*:\s*true/.test(res.body.toString('utf8'))
}

/**
 * 百度网盘的 BDUSS 会在服务端先失效（或被风控踢掉），但 Cookie 本身的过期时间还没到，
 * 只看 Cookie 名会把「看起来已登录、实际已掉线」标成已登录——解析没问题，下载却报 errno=2。
 * 这里用匿名可见的模板变量接口确认：未登录返回 errno=-6 且 result 为空数组。
 */
async function verifyBaidu(): Promise<boolean> {
  const ses = session.fromPartition(PARTITION)
  const cookies = await ses.cookies.get({ url: 'https://pan.baidu.com' })
  const cookie = cookies
    .filter(isUsable)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ')
  if (!cookie) return false
  const res = await requestBuffer(
    'https://pan.baidu.com/api/gettemplatevariable?fields=%5B%22username%22%2C%22uk%22%5D&clienttype=0&app_id=250528&web=1',
    {
      headers: {
        Cookie: cookie,
        Referer: 'https://pan.baidu.com/',
        Accept: 'application/json, text/plain, */*',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
      },
      timeoutMs: 10000,
      maxBytes: 64 * 1024
    }
  )
  return parseBaiduLoginProbe(res.body.toString('utf8'))
}

const VERIFIERS: Record<string, () => Promise<boolean>> = {
  'xiaohongshu.com': verifyXiaohongshu,
  'pan.baidu.com': verifyBaidu
}

/** 在线确认结果缓存，避免解析页每 20 秒轮询时反复打接口 */
const VERIFY_TTL = 5 * 60 * 1000
const verifyCache = new Map<string, { at: number; ok: boolean }>()

/** 登录窗口关闭后调用，让下一次查询立刻重新确认 */
export function resetLoginSitesCache(): void {
  verifyCache.clear()
}

function isUsable(cookie: Electron.Cookie): boolean {
  if (!cookie.value) return false
  if (cookie.expirationDate && cookie.expirationDate * 1000 <= Date.now()) return false
  return true
}

async function confirmedOnline(rule: LoginRule): Promise<boolean> {
  const verify = VERIFIERS[rule.host]
  if (!verify) return true
  const cached = verifyCache.get(rule.host)
  const now = Date.now()
  if (cached && now - cached.at < VERIFY_TTL) return cached.ok
  // 确认失败一律按未登录处理：宁可少报，也不要把游客标成已登录
  const ok = await verify().catch(() => false)
  verifyCache.set(rule.host, { at: now, ok })
  return ok
}

/**
 * 列出内置浏览器里**真正处于登录状态**的站点。
 * 只读 Cookie 名称判断登录态，不读取任何账号隐私内容。
 */
export async function listLoginSites(): Promise<Array<{ host: string; label: string }>> {
  const ses = session.fromPartition(PARTITION)
  const result: Array<{ host: string; label: string }> = []
  for (const rule of LOGIN_RULES) {
    try {
      const cookies = await ses.cookies.get({ url: 'https://' + rule.host })
      const names = cookies.filter(isUsable).map((c) => c.name)
      if (!hasAuthCookie(names, rule)) continue
      if (!(await confirmedOnline(rule))) continue
      result.push({ host: rule.host, label: rule.label })
    } catch {
      /* 读不到就按未登录处理 */
    }
  }
  return result
}
