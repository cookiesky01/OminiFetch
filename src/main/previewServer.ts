import http from 'node:http'
import crypto from 'node:crypto'
import dns from 'node:dns'
import { app, net } from 'electron'
import { PARTITION } from './util/constants'
import { decodeText } from './util/net'
import { nodeRequestBuffer, nodeStreamTo, shouldFallbackNetworkError } from './util/nodefetch'
import { getSettings } from './settings'

let server: http.Server | null = null
let port = 0
let token = ''
let starting: Promise<{ port: number; token: string }> | null = null
let quitHookInstalled = false

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 单个分片/密钥转发的大小上限，超过直接断开，避免恶意服务器撑爆主进程内存 */
const MAX_SEGMENT_BYTES = 64 * 1024 * 1024
/** SSRF 校验结果缓存：同一站点播放 HLS 会连续请求几十个分片，不能每次都查 DNS */
const DNS_CACHE_TTL_MS = 5 * 60 * 1000
const dnsCache = new Map<string, { private: boolean; expires: number }>()

export async function previewEndpoint(): Promise<{ port: number; token: string }> {
  if (server && port) return { port, token }
  // 并发调用（同时点开多个预览）时共用同一个启动过程，避免起两个本地服务、其中一个泄漏
  if (starting) return starting
  installQuitHook()
  starting = (async () => {
    token = crypto.randomBytes(12).toString('hex')
    const created = http.createServer((req, res) => {
      void handle(req, res)
    })
    server = created
    // 监听失败/端口异常必须有人接住，否则会变成未捕获异常把主进程带崩
    created.on('error', (err: Error) => {
      console.error('[preview] server error', err)
      if (server === created) {
        server = null
        port = 0
        token = ''
      }
      try {
        if (created.listening) created.close()
      } catch {
        /* ignore */
      }
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err)
        created.once('error', onError)
        created.listen(0, '127.0.0.1', () => {
          created.off('error', onError)
          resolve()
        })
      })
      const address = created.address()
      if (!address || typeof address === 'string') throw new Error('预览服务启动失败')
      port = address.port
      return { port, token }
    } catch (err) {
      if (server === created) {
        server = null
        port = 0
        token = ''
      }
      try {
        if (created.listening) created.close()
      } catch {
        /* ignore */
      }
      throw err
    }
  })()
  try {
    return await starting
  } finally {
    starting = null
  }
}

/** 关闭本地预览服务（应用退出时调用），可重复调用 */
export function stopPreviewServer(): void {
  const current = server
  server = null
  port = 0
  token = ''
  starting = null
  if (!current) return
  try {
    current.close()
  } catch {
    /* ignore */
  }
  try {
    current.closeAllConnections()
  } catch {
    /* ignore */
  }
}

/** 退出钩子只注册一次，重复调用 previewEndpoint 不会叠加监听 */
function installQuitHook(): void {
  if (quitHookInstalled) return
  quitHookInstalled = true
  try {
    app.once('will-quit', () => stopPreviewServer())
  } catch {
    /* 非 Electron 运行环境（如单元测试）里忽略 */
  }
}

export function previewUrl(target: string, path: string, referer?: string): string {
  // 端口 0 说明本地服务没起来，不能把坏 URL 交给 renderer
  if (!port || !token) throw new Error('预览服务未启动')
  return (
    'http://127.0.0.1:' +
    port +
    path +
    '?url=' +
    encodeURIComponent(target) +
    '&t=' +
    token +
    '&ref=' +
    encodeURIComponent(referer ?? '')
  )
}

export async function fetchTextPreview(url: string, referer: string, maxBytes = 2 * 1024 * 1024): Promise<string> {
  const buf = await fetchRemote(url, referer, maxBytes)
  return decodeText(buf)
}

function cors(res: http.ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges')
}

/** 判断 IPv4 是否属于本机/内网/保留地址 */
function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true
  const [a, b] = parts
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  )
}

/** 判断 IPv6 是否属于本机/内网/链路本地，含 IPv4 映射地址 */
function isPrivateIPv6(ip: string): boolean {
  const v = ip.toLowerCase()
  if (v === '::' || v === '::1') return true
  if (/^f[cd]/.test(v)) return true // fc00::/7
  if (/^fe[89ab]/.test(v)) return true // fe80::/10
  const mapped4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(v)
  if (mapped4) return isPrivateIPv4(mapped4[1])
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v)
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16)
    const lo = parseInt(mappedHex[2], 16)
    return isPrivateIPv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.'))
  }
  return false
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')
}

