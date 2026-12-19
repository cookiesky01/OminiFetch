import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  isRateLimitStatus,
  parseRetryAfter,
  rateLimitDelay,
  isRateLimitError
} from './.out/main/util/retry.js'

test('isRateLimitStatus 只认 429/503', () => {
  assert.equal(isRateLimitStatus(429), true)
  assert.equal(isRateLimitStatus(503), true)
  assert.equal(isRateLimitStatus(500), false)
  assert.equal(isRateLimitStatus(404), false)
  assert.equal(isRateLimitStatus(200), false)
})

test('parseRetryAfter 解析秒数', () => {
  assert.equal(parseRetryAfter('120'), 120_000)
  assert.equal(parseRetryAfter('1'), 1000)
  assert.equal(parseRetryAfter('0.5'), 500)
})

test('parseRetryAfter 解析 HTTP 日期', () => {
  const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT')
  assert.equal(parseRetryAfter('Wed, 21 Oct 2026 07:28:30 GMT', now), 30_000)
})

test('parseRetryAfter 处理缺失、非法、过期与超大值', () => {
  assert.equal(parseRetryAfter(null), 0)
  assert.equal(parseRetryAfter(undefined), 0)
  assert.equal(parseRetryAfter(''), 0)
  assert.equal(parseRetryAfter('soon'), 0)
  assert.equal(parseRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT', Date.parse('Wed, 21 Oct 2026 07:29:00 GMT')), 0)
  assert.equal(parseRetryAfter('99999'), 300_000)
})

test('rateLimitDelay 优先 Retry-After，否则指数退避', () => {
  assert.equal(rateLimitDelay(5000, 1), 5000)
  assert.equal(rateLimitDelay(0, 1), 1000)
  assert.equal(rateLimitDelay(0, 2), 2000)
  assert.equal(rateLimitDelay(0, 3), 4000)
  assert.equal(rateLimitDelay(0, 99), 30_000)
})

test('isRateLimitError 依据状态码而非文案', () => {
  const err = new Error('HTTP 429')
  assert.equal(isRateLimitError(err), false)
  err.httpStatus = 429
  assert.equal(isRateLimitError(err), true)
  const err503 = new Error('HTTP 503')
  err503.httpStatus = 503
  assert.equal(isRateLimitError(err503), true)
  const err500 = new Error('HTTP 500')
  err500.httpStatus = 500
  assert.equal(isRateLimitError(err500), false)
  assert.equal(isRateLimitError(null), false)
})
