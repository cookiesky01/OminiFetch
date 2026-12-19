/**
 * 登录态判定规则（纯函数，无 electron 依赖，便于单测）。
 *
 * 判定依据必须是「登录后才会下发的 Cookie」：
 * buvid3 / ttwid / a1 / webId / NMTID / BAIDUID 这类访客 Cookie 几乎每个站点都会下发，
 * 用它们判断会把所有未登录用户都标成「已登录」。
 */
export interface LoginRule {
  host: string
  label: string
  /** 任一命中即认为有登录态 */
  auth: string[]
  /** Cookie 名不足以判断时，需要再在线确认 */
  needsVerify?: boolean
}

export const LOGIN_RULES: LoginRule[] = [
  { host: 'bilibili.com', label: 'B站', auth: ['SESSDATA'] },
  { host: 'douyin.com', label: '抖音', auth: ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt'] },
  // 小红书的 web_session 游客也会拿到，必须读页面登录标记确认
  { host: 'xiaohongshu.com', label: '小红书', auth: ['web_session'], needsVerify: true },
  { host: 'youtube.com', label: 'YouTube', auth: ['SID', 'HSID', 'SSID', 'LOGIN_INFO', '__Secure-3PSID'] },
  // BDUSS 服务端会先失效，必须在线二次确认，否则过期登录会被标成已登录
  { host: 'pan.baidu.com', label: '百度网盘', auth: ['BDUSS'], needsVerify: true },
  { host: 'music.163.com', label: '网易云音乐', auth: ['MUSIC_U'] },
  { host: 'weibo.com', label: '微博', auth: ['SUB'] },
  { host: 'zhihu.com', label: '知乎', auth: ['z_c0'] }
]

/** 站点是否可能已登录（仅看 Cookie 名，命中后可能还需在线确认） */
export function hasAuthCookie(cookieNames: Iterable<string>, rule: LoginRule): boolean {
  const names = new Set(cookieNames)
  return rule.auth.some((name) => names.has(name))
}
