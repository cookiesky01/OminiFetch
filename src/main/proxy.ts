import { session } from 'electron'
import { PARTITION } from './util/constants'
import { getSettings } from './settings'
import { normalizeProxyRules, isValidProxy } from './util/proxyRules'
import { setNodeProxy } from './util/nodeProxy'

export { normalizeProxyRules, isValidProxy }

let applied = ''

/**
 * 把设置里的代理应用到内置浏览器的网络会话（Chromium），
 * 同时登记给 Node 底层请求（Chromium 拦截后的回退路径、百度网盘接口）。
 *
 * 支持：127.0.0.1:7890、socks5://127.0.0.1:1080、http=a:1;https=a:1
 * 说明：Node 侧只实现 HTTP/HTTPS 代理；socks5 在 Chromium 路径上仍然有效。
 */
export async function applyProxy(raw: string, force = false): Promise<string> {
  const value = String(raw ?? '').trim()
  if (!force && value === applied) return applied
  const ses = session.fromPartition(PARTITION)
  const rules = normalizeProxyRules(value)
  if (!rules) {
    await ses.setProxy({ mode: 'direct' })
  } else {
    await ses.setProxy({ proxyRules: rules, proxyBypassRules: '<local>' })
  }
  applied = value
  setNodeProxy(rules)
  // 断开旧连接，避免已经建立的连接继续走老线路
  try {
    await ses.closeAllConnections()
  } catch {
    /* ignore */
  }
  return applied
}

/** 启动时把已保存的代理应用上 */
export async function applySavedProxy(): Promise<void> {
  try {
    await applyProxy(getSettings().proxy || '', true)
  } catch (err) {
    console.warn('[proxy] 应用设置失败', err)
  }
}
