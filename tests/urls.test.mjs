import { test } from 'node:test'
import assert from 'node:assert/strict'

import { isSameSiteUrl, extractLinksFromText } from './.out/main/util/urls.js'

test('isSameSiteUrl 放行同源与 http→https', () => {
  assert.equal(isSameSiteUrl('https://example.com/a', 'https://example.com/b'), true)
  assert.equal(isSameSiteUrl('http://example.com/a', 'https://example.com/b'), true)
  assert.equal(isSameSiteUrl('https://example.com:443/a', 'https://example.com/b'), true)
})

test('isSameSiteUrl 放行同站点子域跳转', () => {
  assert.equal(isSameSiteUrl('https://www.example.com/', 'https://example.com/x'), true)
  assert.equal(isSameSiteUrl('https://example.com/', 'https://auth.example.com/login'), true)
  assert.equal(isSameSiteUrl('https://passport.weibo.com/', 'https://weibo.com/'), true)
})

test('isSameSiteUrl 拒绝跨站与伪装后缀', () => {
  assert.equal(isSameSiteUrl('https://example.com/', 'https://evil.com/'), false)
  assert.equal(isSameSiteUrl('https://example.com/', 'https://example.com.evil.com/'), false)
  assert.equal(isSameSiteUrl('https://example.com/', 'https://wwwexample.com/'), false)
})

test('isSameSiteUrl 拒绝非 http(s) 与非法 URL', () => {
  assert.equal(isSameSiteUrl('https://example.com/', 'javascript:alert(1)'), false)
  assert.equal(isSameSiteUrl('https://example.com/', 'file:///C:/Windows/win.ini'), false)
  assert.equal(isSameSiteUrl('https://example.com/', 'data:text/html,x'), false)
  assert.equal(isSameSiteUrl('not a url', 'https://example.com/'), false)
})

test('extractLinksFromText 识别多个链接并补百度网盘提取码', () => {
  const { urls, text } = extractLinksFromText(
    '看这个 https://pan.baidu.com/s/1abc 提取码：x7k2 ，还有 https://example.com/a.mp4。'
  )
  assert.equal(urls.length, 2)
  assert.equal(urls[0], 'https://pan.baidu.com/s/1abc?pwd=x7k2')
  assert.equal(urls[1], 'https://example.com/a.mp4')
  assert.equal(text, urls.join('\n'))
})

test('网盘链接在 ? 后换行时能接回成完整链接', () => {
  const { urls } = extractLinksFromText(
    'https://pan.baidu.com/s/1abc?\npwd=bwbp#list/path=%2Ffoo&vmode=list'
  )
  assert.equal(urls.length, 1)
  assert.equal(urls[0], 'https://pan.baidu.com/s/1abc?pwd=bwbp#list/path=%2Ffoo&vmode=list')
})

test('提取码补在 # 片段之前，不会丢失', () => {
  const { urls } = extractLinksFromText(
    'https://pan.baidu.com/s/1abc#list/path=%2Ffoo 提取码：x7k2'
  )
  assert.equal(urls[0], 'https://pan.baidu.com/s/1abc?pwd=x7k2#list/path=%2Ffoo')
})
