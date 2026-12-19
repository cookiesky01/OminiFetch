import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { parseNodeProxy, type ProxyEndpoint } from './proxyRules'

/**
 * Node 原生 http/https 请求的代理支持（HTTP / HTTPS 代理）。
 *
 * Chromium 那一层由 session.setProxy 处理；这里只补「被 Chromium 拦截后回退到 Node」
 * 和百度网盘接口这类底层请求，否则在必须走代理的网络里它们会直连失败。
 * SOCKS 需要自己做握手，这里不实现（Chromium 路径仍支持 socks5）。
 */
let endpoint: ProxyEndpoint | null = null

export function setNodeProxy(raw: string): void {
  endpoint = parseNodeProxy(raw)
}

export function currentNodeProxy(): ProxyEndpoint | null {
  return endpoint
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname.endsWith('.localhost')
}

type TunnelCallback = (err: Error | null, socket?: import('node:net').Socket) => void

/** 向代理发 CONNECT，拿到通往目标主机的裸 socket */
function openTunnel(
  proxy: ProxyEndpoint,
  authority: string,
  callback: TunnelCallback
): void {
  const headers: Record<string, string> = { Host: authority }
  if (proxy.auth) headers['Proxy-Authorization'] = proxy.auth
  const connectReq = (proxy.protocol === 'https:' ? https : http).request({
    host: proxy.hostname,
    port: proxy.port,
    method: 'CONNECT',
    path: authority,
    headers,
    timeout: 30000
  })
  connectReq.once('connect', (res, socket) => {
    if (res.statusCode !== 200) {
      socket.destroy()
      callback(new Error('代理 CONNECT 失败：HTTP ' + res.statusCode))
      return
    }
    callback(null, socket)
  })
  connectReq.once('error', (err) => callback(err as Error))
  connectReq.once('timeout', () => connectReq.destroy(new Error('代理连接超时')))
  connectReq.end()
}

function attachTunnel(agent: http.Agent, proxy: ProxyEndpoint, targetHost: string, targetPort: number, secure: boolean): void {
  const create = (options: Record<string, unknown>, callback: TunnelCallback): void => {
    openTunnel(proxy, targetHost + ':' + targetPort, (err, socket) => {
      if (err || !socket) {
        callback(err ?? new Error('代理隧道建立失败'))
        return
      }
      if (!secure) {
        callback(null, socket)
        return
      }
      const tlsSocket = tls.connect({ socket, servername: String(options.servername ?? targetHost) })
      callback(null, tlsSocket)
    })
  }
  // Node 的 Agent.createConnection 约定「同步返回 socket 或走 callback」，这里是异步隧道，
  // 签名对不上，用断言挂到实例上覆盖原型方法（Node 支持只走 callback 的写法）。
  ;(agent as unknown as { createConnection: typeof create }).createConnection = create
}

/**
 * 给 Node 请求选项套上代理（统一走 CONNECT 隧道）：
 * - http 目标：隧道里直接发请求
 * - https 目标：隧道里再做 TLS
 *
 * 不用「改 host/port + 绝对路径」那种老写法：Node 的 ClientRequest 里
 * options.hostname 优先级高于 options.host，URL 派生出的 hostname 会把代理地址顶掉。
 */
export function withNodeProxy<T extends http.RequestOptions>(target: URL, options: T): T {
  const proxy = endpoint
  if (!proxy || isLocalHost(target.hostname)) return options
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return options
  const secure = target.protocol === 'https:'
  const targetPort = Number(target.port) || (secure ? 443 : 80)
  const agent = secure ? new https.Agent({ keepAlive: false }) : new http.Agent({ keepAlive: false })
  attachTunnel(agent, proxy, target.hostname.replace(/^\[|\]$/g, ''), targetPort, secure)
  const headers = { ...((options.headers as Record<string, string> | undefined) ?? {}) }
  if (proxy.auth) headers['Proxy-Authorization'] = proxy.auth
  return { ...options, headers, agent } as T
}
