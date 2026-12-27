import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 测试在纯 Node 下运行，没有 Electron app 对象；让 resolveBin 从仓库 resources/bin 找内置 ffmpeg
process.resourcesPath = path.join(root, 'resources')
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') {
      return { url: new URL('./electron-stub.mjs', import.meta.url).href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  }
})

const { ALL_CONVERT_FORMATS, AUDIO_FORMATS, IMAGE_FORMATS, VIDEO_FORMATS, defaultFormatFor, formatGroups, formatsForMode, isAudioFormat, kindOfFile, normalizeConvertExt } =
  await import('./.out/shared/convertFormats.js')
const { convertFile, extractAudioFile } = await import('./.out/main/convert.js')
const { runProcess, ffmpegBin } = await import('./.out/main/ffmpeg.js')

const bin = ffmpegBin()
let workDir = ''
let videoFile = ''
let audioFile = ''
let imageFile = ''

async function ffmpegRaw(args) {
  return runProcess(bin, ['-hide_banner', ...args], 60000)
}

function probe(file) {
  return ffmpegRaw(['-i', file]).then((r) => r.stderr)
}

before(async () => {
  assert.ok(bin, '应能找到内置 ffmpeg')
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnifetch-convert-'))
  videoFile = path.join(workDir, 'sample.mp4')
  audioFile = path.join(workDir, 'tone.mp3')
  imageFile = path.join(workDir, 'frame.png')
  const v = await ffmpegRaw([
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '1.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', videoFile
  ])
  assert.equal(v.code, 0, v.stderr.slice(-500))
  const a = await ffmpegRaw(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '1', '-c:a', 'libmp3lame', audioFile])
  assert.equal(a.code, 0, a.stderr.slice(-500))
  const i = await ffmpegRaw(['-y', '-f', 'lavfi', '-i', 'color=c=red:s=80x60', '-frames:v', '1', imageFile])
  assert.equal(i.code, 0, i.stderr.slice(-500))
})

after(() => {
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true })
})

test('格式目录：全格式互转、分离音频仅音频、类型判断与默认格式', () => {
  assert.ok(ALL_CONVERT_FORMATS.includes('wav'))
  assert.ok(ALL_CONVERT_FORMATS.includes('mp4'))
  assert.ok(ALL_CONVERT_FORMATS.includes('png'))
  assert.deepEqual(formatsForMode('extract'), [...AUDIO_FORMATS])
  assert.equal(formatsForMode('convert').length, VIDEO_FORMATS.length + AUDIO_FORMATS.length + IMAGE_FORMATS.length)
  assert.equal(formatGroups('extract').length, 1)
  assert.equal(formatGroups('convert').length, 3)
  assert.equal(kindOfFile('https://x.com/a.mp4?token=1'), 'video')
  assert.equal(kindOfFile('a.WAV'), 'audio')
  assert.equal(kindOfFile('a.jpeg'), 'image')
  assert.equal(kindOfFile('a.unknown'), 'other')
  assert.equal(defaultFormatFor('video'), 'mp4')
  assert.equal(defaultFormatFor('audio'), 'mp3')
  assert.equal(defaultFormatFor('image'), 'png')
  assert.equal(normalizeConvertExt('.JPEG'), 'jpg')
  assert.equal(isAudioFormat('wav'), true)
  assert.equal(isAudioFormat('mp4'), false)
})

test('MP4 → WAV：提取并解码为 PCM 音频，不再带画面', async () => {
  const out = await convertFile(videoFile, 'wav', workDir)
  assert.ok(fs.statSync(out).size > 1000)
  const info = await probe(out)
  assert.match(info, /Audio: pcm_s16le/)
  assert.doesNotMatch(info, /Stream #0:\d.*Video:/)
})

test('分离音频 MP4 → M4A：无损拷贝原 AAC 音轨', async () => {
  const out = await extractAudioFile(videoFile, 'm4a', workDir)
  assert.ok(fs.statSync(out).size > 1000)
  const info = await probe(out)
  assert.match(info, /Audio: aac/)
  assert.doesNotMatch(info, /Stream #0:\d.*Video:/)
})

test('MP4 → MP3 / GIF / PNG：视频可转音频、动图与首帧图片', async () => {
  const mp3 = await convertFile(videoFile, 'mp3', workDir)
  assert.match(await probe(mp3), /Audio: mp3/)

  const gif = await convertFile(videoFile, 'gif', workDir)
  assert.match(await probe(gif), /Video: gif/)

  const png = await convertFile(videoFile, 'png', workDir)
  assert.match(await probe(png), /Video: png/)
})

test('图片 → MP4 / WEBP：静态图可生成视频并互转图片', async () => {
  const mp4 = await convertFile(imageFile, 'mp4', workDir)
  assert.match(await probe(mp4), /Video: h264/)

  const webp = await convertFile(imageFile, 'webp', workDir)
  assert.match(await probe(webp), /Video: webp/)
})

test('音频 → WEBM：纯音频可生成带静态画面的视频', async () => {
  const out = await convertFile(audioFile, 'webm', workDir)
  const info = await probe(out)
  assert.match(info, /Video: vp9/)
  assert.match(info, /Audio: opus/)
})

test('无音轨 / 无画面时给出明确提示且不留下半成品', async () => {
  await assert.rejects(() => convertFile(imageFile, 'wav', workDir), /源文件没有音轨/)
  await assert.rejects(() => convertFile(audioFile, 'jpg', workDir), /源文件没有画面/)
  assert.equal(fs.existsSync(path.join(workDir, 'frame.wav')), false)
  assert.equal(fs.existsSync(path.join(workDir, 'tone.jpg')), false)
})

test('全格式矩阵：视频可输出所有格式，图片与音频可输出全部同类及目标格式', async () => {
  for (const ext of ALL_CONVERT_FORMATS) {
    const out = await convertFile(videoFile, ext, workDir)
    assert.ok(fs.statSync(out).size > 0, '视频 → ' + ext + ' 输出为空')
    const info = await probe(out)
    assert.match(info, isAudioFormat(ext) ? /Audio:/ : /Video:/, '视频 → ' + ext)
  }
  for (const ext of [...VIDEO_FORMATS, ...IMAGE_FORMATS]) {
    const out = await convertFile(imageFile, ext, workDir)
    assert.ok(fs.statSync(out).size > 0, '图片 → ' + ext + ' 输出为空')
    assert.match(await probe(out), /Video:/, '图片 → ' + ext)
  }
  for (const ext of [...VIDEO_FORMATS, ...AUDIO_FORMATS]) {
    const out = await convertFile(audioFile, ext, workDir)
    assert.ok(fs.statSync(out).size > 0, '音频 → ' + ext + ' 输出为空')
    const info = await probe(out)
    assert.match(info, VIDEO_FORMATS.includes(ext) ? /Video:/ : /Audio:/, '音频 → ' + ext)
  }
})

test('非法格式与已取消信号直接拒绝', async () => {
  await assert.rejects(() => convertFile(videoFile, 'exe', workDir), /不支持的输出格式/)
  await assert.rejects(() => extractAudioFile(videoFile, 'mp4', workDir), /分离音频只能选择音频格式/)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => convertFile(videoFile, 'wav', workDir, { signal: controller.signal }), { name: 'AbortError' })
})