/**
 * SSRF 防护：只允许访问解析到公网地址的 http(s) 目标。
 * 解析失败直接拒绝（fail closed），不信任 URL 里的各种写法；结果按域缓存。
 */
export async function assertPublicTarget(target: string): Promise<void> {
  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    throw new Error('无效链接')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('不支持的协议')
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) throw new Error('无效主机名')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('禁止访问本机/内网地址')
  }
  const now = Date.now()
  const cached = dnsCache.get(host)
  if (cached && cached.expires > now) {
    if (cached.private) throw new Error('禁止访问本机/内网地址')
    return
  }
  let addresses: string[]
  if (isIpLiteral(host)) {
    addresses = [host]
  } else {
    try {
      const resolved = await dns.promises.lookup(host, { all: true, verbatim: true })
      addresses = resolved.map((item) => item.address)
    } catch {
      throw new Error('域名解析失败')
    }
  }
  if (!addresses.length) throw new Error('域名解析失败')
  const isPrivate = addresses.some((address) =>
    address.includes(':') ? isPrivateIPv6(address) : isPrivateIPv4(address)
  )
  if (dnsCache.size > 512) dnsCache.clear()
  dnsCache.set(host, { private: isPrivate, expires: now + DNS_CACHE_TTL_MS })
  if (isPrivate) throw new Error('禁止访问本机/内网地址')
}

/**
 * 预览代理的目标校验：默认只允许公网地址（防 SSRF）。
 * 设置里显式开启「局域网预览」后放行本机/内网地址，但仍只允许 http(s) 协议。
 */
export async function assertPreviewTarget(target: string): Promise<void> {
  if (!getSettings().allowPrivatePreview) return assertPublicTarget(target)
  let parsed: URL
  try {
    parsed = new URL(target)
  } catch {
    throw new Error('无效链接')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('不支持的协议')
  if (!parsed.hostname) throw new Error('无效主机名')
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

function resolveRedirectLocation(location: string | string[] | undefined, base: string): string | null {
  const raw = Array.isArray(location) ? location[0] : location
  if (!raw) return null
  try {
    return new URL(raw, base).href
  } catch {
    return null
  }
}

/** Electron 的 IncomingMessage 类型未声明 resume，但运行时是 Node Readable 流 */
function drainResponse(response: unknown): void {
  try {
    ;(response as NodeJS.ReadableStream).resume()
  } catch {
    /* ignore */
  }
}

function headerOf(headers: Record<string, string | string[] | undefined>, name: string): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name || value == null) continue
    return Array.isArray(value) ? (value[0] ?? '') : String(value)
  }
  return ''
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  cors(res)
  try {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end()
      return
    }
    if (parsed.searchParams.get('t') !== token) {
      res.writeHead(403).end('forbidden')
      return
    }
    const target = parsed.searchParams.get('url') ?? ''
    const referer = parsed.searchParams.get('ref') ?? ''
    if (!/^https?:/i.test(target)) {
      res.writeHead(400).end('bad url')
      return
    }
    // 所有转发路径统一做 SSRF 校验：只有解析到公网地址的目标才允许代理
    try {
      await assertPreviewTarget(target)
    } catch (err) {
      res.writeHead(403).end('blocked: ' + ((err as Error).message ?? 'blocked'))
      return
    }
    if (parsed.pathname === '/file') {
      streamFile(req, res, target, referer)
      return
    }
    if (parsed.pathname === '/text') {
      const text = await fetchTextPreview(target, referer)
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(text)
      return
    }
    if (parsed.pathname === '/hls') {
      const buf = await fetchRemote(target, referer, 16 * 1024 * 1024)
      const playlist = decodeText(buf)
      const rewritten = rewritePlaylist(playlist, target, referer)
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' })
      res.end(rewritten)
      return
    }
    if (parsed.pathname === '/hls-seg' || parsed.pathname === '/key') {
      const ext = (target.split('?')[0].split('.').pop() ?? '').toLowerCase()
      const type =
        parsed.pathname === '/key'
          ? 'application/octet-stream'
          : ext === 'm4s' || ext === 'mp4'
            ? 'video/mp4'
            : ext === 'aac' || ext === 'm4a'
              ? 'audio/mp4'
              : 'video/mp2t'
      streamSegment(req, res, target, referer, type)
      return
    }
    res.writeHead(404).end('not found')
  } catch (err) {
    if (!res.headersSent) res.writeHead(502)
    res.end(String((err as Error).message ?? err))
  }
}

