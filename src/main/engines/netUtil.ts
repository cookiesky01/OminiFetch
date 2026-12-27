import { net } from 'electron'
import { PARTITION } from '../util/constants'
import { defaultHeaders } from '../util/net'
import { parseRetryAfter, type HttpStatusError } from '../util/retry'
import { noteSiteRateLimit, noteSiteSuccess } from '../util/siteAdaptive'

export function abortError(): Error {
  const err = new Error('ABORTED')
  err.name = 'AbortError'
  return err
}

/** 下载二进制到内存（用于密钥、分片、小文件） */
export function fetchBuffer(
  url: string,
  headers: Record<string, string> | undefined,
  signal: AbortSignal,
  maxBytes = 256 * 1024 * 1024,
  timeoutMs = 60000,
  /** 可选的 Range 头（HLS #EXT-X-BYTERANGE 分片共用同一个 URL 时必需） */
  range?: string
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError())
      return
    }
    let req: Electron.ClientRequest
    try {
      req = net.request({ url, method: 'GET', partition: PARTITION, useSessionCookies: true, redirect: 'follow' })
    } catch (err) {
      reject(err)
      return
    }
    for (const [k, v] of Object.entries(defaultHeaders(headers))) req.setHeader(k, v)
    if (range) req.setHeader('Range', range)

    let settled = false
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => finish(new Error('请求超时: ' + url.slice(0, 80))), timeoutMs)
    const onAbort = () => finish(abortError())
    const finish = (err?: Error, data?: Buffer) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (err) {
        try {
          req.abort()
        } catch {
          /* ignore */
        }
        reject(err)
      } else {
        resolve(data ?? Buffer.concat(chunks))
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })

    req.on('response', (res) => {
      if (res.statusCode >= 400) {
        // 把状态码和 Retry-After 带出去，分片重试才能区分「限流等一会」和「参数错误」
        const err = new Error('HTTP ' + res.statusCode + ': ' + url.slice(0, 100)) as HttpStatusError
        err.httpStatus = res.statusCode
        if (res.statusCode === 429 || res.statusCode === 503) {
          const raw = res.headers['retry-after']
          err.retryAfterMs = parseRetryAfter(Array.isArray(raw) ? raw[0] : raw)
          // 按站点记住限流：后续分片/其他任务会主动降并发
          noteSiteRateLimit(url, err.retryAfterMs)
        }
        finish(err)
        return
      }
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          finish(new Error('响应体过大'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        noteSiteSuccess(url)
        finish(undefined, Buffer.concat(chunks))
      })
      res.on('error', (err: Error) => finish(err))
      res.on('aborted', () => finish(new Error('连接中断')))
    })
    req.on('error', (err: Error) => finish(err))
    req.end()
  })
}

export async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let cursor = 0
  const runners = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/** 可被 AbortSignal 打断的等待：暂停/取消时立即返回，由调用方按 signal 退出 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let timer: NodeJS.Timeout | undefined
    const onAbort = (): void => {
      if (timer) clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function parseHexIv(value: string | undefined, seq: number): Buffer {
  if (value) {
    const hex = value.replace(/^0x/i, '')
    if (/^[0-9a-f]+$/i.test(hex)) {
      const buf = Buffer.from(hex, 'hex')
      if (buf.length === 16) return buf
      const padded = Buffer.alloc(16)
      buf.copy(padded, 16 - buf.length)
      return padded
    }
  }
  const iv = Buffer.alloc(16)
  iv.writeUInt32BE(seq >>> 0, 12)
  return iv
}
