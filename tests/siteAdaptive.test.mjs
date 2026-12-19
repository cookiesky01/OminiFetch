import test from 'node:test'
import assert from 'node:assert/strict'
import {
  siteMaxConnections,
  siteCooldownRemainingMs,
  noteSiteRateLimit,
  noteSiteSuccess,
  resetSiteAdaptive
} from './.out/main/util/siteAdaptive.js'

const A = 'https://cdn.example.com/a/1.ts'
const B = 'https://other.example.net/b/1.ts'

test('默认按调用方期望并发，未限流时不下调', () => {
  resetSiteAdaptive()
  assert.equal(siteMaxConnections(A, 8), 8)
  assert.equal(siteMaxConnections(A), 8)
})

test('被限流后并发减半，冷却期内不超过新上限', () => {
  resetSiteAdaptive()
  siteMaxConnections(A, 8)
  const now = 1_000_000
  const limit = noteSiteRateLimit(A, 0, now)
  assert.equal(limit, 4)
  assert.equal(siteMaxConnections(A, 8), 4)
  assert.equal(siteMaxConnections(A, 16), 4)
  // 冷却默认 30 秒
  assert.equal(siteCooldownRemainingMs(A, now), 30_000)
  assert.equal(siteCooldownRemainingMs(A, now + 30_000), 0)
})

test('连续限流一路降到 1 条连接，不会降到 0', () => {
  resetSiteAdaptive()
  siteMaxConnections(A, 8)
  noteSiteRateLimit(A)
  noteSiteRateLimit(A)
  const limit = noteSiteRateLimit(A)
  assert.equal(limit, 1)
  assert.equal(siteMaxConnections(A, 8), 1)
  assert.equal(noteSiteRateLimit(A), 1)
})

test('冷却期内成功不恢复并发', () => {
  resetSiteAdaptive()
  siteMaxConnections(A, 8)
  const now = 5_000_000
  noteSiteRateLimit(A, 0, now)
  assert.equal(siteMaxConnections(A, 8), 4)
  for (let i = 0; i < 10; i++) noteSiteSuccess(A, now + 1000)
  assert.equal(siteMaxConnections(A, 8), 4)
})

test('冷却结束后连续成功 5 次恢复一档', () => {
  resetSiteAdaptive()
  siteMaxConnections(A, 8)
  const now = 9_000_000
  noteSiteRateLimit(A, 0, now)
  const later = now + 30_000
  for (let i = 0; i < 4; i++) noteSiteSuccess(A, later + i)
  assert.equal(siteMaxConnections(A, 8), 4)
  noteSiteSuccess(A, later + 10)
  assert.equal(siteMaxConnections(A, 8), 5)
  for (let i = 0; i < 5; i++) noteSiteSuccess(A, later + 100 + i)
  assert.equal(siteMaxConnections(A, 8), 6)
})

test('恢复不会超过调用方当前期望值', () => {
  resetSiteAdaptive()
  siteMaxConnections(A, 8)
  const now = 12_000_000
  noteSiteRateLimit(A, 0, now)
  const later = now + 31_000
  for (let i = 0; i < 5; i++) noteSiteSuccess(A, later + i)
  // 恢复后上限是 5，但调用方这次只想要 2 条
  assert.equal(siteMaxConnections(A, 2), 2)
  assert.equal(siteMaxConnections(A, 8), 5)
})

test('不同站点互不影响', () => {
  resetSiteAdaptive()
  siteMaxConnections(A, 8)
  noteSiteRateLimit(A)
  assert.equal(siteMaxConnections(A, 8), 4)
  assert.equal(siteMaxConnections(B, 8), 8)
})

test('Retry-After 决定冷却时长，并限制在 30-120 秒', () => {
  resetSiteAdaptive()
  siteMaxConnections(A, 8)
  const now = 20_000_000
  noteSiteRateLimit(A, 5000, now)
  assert.equal(siteCooldownRemainingMs(A, now), 30_000)
  noteSiteRateLimit(A, 600_000, now)
  assert.equal(siteCooldownRemainingMs(A, now), 120_000)
  assert.equal(siteCooldownRemainingMs(A, now + 60_000), 60_000)
})
