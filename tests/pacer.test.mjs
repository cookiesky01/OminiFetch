import test from 'node:test'
import assert from 'node:assert/strict'
import { Pacer } from './.out/main/util/pacer.js'

test('不限速时 consume 立即返回', async () => {
  const pacer = new Pacer(0)
  assert.equal(pacer.enabled, false)
  const started = Date.now()
  await pacer.consume(10 * 1024 * 1024)
  assert.ok(Date.now() - started < 50, '不限速不应等待')
})

test('单连接按设定速率等待', async () => {
  // 1024 KB/s = 1MB/s，吃 512KB 约等于 0.5 秒
  const pacer = new Pacer(1024)
  const started = Date.now()
  await pacer.consume(512 * 1024)
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 400, '实际等待 ' + elapsed + 'ms，短于预期说明限速失效')
  assert.ok(elapsed <= 1500, '实际等待 ' + elapsed + 'ms，远超预期')
})

test('并发连接共享同一条时间线，不会各算各的', async () => {
  // 两个连接各吃 256KB：串行预约应接近 0.5 秒；
  // 如果每个连接各自重置窗口，总耗时会明显更短（这正是修复前的 bug）
  const pacer = new Pacer(1024)
  const started = Date.now()
  await Promise.all([pacer.consume(256 * 1024), pacer.consume(256 * 1024)])
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 400, '并发实际耗时 ' + elapsed + 'ms，说明限速被多连接绕过了')
})

test('空闲后重新起算，不会被历史预约压住', async () => {
  const pacer = new Pacer(1024)
  await pacer.consume(1024 * 1024) // 预约掉 1 秒
  await new Promise((resolve) => setTimeout(resolve, 1200))
  const started = Date.now()
  await pacer.consume(1024) // 1KB，约 1ms
  const elapsed = Date.now() - started
  assert.ok(elapsed < 200, '空闲后应重新起算，实际等待 ' + elapsed + 'ms')
})
