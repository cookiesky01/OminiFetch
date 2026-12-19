import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extOf,
  kindFromExt,
  kindFromMime,
  isHls,
  isDash,
  isPageLike,
  siteOf,
  sanitizeFilename,
  filenameFromUrl,
  formatBytes,
  formatDuration,
  parseIsoDuration
} from './.out/main/util/classify.js'

test('MIME 分类：具体类型优先于通用类型', () => {
  const cases = [
    ['video/mp4', 'video'],
    ['application/vnd.apple.mpegurl', 'video'],
    ['application/x-mpegURL', 'video'],
    ['application/dash+xml', 'video'],
    ['audio/mpeg', 'audio'],
    ['image/jpeg', 'image'],
    ['application/vnd.android.package-archive', 'archive'],
    ['application/octet-stream', 'archive'],
    ['application/zip', 'archive'],
    ['application/pdf', 'document'],
    ['application/vnd.ms-excel', 'document'],
    ['text/plain', 'document'],
    ['text/css', 'code'],
    ['application/javascript', 'code'],
    ['text/vtt', 'subtitle']
  ]
  for (const [mime, expected] of cases) {
    assert.equal(kindFromMime(mime), expected, mime + ' 应归为 ' + expected)
  }
  assert.equal(kindFromMime(''), null)
  assert.equal(kindFromMime('application/unknown-thing'), null)
  // 带参数的 content-type 也要能识别
  assert.equal(kindFromMime('video/mp4; codecs="avc1"'), 'video')
})

test('扩展名分类', () => {
  assert.equal(kindFromExt('mp4'), 'video')
  assert.equal(kindFromExt('m3u8'), 'video')
  assert.equal(kindFromExt('MPD'), 'video')
  assert.equal(kindFromExt('m4a'), 'audio')
  assert.equal(kindFromExt('srt'), 'subtitle')
  assert.equal(kindFromExt('apk'), 'archive')
  assert.equal(kindFromExt('xyz'), 'other')
  // 新增格式：专业摄像机/桌面视频、无损音频、新版图片、电子书与压缩格式
  assert.equal(kindFromExt('mts'), 'video')
  assert.equal(kindFromExt('vob'), 'video')
  assert.equal(kindFromExt('m4b'), 'audio')
  assert.equal(kindFromExt('aiff'), 'audio')
  assert.equal(kindFromExt('jxl'), 'image')
  assert.equal(kindFromExt('heif'), 'image')
  assert.equal(kindFromExt('fb2'), 'document')
  assert.equal(kindFromExt('zst'), 'archive')
  assert.equal(kindFromExt('ttml'), 'subtitle')
})

test('extOf / isHls / isDash / isPageLike', () => {
  assert.equal(extOf('https://a.com/v/x.mp4?token=1'), 'mp4')
  assert.equal(extOf('https://a.com/v/x'), '')
  assert.equal(isHls('https://a.com/x.m3u8'), true)
  assert.equal(isHls('https://a.com/x', 'application/vnd.apple.mpegurl'), true)
  assert.equal(isDash('https://a.com/x.mpd'), true)
  assert.equal(isDash('https://a.com/x', 'application/dash+xml'), true)
  assert.equal(isPageLike('text/html; charset=utf-8', 'https://a.com/x.mp4'), true)
  assert.equal(isPageLike(undefined, 'https://a.com/path'), true)
  assert.equal(isPageLike('video/mp4', 'https://a.com/x.mp4'), false)
})

test('siteOf / sanitizeFilename / filenameFromUrl', () => {
  assert.equal(siteOf('https://www.bilibili.com/video/BV1'), 'bilibili.com')
  assert.equal(sanitizeFilename('a/b:c*d?"e<f>g|h'), 'a_b_c_d__e_f_g_h')
  assert.equal(sanitizeFilename('   '), 'download')
  assert.equal(filenameFromUrl('https://a.com/v/%E8%A7%86%E9%A2%91.mp4'), '视频')
})

test('格式化', () => {
  assert.equal(formatBytes(0), '未知')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatDuration(3661), '1:01:01')
  assert.equal(formatDuration(75), '1:15')
  assert.equal(parseIsoDuration('PT1H2M3.4S'), 3723.4)
  assert.equal(parseIsoDuration('nonsense'), 0)
})
