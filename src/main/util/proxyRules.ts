/**
 * 代理地址解析（纯函数，便于单测；不依赖 electron）。
 *
 * 支持：
 *  127.0.0.1:7890                 → http://127.0.0.1:7890
 *  socks5://127.0.0.1:1080        → 原样
 *  http=1.2.3.4:8080;https=1.2.3.4:8080 → 原样（Electron 规则串）
 */
export function normalizeProxyRules(raw: string): string {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  if (value.includes('=')) return value
  if (/^(https?|socks[45]?|quic):\/\//i.test(value)) return value
  return 'http://' + value.replace(/^\/+/, '')
}

export interface ProxyEndpoint {
  protocol: 'http:' | 'https:'
  hostname: string
  port: number
  /** 已经编码好的 Proxy-Authorization 值 */
  auth?: string
}

/** 解析成 Node 可用的代理端点；socks / PAC 等 Node 侧不支持的类型返回 null */
export function parseNodeProxy(raw: string): ProxyEndpoint | null {
  const rules = normalizeProxyRules(raw)
  if (!rules || rules.includes('=')) return null
  try {
    const url = new URL(rules)
    const protocol = url.protocol.toLowerCase()
    if (protocol !== 'http:' && protocol !== 'https:') return null
    const port = Number(url.port) || (protocol === 'https:' ? 443 : 80)
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    if (!hostname) return null
    const auth =
      url.username || url.password
        ? 'Basic ' + Buffer.from(decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password)).toString('base64')
        : undefined
    return { protocol, hostname, port, auth }
  } catch {
    return null
  }
}

export function isValidProxy(raw: string): boolean {
  const value = String(raw ?? '').trim()
  if (!value) return true
  if (value.includes('=')) return /^[\w-]+=[^\s;]+(?:;[\w-]+=[^\s;]+)*$/.test(value)
  const rules = normalizeProxyRules(value)
  const match = /^(?:https?|socks[45]?):\/\/([^/\s:]+):(\d{1,5})\/?$/i.exec(rules)
  if (!match) return false
  const port = Number(match[2])
  return port > 0 && port <= 65535
}
