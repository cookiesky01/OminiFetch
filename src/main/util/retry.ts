/** 服务器限流相关的状态码：429 Too Many Requests / 503 Service Unavailable */
export function isRateLimitStatus(status: number): boolean {
  return status === 429 || status === 503
}

/**
 * 解析 Retry-After 响应头，返回建议等待的毫秒数。
 * 支持两种格式：秒数（如 "120"）与 HTTP 日期（如 "Wed, 21 Oct 2026 07:28:00 GMT"）。
 * 缺失、无法解析或已过期时返回 0；单次等待上限 5 分钟。
 */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number {
  if (!value) return 0
  const text = value.trim()
  if (!text) return 0
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text)
    if (!Number.isFinite(seconds) || seconds <= 0) return 0
    return Math.min(300_000, Math.round(seconds * 1000))
  }
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return 0
  const delta = at - now
  return delta > 0 ? Math.min(300_000, delta) : 0
}

/**
 * 限流重试的等待时间：优先服从 Retry-After，没有就指数退避。
 * attempt 从 1 开始（1s、2s、4s…），指数退避上限 30 秒。
 */
export function rateLimitDelay(retryAfterMs: number, attempt: number): number {
  if (retryAfterMs > 0) return Math.min(300_000, retryAfterMs)
  const capped = Math.min(30_000, 1000 * 2 ** Math.max(0, attempt - 1))
  return capped
}

/** 带 HTTP 状态码的错误（限流重试靠它判断，不解析错误文案） */
export interface HttpStatusError extends Error {
  httpStatus?: number
  retryAfterMs?: number
}

export function isRateLimitError(err: unknown): boolean {
  const status = (err as HttpStatusError | undefined)?.httpStatus
  return typeof status === 'number' && isRateLimitStatus(status)
}
