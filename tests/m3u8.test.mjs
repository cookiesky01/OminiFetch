import test from 'node:test'
import assert from 'node:assert/strict'
import { parseM3u8, looksLikeHls, resolveUrl, variantLabel } from './.out/main/media/m3u8.js'

const BASE = 'https://cdn.example.com/root/master.m3u8'

test('主清单：解析清晰度 + 分离音轨（EXT-X-MEDIA）', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="中文",LANGUAGE="zh",DEFAULT=YES,URI="audio/zh.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480,AUDIO="aud"',
    'v/480.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="aud"',
    'v/1080.m3u8'
  ].join('\n')

  const parsed = parseM3u8(master, BASE)
  assert.equal(parsed.type, 'master')
  assert.equal(parsed.variants.length, 2)
  // 按高度降序：1080p 排第一
  assert.equal(parsed.variants[0].height, 1080)
  assert.equal(parsed.variants[0].url, 'https://cdn.example.com/root/v/1080.m3u8')
  assert.equal(parsed.variants[0].audioGroup, 'aud')
  assert.equal(variantLabel(parsed.variants[0]), '1080p')

  assert.equal(parsed.renditions.length, 2)
  const zh = parsed.renditions.find((r) => r.language === 'zh')
  assert.equal(zh?.uri, 'https://cdn.example.com/root/audio/zh.m3u8')
  assert.equal(zh?.isDefault, true)
  assert.equal(parsed.renditions.find((r) => r.language === 'en')?.isDefault, false)
})

test('媒体清单：BYTERANGE 省略 @offset 时按上一段末尾续算', () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:1000@720',
    'video.mp4',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:1000',
    'video.mp4',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:1000',
    'video.mp4',
    '#EXT-X-ENDLIST'
  ].join('\n')

  const parsed = parseM3u8(media, BASE)
  assert.equal(parsed.type, 'media')
  const segments = parsed.media.segments
  assert.equal(segments.length, 3)
  // 三个「分片」其实是同一个文件的不同区间 —— 下载时必须带 Range，否则成品损坏
  assert.deepEqual(segments[0].byteRange, { length: 1000, offset: 720 })
  assert.deepEqual(segments[1].byteRange, { length: 1000, offset: 1720 })
  assert.deepEqual(segments[2].byteRange, { length: 1000, offset: 2720 })
  assert.deepEqual(parsed.media.map?.byteRange, { length: 720, offset: 0 })
  assert.equal(parsed.media.endList, true)
  assert.equal(parsed.media.totalDuration, 12)
})

test('媒体清单：AES-128 加密标记', () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0123456789abcdef0123456789abcdef',
    '#EXTINF:4.0,',
    'seg-0.ts'
  ].join('\n')
  const parsed = parseM3u8(media, BASE)
  assert.equal(parsed.media.encrypted, true)
  assert.equal(parsed.media.segments[0].key?.method, 'AES-128')
  assert.equal(parsed.media.segments[0].key?.uri, 'https://cdn.example.com/root/key.bin')
})

test('非法内容抛错', () => {
  assert.throws(() => parseM3u8('not a playlist', BASE), /不是有效的 m3u8/)
})

test('looksLikeHls / resolveUrl', () => {
  assert.equal(looksLikeHls('https://a.com/x.m3u8?token=1'), true)
  assert.equal(looksLikeHls('https://a.com/x.mp4'), false)
  assert.equal(resolveUrl('../b.ts', 'https://a.com/c/d/e.m3u8'), 'https://a.com/c/b.ts')
})
