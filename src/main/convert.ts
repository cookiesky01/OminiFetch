import fs from 'node:fs'
import path from 'node:path'
import { ffmpegArgs, ffmpegBin } from './ffmpeg'
import { uniquePath } from './util/fsx'

export const VIDEO_FORMATS = ['mp4', 'mkv', 'webm', 'gif']
export const AUDIO_FORMATS = ['mp3', 'm4a', 'flac', 'wav']
export const IMAGE_FORMATS = ['jpg', 'png', 'webp', 'bmp']

const AUDIO_ARGS: Record<string, string[]> = {
  mp3: ['-vn', '-c:a', 'libmp3lame', '-b:a', '192k'],
  m4a: ['-vn', '-c:a', 'aac', '-b:a', '192k'],
  flac: ['-vn', '-c:a', 'flac'],
  wav: ['-vn', '-c:a', 'pcm_s16le']
}

function ensureOutput(dest: string): void {
  try {
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(dest, { force: true })
  } catch {
    /* ignore */
  }
  throw new Error('转换输出为空，已保留原始文件')
}

/** 将下载/合并产物转换为目标格式（视频优先无转码封装，失败再转码） */
export async function convertMedia(input: string, targetExt: string, dest: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
  if (!ffmpegBin()) throw new Error('未找到 ffmpeg，无法转换格式')
  const ext = targetExt.toLowerCase()
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  if (ext === 'mp4') {
    // 先尝试无损封装：FLV/TS 里的 H.264 + AAC 可以直接装进 MP4，秒级完成。
    // 直播录制动辄数小时，全量转码会非常慢；只有封装失败才回退转码。
    try {
      await ffmpegArgs(['-fflags', '+genpts', '-i', input, '-c', 'copy', '-movflags', '+faststart', dest], undefined, signal)
      ensureOutput(dest)
      return dest
    } catch (err) {
      try {
        fs.rmSync(dest, { force: true })
      } catch {
        /* ignore */
      }
      if (signal?.aborted || (err as Error)?.name === 'AbortError') throw err
    }
    try {
      await ffmpegArgs([
        '-fflags', '+genpts',
        '-i', input, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', dest
      ], undefined, signal)
      ensureOutput(dest)
      return dest
    } catch (err) {
      fs.rmSync(dest, { force: true })
      throw err
    }
  }
  if (ext === 'mkv') {
    try {
      await ffmpegArgs(['-i', input, '-c', 'copy', dest], undefined, signal)
      ensureOutput(dest)
      return dest
    } catch (err) {
      fs.rmSync(dest, { force: true })
      throw err
    }
  }
  const audioArgs = AUDIO_ARGS[ext]
  if (!audioArgs) throw new Error('不支持的输出格式: ' + ext)
  try {
    await ffmpegArgs(['-i', input, ...audioArgs, dest], undefined, signal)
    ensureOutput(dest)
    return dest
  } catch (err) {
    fs.rmSync(dest, { force: true })
    throw err
  }
}

/** 独立的文件转换（转换工具用），图片/音频/视频都支持 */
export async function convertFile(input: string, targetExt: string, outDir: string): Promise<string> {
  if (!ffmpegBin()) throw new Error('未找到 ffmpeg，无法转换格式')
  const ext = targetExt.toLowerCase().replace(/^\./, '')
  const base = path.basename(input, path.extname(input))
  const dest = uniquePath(path.join(outDir, base + '.' + ext))
  fs.mkdirSync(outDir, { recursive: true })
  try {
    if (IMAGE_FORMATS.includes(ext)) {
      const args =
        ext === 'webp'
          ? ['-i', input, '-c:v', 'libwebp', '-quality', '90', dest]
          : ext === 'jpg' || ext === 'jpeg'
            ? ['-i', input, '-q:v', '2', dest]
            : ['-i', input, dest]
      await ffmpegArgs(args)
      ensureOutput(dest)
      return dest
    }
    if (ext === 'webm') {
      await ffmpegArgs(['-i', input, '-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-c:a', 'libopus', dest])
      ensureOutput(dest)
      return dest
    }
    if (ext === 'gif') {
      await ffmpegArgs(['-i', input, '-vf', 'fps=12,scale=iw:-1:flags=lanczos', '-loop', '0', dest])
      ensureOutput(dest)
      return dest
    }
    return await convertMedia(input, ext, dest)
  } catch (err) {
    // 失败时删掉 uniquePath 已占用的半成品/0 字节文件，避免下次转换把它当成功结果
    try {
      fs.rmSync(dest, { force: true })
    } catch {
      /* ignore */
    }
    throw err
  }
}