function resolveUrl(uri: string, base: string): string {
  try {
    return new URL(uri, base).href
  } catch {
    return uri
  }
}

function isPlaylist(url: string): boolean {
  return /\.m3u8?(\?|#|$)/i.test(url)
}

function rewritePlaylist(text: string, base: string, referer: string): string {
  const proxy = (abs: string, path: string) => previewUrl(abs, path, referer)
  const out: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      out.push(raw)
      continue
    }
    if (line.startsWith('#')) {
      if (/^#EXT-X-KEY/i.test(line)) {
        out.push(
          line.replace(/URI="([^"]+)"/i, (_m, uri: string) => 'URI="' + proxy(resolveUrl(uri, base), '/key') + '"')
        )
      } else if (/^#EXT-X-MAP/i.test(line)) {
        out.push(
          line.replace(/URI="([^"]+)"/i, (_m, uri: string) => 'URI="' + proxy(resolveUrl(uri, base), '/hls-seg') + '"')
        )
      } else {
        out.push(raw)
      }
      continue
    }
    const absolute = resolveUrl(line, base)
    out.push(proxy(absolute, isPlaylist(absolute) ? '/hls' : '/hls-seg'))
  }
  return out.join('\n')
}

function streamFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: string,
  referer: string,
  redirects = 5
): void {
  // 手动跟随重定向：每一跳都必须重新做 SSRF 校验，不能让 302 把代理带进内网
  const request = net.request({ url: target, method: 'GET', partition: PARTITION, useSessionCookies: true, redirect: 'manual' })
  request.setHeader('User-Agent', UA)
  request.setHeader('Accept', '*/*')
  if (referer) request.setHeader('Referer', referer)
  if (req.headers.range) request.setHeader('Range', req.headers.range)

  let handedOff = false
  const onClose = () => {
    try {
      request.abort()
    } catch {
      /* ignore */
    }
  }
  const blocked = (message: string) => {
    if (!res.headersSent) res.writeHead(403, { 'Content-Type': 'text/plain' })
    try {
      res.end('blocked: ' + message)
    } catch {
      /* ignore */
    }
  }
  // redirect:'manual' 下 Electron 不投递 3xx 响应，而是触发 redirect 事件后取消原请求（error: Redirect was cancelled）。
  // 必须在这里接管：先校验重定向目标，再发起新一轮请求；原请求的取消错误由 handedOff 忽略。
  request.on('redirect', (_statusCode, _method, redirectUrl) => {
    if (handedOff) return
    handedOff = true
    req.off('close', onClose)
    try {
      request.abort()
    } catch {
      /* ignore */
    }
    if (redirects <= 0) {
      blocked('重定向次数过多')
      return
    }
    const next = resolveRedirectLocation(redirectUrl, target)
    if (!next) {
      blocked('重定向地址无效')
      return
    }
    void assertPreviewTarget(next).then(
      () => streamFile(req, res, next, referer, redirects - 1),
      (err: Error) => blocked(err.message || 'blocked')
    )
  })
  request.on('response', (response) => {
    if (handedOff) return
    const status = response.statusCode ?? 0
    if (REDIRECT_STATUS.has(status) && response.headers.location) {
      // 兜底：若运行时把 3xx 作为普通响应投递，也按逐跳校验处理，绝不透传 Location
      handedOff = true
      req.off('close', onClose)
      drainResponse(response)
      if (redirects <= 0) {
        blocked('重定向次数过多')
        return
      }
      const next = resolveRedirectLocation(response.headers.location, target)
      if (!next) {
        blocked('重定向地址无效')
        return
      }
      void assertPreviewTarget(next).then(
        () => streamFile(req, res, next, referer, redirects - 1),
        (err: Error) => blocked(err.message || 'blocked')
      )
      return
    }
    const headers: Record<string, string> = {}
    const copy = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'last-modified', 'etag']
    for (const [key, value] of Object.entries(response.headers)) {
      if (copy.includes(key.toLowerCase())) headers[key] = Array.isArray(value) ? value[0] : String(value)
    }
    if (!headers['accept-ranges']) headers['accept-ranges'] = 'bytes'
    headers['Access-Control-Allow-Origin'] = '*'
    res.writeHead(response.statusCode, headers)
    ;(response as unknown as NodeJS.ReadableStream).pipe(res as unknown as NodeJS.WritableStream)
    response.on('error', () => {
      try {
        res.end()
      } catch {
        /* ignore */
      }
    })
  })
  request.on('error', (err: Error) => {
    // 手动重定向取消原请求会触发 "Redirect was cancelled"，已由 redirect 事件接管
    if (handedOff) return
    if (res.headersSent) {
      try {
        res.end()
      } catch {
        /* ignore */
      }
      return
    }
    if (shouldFallbackNetworkError(err)) {
      nodeStreamTo(target, referer, req.headers.range, res, assertPreviewTarget).catch((fallbackErr: Error) => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' })
        res.end('proxy error: ' + fallbackErr.message)
      })
      return
    }
    res.writeHead(502, { 'Content-Type': 'text/plain' })
    res.end('proxy error: ' + err.message)
  })
  request.end()
  req.on('close', onClose)
}

