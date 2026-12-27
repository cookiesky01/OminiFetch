import http from 'node:http'
import https from 'node:https'
import type { IncomingMessage } from 'node:http'
import { session } from 'electron'
import { PARTITION } from './constants'
import { withNodeProxy } from './nodeProxy'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function defaultHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...(extra ?? {})
  }
}

export interface NodeResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
  url: string
}

export function shouldFallbackNetworkError(err: unknown): boolean {
  const message = String((err as Error)?.message ?? err ?? '')
  return /ERR_BLOCKED_BY_CLIENT|ERR_FAILED|ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|ERR_NETWORK|net::/i.test(message)
}

export async function cookieHeaderFor(url: string): Promise<string> {
  try {
    const cookies = await session.fromPartition(PARTITION).cookies.get({ url })
    return cookies.map((c) => c.name + '=' + c.value).join('; ')
  } catch {
    return ''
  }
}

function flattenHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
  }
  return out
}

function makeAbortError(): Error {
  const err = new Error('ABORTED')
  err.name = 'AbortError'
  return err
}

/** Node 原生 HTTP 请求（绕开 Chromium 网络层的拦截/追踪保护） */
export interface NodeRequestOptions {
  method?: string
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
  signal?: AbortSignal
  /** 默认跟随重定向；error/manual 由调用方决定是否自行处理 */
  redirect?: 'follow' | 'error' | 'manual'
  /** 每次跟随重定向前调用（如 SSRF 校验），抛错即终止 */
  validateRedirect?: (url: string) => Promise<void>
}

function resolveRedirectLocation(location: string | string[] | undefined, base: string): string | null {
  const raw = Array.isArray(location) ? location[0] : location
  if (!raw) return null
  try {
    return new URL(raw, base).href
  } catch {
    return null
  }
}

export function nodeRequestBuffer(url: string, options: NodeRequestOptions = {}): Promise<NodeResponse> {
  const timeoutMs = options.timeoutMs ?? 30000
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024
  const redirect = options.redirect ?? 'follow'
  return new Promise((resolve, reject) => {
    const visit = (target: string, redirects: number) => {
      if (options.signal?.aborted) {
        reject(makeAbortError())
        return
      }
      let parsed: URL
      try {
        parsed = new URL(target)
      } catch {
        reject(new Error('无效链接: ' + target))
        return
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        reject(new Error('不支持的协议: ' + parsed.protocol))
        return
      }
      const mod = parsed.protocol === 'https:' ? https : http
      const headers = defaultHeaders(options.headers)
      const req = mod.request(
        parsed,
        withNodeProxy(parsed, { method: options.method ?? 'GET', headers, timeout: timeoutMs }),
        (res) => {
          const status = res.statusCode ?? 0
          const isRedirect = [301, 302, 303, 307, 308].includes(status) && !!res.headers.location
          if (isRedirect && redirect === 'error') {
            res.resume()
            reject(new Error('不允许重定向'))
            return
          }
          if (isRedirect && redirect === 'follow' && redirects > 0) {
            res.resume()
            const next = resolveRedirectLocation(res.headers.location, target)
            if (!next) {
              reject(new Error('重定向地址无效'))
              return
            }
            Promise.resolve()
              .then(async () => {
                if (options.validateRedirect) await options.validateRedirect(next)
              })
              .then(() => visit(next, redirects - 1), reject)
            return
          }
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > maxBytes) {
              req.destroy(new Error('响应体过大'))
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () => {
            resolve({ status, headers: flattenHeaders(res.headers), body: Buffer.concat(chunks), url: target })
          })
          res.on('error', reject)
        }
      )
      const onAbort = () => req.destroy(makeAbortError())
      options.signal?.addEventListener('abort', onAbort, { once: true })
      req.on('close', () => options.signal?.removeEventListener('abort', onAbort))
      req.on('error', reject)
      req.on('timeout', () => req.destroy(new Error('请求超时')))
      req.end()
    }
    visit(url, 5)
  })
}

