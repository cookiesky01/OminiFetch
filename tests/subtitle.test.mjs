import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSubtitleJson, cuesToSrt, cuesToVtt } from './.out/main/subtitle.js'

test('B 站字幕 JSON', () => {
  const raw = JSON.stringify({
    font_size: 0.4,
    body: [
      { from: 1.2, to: 3.456, content: '第一句字幕' },
      { from: 3.5, to: 6, content: '第二句 &amp; 转义<br>换行' }
    ]
  })
  const cues = parseSubtitleJson(raw)
  assert.equal(cues.length, 2)
  assert.equal(cues[0].text, '第一句字幕')

  const srt = cuesToSrt(cues)
  assert.ok(srt.includes('00:00:01,200 --> 00:00:03,456'), '时间戳格式应为 SRT')
  assert.ok(srt.includes('第二句 & 转义\n换行'), '应解码 HTML 实体并把 <br> 变成换行')
  assert.ok(srt.startsWith('1\n'), 'SRT 以序号开头')
})

test('YouTube json3 字幕', () => {
  const raw = JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: 'hello' }, { utf8: ' world' }] },
      { tStartMs: 2000, dDurationMs: 1000, segs: [{ utf8: 'second line' }] }
    ]
  })
  const cues = parseSubtitleJson(raw)
  assert.equal(cues.length, 2)
  assert.equal(cues[0].text, 'hello world')
  assert.equal(cues[1].start, 2)
})

test('VTT 输出', () => {
  const vtt = cuesToVtt([{ start: 0, end: 1.5, text: 'hi' }])
  assert.ok(vtt.startsWith('WEBVTT'))
  assert.ok(vtt.includes('00:00:00,000 --> 00:00:01,500'.replace(/,/g, '.')))
})

test('无法解析时返回空数组，不抛错', () => {
  assert.equal(parseSubtitleJson('not json').length, 0)
  assert.equal(parseSubtitleJson('{}').length, 0)
  assert.equal(parseSubtitleJson(JSON.stringify({ body: [{ from: 1, to: 2, content: '   ' }] })).length, 0)
})

test('结束时间异常时兜底 +2 秒', () => {
  const cues = parseSubtitleJson(JSON.stringify({ body: [{ from: 5, to: 1, content: 'x' }] }))
  assert.equal(cues[0].start, 5)
  assert.equal(cues[0].end, 7)
})
