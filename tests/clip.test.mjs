import { test } from 'node:test'
import assert from 'node:assert/strict'

import { formatClipHms, parseClipRange } from './.out/shared/clip.js'

test('片段范围：分:秒 与纯秒数', () => {
  assert.deepEqual(parseClipRange('1:23-2:30'), { start: 83, end: 150 })
  assert.deepEqual(parseClipRange('83-150'), { start: 83, end: 150 })
  assert.deepEqual(parseClipRange('01:02:03-01:05:00'), { start: 3723, end: 3900 })
})

test('片段范围：容忍空格、波浪号与中文“到”', () => {
  assert.deepEqual(parseClipRange('1:23 - 2:30'), { start: 83, end: 150 })
  assert.deepEqual(parseClipRange('83~150'), { start: 83, end: 150 })
  assert.deepEqual(parseClipRange('1:23到2:30'), { start: 83, end: 150 })
  assert.deepEqual(parseClipRange(' 0-5 '), { start: 0, end: 5 })
})

test('片段范围：非法格式或结束不晚于开始返回 null', () => {
  assert.equal(parseClipRange(''), null)
  assert.equal(parseClipRange('abc'), null)
  assert.equal(parseClipRange('1:23'), null)
  assert.equal(parseClipRange('10-5'), null)
  assert.equal(parseClipRange('10-10'), null)
  assert.equal(parseClipRange('1:2:3:4-5'), null)
  assert.equal(parseClipRange('1:xx-2:00'), null)
  assert.equal(parseClipRange('-5-10'), null)
})

test('片段标题格式化 HH:MM:SS', () => {
  assert.equal(formatClipHms(83), '00:01:23')
  assert.equal(formatClipHms(3723), '01:02:03')
  assert.equal(formatClipHms(0), '00:00:00')
  assert.equal(formatClipHms(-3), '00:00:00')
  assert.equal(formatClipHms(Number.NaN), '00:00:00')
})