/** Node 原生 Range 流式下载 */
export async function nodeRangeStream(
  url: string,
  headers: Record<string, string> | undefined,
  start: number,
  end: number,
  write: (chunk: Buffer) => void | Promise<void>,
  signal: AbortSignal
): Promise<void> {
  const cookie = await cookieHeaderFor(url)
  const merged = defaultHeaders(headers)
  if (cookie) merged.Cookie = cookie

  await new Promise<void>((resolve, reject) => {
    const visit = (target: string, redirects: number): void => {
      let parsed: URL
      try {
        parsed = new URL(target)
      } catch {
        reject(new Error('无效链接'))
        return
      }
      const mod = parsed.protocol === 'https:' ? https : http
      if (start > 0 || end >= 0) merged.Range = 'bytes=' + start + '-' + (end >= 0 ? end : '')
      else delete merged.Range
      const req = mod.request(parsed, withNodeProxy(parsed, { method: 'GET', headers: merged, timeout: 60000 }), (res: IncomingMessage) => {
        const status = res.statusCode ?? 0
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirects > 0) {
          res.resume()
          const next = resolveRedirectLocation(res.headers.location, target)
          if (!next) {
            reject(new Error('重定向地址无效'))
            return
          }
          visit(next, redirects - 1)
          return
        }
        if (status !== 200 && status !== 206) {
          res.resume()
          reject(new Error('HTTP ' + status))
          return
        }
        if (status === 200 && start > 0) {
          res.resume()
          reject(new Error('服务器不支持断点续传'))
          return
        }
        res.on('data', (chunk: Buffer) => {
          if (signal.aborted) {
            req.destroy(makeAbortError())
            return
          }
          let pending: void | Promise<void>
          try {
            pending = write(chunk)
          } catch (err) {
            req.destroy(err as Error)
            return
          }
          // 写入方返回 Promise（限速等待）时暂停读取，写完再继续，避免内存无限堆积
          if (pending && typeof (pending as Promise<void>).then === 'function') {
            res.pause()
            ;(pending as Promise<void>).then(
              () => {
                if (!signal.aborted) res.resume()
              },
              (err) => req.destroy(err as Error)
            )
          }
        })
        res.on('end', () => resolve())
        res.on('error', reject)
      })
      const onAbort = () => req.destroy(makeAbortError())
      signal.addEventListener('abort', onAbort, { once: true })
      req.on('close', () => signal.removeEventListener('abort', onAbort))
      req.on('error', reject)
      req.on('timeout', () => req.destroy(new Error('请求超时')))
      req.end()
    }
    visit(url, 5)
  })
}

/** Node 原生流式响应（带 Range），用于预览代理 */
export async function nodeStreamTo(
  target: string,
  referer: string,
  rangeHeader: string | undefined,
  response: http.ServerResponse,
  /** 跟随重定向前的校验钩子（SSRF 防护）；不传则只做协议与跳数限制 */
  validateRedirect?: (url: string) => Promise<void>,
  redirects = 5
): Promise<void> {
  const cookie = await cookieHeaderFor(target)
  const headers = defaultHeaders(referer ? { Referer: referer } : undefined)
  if (cookie) headers.Cookie = cookie
  if (rangeHeader) headers.Range = rangeHeader

  await new Promise<void>((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(target)
    } catch {
      reject(new Error('无效链接'))
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      reject(new Error('不支持的协议: ' + parsed.protocol))
      return
    }
    const mod = parsed.protocol === 'https:' ? https : http
    const req = mod.request(parsed, withNodeProxy(parsed, { method: 'GET', headers, timeout: 60000 }), (res) => {
      const status = res.statusCode ?? 0
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume()
        // 跳数耗尽时禁止把 3xx 透传给浏览器，避免浏览器直接跟随未校验的 Location
        if (redirects <= 0) {
          reject(new Error('重定向次数过多'))
          return
        }
        const next = resolveRedirectLocation(res.headers.location, target)
        if (!next) {
          reject(new Error('重定向地址无效'))
          return
        }
        Promise.resolve()
          .then(async () => {
            if (validateRedirect) await validateRedirect(next)
          })
          .then(() => nodeStreamTo(next, referer, rangeHeader, response, validateRedirect, redirects - 1))
          .then(resolve, reject)
        return
      }
      const passthrough = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'last-modified', 'etag']
      const out: Record<string, string> = {}
      for (const key of passthrough) {
        const value = res.headers[key]
        if (value) out[key] = Array.isArray(value) ? value.join(', ') : String(value)
      }
      out['access-control-allow-origin'] = '*'
      response.writeHead(res.statusCode ?? 502, out)
      res.pipe(response)
      res.on('end', () => resolve())
      res.on('error', reject)
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('请求超时')))
    req.end()
  })
}
