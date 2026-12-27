import { net } from 'electron'
import { PARTITION } from './constants'
import { nodeRequestBuffer, shouldFallbackNetworkError } from './nodefetch'
import { isRateLimitStatus, parseRetryAfter } from './retry'
import { noteSiteRateLimit, noteSiteSuccess } from './siteAdaptive'

export interface RequestOptions {
  method?: string
  signal?: AbortSignal
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
  redirect?: 'follow' | 'error' | 'manual'
  body?: string | Buffer
}

export interface BufferedResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
  url: string
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export function defaultHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...(extra ?? {})
  }
}

export function normalizeHeaders(raw: Record<string, string[]>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ')
    else if (typeof v === 'string') out[k.toLowerCase()] = v
  }
  return out
}

export function header(headers: Record<string, string>, name: string): string {
  return headers[name.toLowerCase()] ?? ''
}

/** 用 Electron net 发起一次性请求（走 Chromium 网络栈，带登录态 cookie）；被 Chromium 拦截时自动回退 Node*/
export function requestBuffer(url: string, opts: RequestOptions = {}): Promise<BufferedResponse> {
  return requestBufferNet(url, opts).catch((err: Error) => {
    if (!shouldFallbackNetworkError(err)) throw err
    return nodeRequestBuffer(url, {
      method: opts.method,
      headers: opts.headers,
      timeoutMs: opts.timeoutMs,
      maxBytes: opts.maxBytes,
      signal: opts.signal,
      redirect: opts.redirect
    })
  })
}

function requestBufferNet(url: string, opts: RequestOptions = {}): Promise<BufferedResponse> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timeout = opts.timeoutMs ?? 25000
    const maxBytes = opts.maxBytes ?? 16 * 1024 * 1024
    let req: Electron.ClientRequest
    try {
      req = net.request({
        url,
        method: opts.method ?? 'GET',
        partition: PARTITION,
        useSessionCookies: true,
        redirect: opts.redirect ?? 'follow'
      })
    } catch (err) {
      reject(err)
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        req.abort()
      } catch {
        /* ignore */
      }
      reject(new Error('请求超时: ' + abbreviate(url)))
    }, timeout)

    const onAbort = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        req.abort()
      } catch {
        /* ignore */
      }
      const error = new Error('ABORTED')
      error.name = 'AbortError'
      reject(error)
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      fn()
    }

    req.on('response', (res) => {
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          try {
            req.abort()
          } catch {
            /* ignore */
          }
          finish(() => reject(new Error('响应体过大: ' + abbreviate(url))))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const status = res.statusCode
        const responseHeaders = normalizeHeaders(res.headers as unknown as Record<string, string[]>)
        // 按站点自适应并发：被限流就记住这个站点要慢一点，成功则慢慢恢复
        if (isRateLimitStatus(status)) {
          noteSiteRateLimit(url, parseRetryAfter(responseHeaders['retry-after']))
        } else if (status < 400) {
          noteSiteSuccess(url)
        }
        finish(() =>
          resolve({
            status,
            headers: responseHeaders,
            body: Buffer.concat(chunks),
            url
          })
        )
      })
      res.on('error', (err: Error) => finish(() => reject(err)))
      res.on('aborted', () => finish(() => reject(new Error('请求被中止'))))
    })
    req.on('error', (err: Error) => finish(() => reject(err)))
    req.on('abort', () => finish(() => reject(new Error('请求被中止'))))

    for (const [k, v] of Object.entries(defaultHeaders(opts.headers))) req.setHeader(k, v)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

export function decodeText(buf: Buffer, contentType?: string): string {
  let charset = ''
  const m = /charset=([^;]+)/i.exec(contentType ?? '')
  if (m) charset = m[1].trim().replace(/["']/g, '')
  if (!charset) {
    const head = buf.subarray(0, 4096).toString('latin1')
    const meta = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)
    if (meta) charset = meta[1]
  }
  charset = (charset || 'utf-8').toLowerCase()
  if (charset === 'utf8') charset = 'utf-8'
  if (charset === 'gb2312' || charset === 'gbk') charset = 'gb18030'
  try {
    return new TextDecoder(charset, { fatal: false }).decode(buf)
  } catch {
    return buf.toString('utf8')
  }
}

export async function getText(
  url: string,
  opts: RequestOptions = {}
): Promise<{ status: number; headers: Record<string, string>; text: string; url: string }> {
  const res = await requestBuffer(url, opts)
  return { status: res.status, headers: res.headers, text: decodeText(res.body, header(res.headers, 'content-type')), url: res.url }
}

export function abbreviate(url: string, max = 80): string {
  return url.length > max ? url.slice(0, max) + '…' : url
}