/**
 * HLS 分片/密钥流式转发：Electron net 的每个 chunk 直接 write 给客户端，边下边转，
 * 不再整段缓冲（旧实现允许 128MB 缓冲，大分片/恶意响应会让主进程内存暴涨）。
 */
function streamSegment(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: string,
  referer: string,
  contentType: string,
  redirects = 5
): void {
  const request = net.request({ url: target, method: 'GET', partition: PARTITION, useSessionCookies: true, redirect: 'manual' })
  request.setHeader('User-Agent', UA)
  request.setHeader('Accept', '*/*')
  if (referer) request.setHeader('Referer', referer)
  if (req.headers.range) request.setHeader('Range', req.headers.range)

  let total = 0
  let finished = false
  let timer: NodeJS.Timeout | null = null

  const clearTimer = (): void => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
  const finish = (): void => {
    if (finished) return
    finished = true
    clearTimer()
    try {
      res.end()
    } catch {
      /* ignore */
    }
  }
  const fail = (err: Error): void => {
    if (finished) return
    finished = true
    clearTimer()
    try {
      request.abort()
    } catch {
      /* ignore */
    }
    if (res.headersSent) {
      try {
        res.end()
      } catch {
        /* ignore */
      }
      return
    }
    if (shouldFallbackNetworkError(err)) {
      nodeStreamTo(target, referer, req.headers.range, res, assertPreviewTarget).catch((fallbackErr: Error) => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' })
        try {
          res.end('proxy error: ' + fallbackErr.message)
        } catch {
          /* ignore */
        }
      })
      return
    }
    try {
      res.writeHead(502, { 'Content-Type': 'text/plain' })
      res.end('proxy error: ' + err.message)
    } catch {
      /* ignore */
    }
  }
  // 按空闲时间超时：分片下载中每收到一块就重置，避免慢速大分片被总时长误杀
  const touch = (): void => {
    clearTimer()
    timer = setTimeout(() => fail(new Error('预览请求超时')), 45000)
  }

  const onClientClose = () => {
    clearTimer()
    if (!finished) {
      finished = true
      try {
        request.abort()
      } catch {
        /* ignore */
      }
    }
  }

  const blockRedirect = (message: string): void => {
    if (!res.headersSent) {
      try {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        res.end('blocked: ' + message)
      } catch {
        /* ignore */
      }
    } else {
      try {
        res.end()
      } catch {
        /* ignore */
      }
    }
  }
  const handOffRedirect = (location: string | string[] | undefined): void => {
    // 让旧请求的响应/错误/超时监听全部失效：跳数耗尽直接拒绝，否则交给新一轮带 SSRF 校验的请求接管
    finished = true
    clearTimer()
    req.off('close', onClientClose)
    if (redirects <= 0) {
      blockRedirect('重定向次数过多')
      return
    }
    const next = resolveRedirectLocation(location, target)
    if (!next) {
      blockRedirect('重定向地址无效')
      return
    }
    void assertPreviewTarget(next).then(
      () => streamSegment(req, res, next, referer, contentType, redirects - 1),
      (err: Error) => blockRedirect(err.message || 'blocked')
    )
  }
  request.on('redirect', (_statusCode, _method, redirectUrl) => {
    if (finished) return
    try {
      request.abort()
    } catch {
      /* ignore */
    }
    handOffRedirect(redirectUrl)
  })
  request.on('response', (response) => {
    if (finished) return
    const status = response.statusCode ?? 0
    if (REDIRECT_STATUS.has(status) && response.headers.location) {
      drainResponse(response)
      handOffRedirect(response.headers.location)
      return
    }
    if (status >= 400) {
      fail(new Error('HTTP ' + status))
      return
    }
    touch()
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*'
    }
    const length = headerOf(response.headers, 'content-length')
    if (length) headers['Content-Length'] = length
    try {
      res.writeHead(response.statusCode, headers)
    } catch {
      fail(new Error('响应写入失败'))
      return
    }
    const stream = response as unknown as { pause?: () => void; resume?: () => void }
    response.on('data', (chunk: Buffer) => {
      if (finished) return
      total += chunk.length
      if (total > MAX_SEGMENT_BYTES) {
        // 超过单请求上限：直接销毁连接，绝不让缓冲继续增长
        finished = true
        clearTimer()
        try {
          request.abort()
        } catch {
          /* ignore */
        }
        try {
          res.destroy()
        } catch {
          /* ignore */
        }
        return
      }
      touch()
      try {
        if (res.write(chunk) === false) {
          try {
            stream.pause?.()
          } catch {
            /* ignore */
          }
          res.once('drain', () => {
            try {
              stream.resume?.()
            } catch {
              /* ignore */
            }
          })
        }
      } catch {
        finish()
      }
    })
    response.on('end', () => finish())
    response.on('error', () => finish())
  })
  request.on('error', (err: Error) => fail(err))
  req.on('close', onClientClose)
  touch()
  request.end()
}

