import { test } from 'node:test'
import assert from 'node:assert/strict'

import { detectLoginRequired } from './.out/main/util/loginHint.js'

test('普通网络错误不触发登录提示', () => {
  assert.equal(detectLoginRequired('请求超时: https://example.com/a.mp4'), null)
  assert.equal(detectLoginRequired('HTTP 404'), null)
  assert.equal(detectLoginRequired('下载不完整：收到 10 / 100 字节'), null)
  assert.equal(detectLoginRequired(undefined), null)
})

test('123 云盘需要登录时给出应用内扫码入口', () => {
  const hint = detectLoginRequired('123云盘下载需要先登录：请扫码登录后重试', {
    url: 'https://www.123pan.com/s/abc123',
    netdisk: { provider: 'pan123' }
  })
  assert.ok(hint)
  assert.equal(hint.provider, 'pan123')
  assert.equal(hint.label, '123云盘')
  assert.equal(hint.loginUrl, undefined)
})

test('百度/夸克网盘需要登录时给出对应内置浏览器登录页', () => {
  const baidu = detectLoginRequired('百度网盘要求登录后才能下载，请在应用内重新登录百度网盘', {
    netdisk: { provider: 'baidu' }
  })
  assert.equal(baidu?.label, '百度网盘')
  assert.equal(baidu?.loginUrl, 'https://pan.baidu.com')

  const quark = detectLoginRequired('夸克网盘登录状态已失效，请重新登录后再试', {
    netdisk: { provider: 'quark' }
  })
  assert.equal(quark?.label, '夸克网盘')
  assert.equal(quark?.loginUrl, 'https://pan.quark.cn')
})

test('站点下载失败按 URL 或站点名推断登录入口', () => {
  const bili = detectLoginRequired('需要登录 / 有权限限制', {
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    site: '哔哩哔哩'
  })
  assert.equal(bili?.label, 'B站')
  assert.equal(bili?.loginUrl, 'https://www.bilibili.com')

  const xhs = detectLoginRequired('小红书要求登录后才能看这篇笔记：请先用「登录」打开小红书完成验证', {
    url: 'https://www.xiaohongshu.com/explore/abc'
  })
  assert.equal(xhs?.label, '小红书')
  assert.equal(xhs?.loginUrl, 'https://www.xiaohongshu.com')

  const custom = detectLoginRequired('请先登录后下载', {
    url: 'https://cdn.example.org/file.zip',
    site: 'Example'
  })
  assert.equal(custom?.label, 'Example')
  assert.equal(custom?.loginUrl, 'https://cdn.example.org')
})

test('只有站点名或完全没有线索时仍可给出合理提示', () => {
  const bySite = detectLoginRequired('登录已失效', { site: '某站点' })
  assert.equal(bySite?.label, '某站点')
  assert.equal(bySite?.loginUrl, undefined)

  const fallback = detectLoginRequired('扫码登录超时')
  assert.equal(fallback?.label, '目标站点')
})
