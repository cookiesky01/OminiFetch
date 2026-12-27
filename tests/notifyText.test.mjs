import { test } from 'node:test'
import assert from 'node:assert/strict'

import { notifyText } from './.out/main/util/notifyText.js'

test('全部成功时的下载完成通知文案', () => {
  assert.deepEqual(notifyText(3, 0), {
    title: 'OmniFetch · 下载全部完成',
    body: '共 3 个任务完成'
  })
})

test('含失败任务时的下载完成通知文案', () => {
  assert.deepEqual(notifyText(2, 1), {
    title: 'OmniFetch · 下载完成（含失败）',
    body: '共 2 个任务完成，1 个失败'
  })
})

test('非法计数按 0 处理，不出现 NaN 或负数', () => {
  assert.deepEqual(notifyText(Number.NaN, -3), {
    title: 'OmniFetch · 下载全部完成',
    body: '共 0 个任务完成'
  })
})