function fetchRemote(url: string, referer: string, maxBytes: number): Promise<Buffer> {
  return fetchRemoteNet(url, referer, maxBytes).catch((err: Error) => {
    if (!shouldFallbackNetworkError(err)) throw err
    // Node 回退同样逐跳校验重定向，避免绕过 SSRF 防护
    return nodeRequestBuffer(url, {
      headers: referer ? { Referer: referer } : undefined,
      maxBytes,
      timeoutMs: 45000,
      validateRedirect: assertPreviewTarget
    }).then((r) => r.body)
  })
}

function fetchRemoteNet(url: string, referer: string, maxBytes: number, redirects = 5): Promise<Buffer> {
  let timer: NodeJS.Timeout | null = null
  const request = net.request({ url, method: 'GET', partition: PARTITION, useSessionCookies: true, redirect: 'manual' })
  request.setHeader('User-Agent', UA)
  request.setHeader('Accept', '*/*')
  if (referer) request.setHeader('Referer', referer)
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      try {
        request.abort()
      } catch {
        /* ignore */
      }
      reject(err)
    }
    timer = setTimeout(() => fail(new Error('预览请求超时')), 45000)
    const handOff = (location: string | string[] | undefined): void => {
      if (settled) return
      // 旧请求已交棒，禁止它的 error（含 Redirect was cancelled）/end 再 settle 当前 Promise
      settled = true
      try {
        request.abort()
      } catch {
        /* ignore */
      }
      if (redirects <= 0) {
        reject(new Error('重定向次数过多'))
        return
      }
      const next = resolveRedirectLocation(location, url)
      if (!next) {
        reject(new Error('重定向地址无效'))
        return
      }
      void assertPreviewTarget(next).then(
        () => fetchRemoteNet(next, referer, maxBytes, redirects - 1).then(resolve, reject),
        (err: Error) => reject(new Error('blocked: ' + (err.message || 'blocked')))
      )
    }
    // redirect:'manual' 时 Electron 触发 redirect 事件并取消原请求，不会走 response
    request.on('redirect', (_statusCode, _method, redirectUrl) => handOff(redirectUrl))
    request.on('response', (response) => {
      if (settled) return
      const status = response.statusCode ?? 0
      if (REDIRECT_STATUS.has(status) && response.headers.location) {
        drainResponse(response)
        handOff(response.headers.location)
        return
      }
      if (status >= 400) {
        fail(new Error('HTTP ' + status))
        return
      }
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          fail(new Error('内容过大'))
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        if (settled) return
        settled = true
        resolve(Buffer.concat(chunks))
      })
      response.on('error', (err: Error) => fail(err))
    })
    request.on('error', (err: Error) => fail(err))
    request.end()
  }).finally(() => {
    // 成功/超时/超限/HTTP 错误/net 错误所有路径统一清理定时器
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  })
}
