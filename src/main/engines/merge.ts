import fs from 'node:fs'
import path from 'node:path'
import { downloadHttp } from './http'
import { ffmpegBin, muxTracks } from '../ffmpeg'
import { EngineInput, EngineOutput, throwIfAborted } from './types'

function extFrom(url: string, fallback: string): string {
  try {
    const ext = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(new URL(url).pathname)?.[1]?.toLowerCase()
    if (ext && /^(mp4|m4v|webm|mkv|mov|m4a|aac|mp3|opus|ogg|flac|wav)$/.test(ext)) return ext
  } catch {
    /* ignore */
  }
  return fallback
}

/**
 * 音视频分离的站点（嗅探到一条视频直链 + 一条音频直链）：
 * 分别下载后交给 ffmpeg 合成一个带声音的文件。
 *
 * 这是「自动配对」得到的额外条目；原来的纯视频条目和纯音频条目都会保留，
 * 想单独要音频的用户仍然可以直接下音频条目。
 */
export async function downloadMerge(input: EngineInput): Promise<EngineOutput> {
  const audioUrl = (input.audioUrl || '').trim()
  if (!audioUrl) throw new Error('缺少音轨地址，无法合并')
  const signal = input.runtime.signal
  fs.mkdirSync(input.tempDir, { recursive: true })

  // 两条轨先后下载：进度要在第一条的字节数上接着涨，否则界面会先到 100% 再跳回 0
  let base = 0
  const runtime = {
    signal,
    note: (message: string) => input.runtime.note?.(message),
    progress: (received: number, total: number, stage?: string) => {
      input.runtime.progress(base + received, base + Math.max(total, received), stage)
    }
  }

  const videoPath = path.join(input.tempDir, 'merged-video.' + extFrom(input.url, 'mp4'))
  const audioPath = path.join(input.tempDir, 'merged-audio.' + extFrom(audioUrl, 'm4a'))

  input.runtime.note?.('下载视频轨…')
  await downloadHttp({
    ...input,
    url: input.url,
    savePath: videoPath,
    // 两条轨用各自的临时目录：分片引擎完成后会清空自己的 tempDir
    tempDir: path.join(input.tempDir, 'v'),
    runtime,
    direct: true
  })
  throwIfAborted(signal)
  base = fs.statSync(videoPath).size
  input.runtime.progress(base, base, '视频轨完成')

  input.runtime.note?.('下载音轨…')
  await downloadHttp({
    ...input,
    url: audioUrl,
    savePath: audioPath,
    tempDir: path.join(input.tempDir, 'a'),
    runtime,
    direct: true
  })
  throwIfAborted(signal)

  if (!ffmpegBin()) {
    // 没有 ffmpeg 时至少给用户视频，不要让整个任务失败
    fs.copyFileSync(videoPath, input.savePath)
    const size = fs.statSync(input.savePath).size
    input.runtime.progress(size, size, '完成（无 ffmpeg，未合并音轨）')
    return { file: input.savePath, totalBytes: size }
  }

  input.runtime.note?.('合并音视频…')
  await muxTracks(videoPath, audioPath, input.savePath)
  const size = fs.statSync(input.savePath).size
  input.runtime.progress(size, size, '完成')
  return { file: input.savePath, totalBytes: size }
}
