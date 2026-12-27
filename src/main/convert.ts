import fs from 'node:fs'
import path from 'node:path'
import {
  ALL_CONVERT_FORMATS,
  AUDIO_FORMATS,
  IMAGE_FORMATS,
  VIDEO_FORMATS,
  isAudioFormat,
  isImageFormat,
  isVideoFormat,
  kindOfFile,
  normalizeConvertExt,
  type MediaKind
} from '../shared/convertFormats'
import { FfmpegError, ffmpegArgs, ffmpegBin, runProcess } from './ffmpeg'
import { uniquePath } from './util/fsx'

export { ALL_CONVERT_FORMATS, AUDIO_FORMATS, IMAGE_FORMATS, VIDEO_FORMATS }

export interface ConvertOptions {
  signal?: AbortSignal
  /** 音轨与目标容器兼容时优先无损拷贝（分离音频默认开启） */
  preferLosslessAudio?: boolean
}

const CONVERT_TIMEOUT = 30 * 60 * 1000

const AUDIO_ENCODE_ARGS: Record<string, string[]> = {
  mp3: ['-c:a', 'libmp3lame', '-b:a', '192k'],
  m4a: ['-c:a', 'aac', '-b:a', '192k'],
  wav: ['-c:a', 'pcm_s16le'],
  flac: ['-c:a', 'flac'],
  ogg: ['-c:a', 'libvorbis', '-q:a', '5'],
  aac: ['-c:a', 'aac', '-b:a', '192k', '-f', 'adts']
}
/** 这些容器可以容纳常见原音轨（AAC / MP3 / Vorbis / Opus），支持无损分离 */
const LOSSLESS_AUDIO_TARGETS = new Set(['m4a', 'mp3', 'ogg', 'aac'])

const IMAGE_ENCODE_ARGS: Record<string, string[]> = {
  jpg: ['-q:v', '2'],
  webp: ['-c:v', 'libwebp', '-quality', '90'],
  png: [],
  bmp: []
}

const VIDEO_ENCODE_ARGS: Record<string, string[]> = {
  mp4: ['-sn', '-dn', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'],
  mkv: ['-sn', '-dn', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '192k'],
  webm: ['-sn', '-dn', '-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-c:a', 'libopus', '-deadline', 'good', '-cpu-used', '3'],
  flv: ['-sn', '-dn', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '192k', '-f', 'flv'],
  mov: ['-sn', '-dn', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-b:a', '192k'],
  avi: ['-sn', '-dn', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'libmp3lame', '-b:a', '192k']
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (err as Error | undefined)?.name === 'AbortError'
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
  throw new Error('转换输出为空，已移除未完成文件')
}

function removePartial(dest: string): void {
  try {
    fs.rmSync(dest, { force: true })
  } catch {
    /* ignore */
  }
}

function friendlyError(err: unknown, ext: string): Error {
  if (isAbort(err)) return err as Error
  const stderr = err instanceof FfmpegError ? err.stderr : ''
  const noStream = /matches no streams|does not contain any stream|Stream map '0:(a|v)/i.test(stderr)
  if (noStream && isAudioFormat(ext)) return new Error('源文件没有音轨，无法分离音频')
  if (noStream && (isImageFormat(ext) || isVideoFormat(ext))) return new Error('源文件没有画面，无法转换为 ' + ext.toUpperCase())
  if (err instanceof Error) {
    if (err.message.startsWith('不支持的输出格式') || err.message.startsWith('转换输出为空')) return err
    const detail = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-1)[0]
    return new Error(detail ? err.message + '：' + detail.slice(0, 200) : err.message)
  }
  return new Error('转换失败')
}

/** 音频目标：从视频中提取音轨，或转换已有音频；优先无损拷贝，失败再编码 */
async function convertAudio(input: string, ext: string, dest: string, preferLossless: boolean, signal?: AbortSignal): Promise<void> {
  const args = AUDIO_ENCODE_ARGS[ext]
  if (preferLossless && LOSSLESS_AUDIO_TARGETS.has(ext)) {
    try {
      await ffmpegArgs(
        ['-i', input, '-map', '0:a:0', '-vn', '-c:a', 'copy', ...(ext === 'aac' ? ['-f', 'adts'] : []), dest],
        CONVERT_TIMEOUT,
        signal
      )
      ensureOutput(dest)
      return
    } catch (err) {
      if (isAbort(err, signal)) throw err
      removePartial(dest)
    }
  }
  await ffmpegArgs(['-i', input, '-map', '0:a:0', '-vn', ...args, dest], CONVERT_TIMEOUT, signal)
}

/** 图片目标：取第一帧（视频）或重编码（图片） */
async function convertImage(input: string, ext: string, dest: string, signal?: AbortSignal): Promise<void> {
  await ffmpegArgs(['-i', input, '-map', '0:v:0', '-frames:v', '1', ...IMAGE_ENCODE_ARGS[ext], dest], CONVERT_TIMEOUT, signal)
}

/** 读取音频时长（秒），用于给纯色背景限定长度，避免 GIF 等无音轨输出无法用 -shortest 结束 */
async function probeDuration(input: string): Promise<number> {
  try {
    const res = await runProcess(ffmpegBin(), ['-hide_banner', '-i', input], 20000)
    const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(res.stderr || res.stdout)
    if (!match) return 5
    const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) : 5
  } catch {
    return 5
  }
}

/** 合成输入：静态图片生成 5 秒视频；纯音频配等长纯色画面生成可播放视频 */
async function videoInputArgs(input: string, kind: MediaKind): Promise<string[]> {
  if (kind === 'image') return ['-loop', '1', '-framerate', '25', '-i', input, '-t', '5']
  if (kind === 'audio') {
    const duration = await probeDuration(input)
    return ['-f', 'lavfi', '-i', `color=c=black:s=640x360:r=25:d=${duration}`, '-i', input, '-shortest']
  }
  return ['-i', input]
}

async function convertVideo(input: string, ext: string, dest: string, kind: MediaKind, signal?: AbortSignal): Promise<void> {
  const inputArgs = await videoInputArgs(input, kind)
  if (ext === 'gif') {
    await ffmpegArgs([...inputArgs, '-map', '0:v:0', '-vf', 'fps=12,scale=iw:-1:flags=lanczos', '-loop', '0', dest], CONVERT_TIMEOUT, signal)
    return
  }
  // 原生视频尽量无损封装（FLV/TS 里的 H.264 + AAC 可直接装进 MP4，秒级完成）
  // 静态图片与纯音频需要生成画面，直接编码，避免无意义的 copy 尝试
  if (kind === 'video' || kind === 'other') {
    const copyArgs: Record<string, string[]> = {
      mp4: ['-fflags', '+genpts', '-i', input, '-c', 'copy', '-movflags', '+faststart', dest],
      mkv: ['-i', input, '-c', 'copy', dest],
      mov: ['-i', input, '-c', 'copy', dest],
      flv: ['-i', input, '-c', 'copy', '-f', 'flv', dest]
    }
    const args = copyArgs[ext]
    if (args) {
      try {
        await ffmpegArgs(args, CONVERT_TIMEOUT, signal)
        ensureOutput(dest)
        return
      } catch (err) {
        if (isAbort(err, signal)) throw err
        removePartial(dest)
      }
    }
  }
  await ffmpegArgs([...inputArgs, ...VIDEO_ENCODE_ARGS[ext], dest], CONVERT_TIMEOUT, signal)
}

async function convertTo(input: string, targetExt: string, dest: string, options: ConvertOptions = {}): Promise<void> {
  const { signal, preferLosslessAudio = false } = options
  if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
  if (!ffmpegBin()) throw new Error('未找到 ffmpeg，无法转换格式')
  const ext = normalizeConvertExt(targetExt)
  if (!ALL_CONVERT_FORMATS.includes(ext)) throw new Error('不支持的输出格式: ' + ext)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const kind = kindOfFile(input)
  try {
    if (isAudioFormat(ext)) await convertAudio(input, ext, dest, preferLosslessAudio, signal)
    else if (isImageFormat(ext)) await convertImage(input, ext, dest, signal)
    else if (isVideoFormat(ext)) await convertVideo(input, ext, dest, kind, signal)
    else throw new Error('不支持的输出格式: ' + ext)
    ensureOutput(dest)
  } catch (err) {
    removePartial(dest)
    throw friendlyError(err, ext)
  }
}

/** 将下载/合并产物转换为目标格式（保持既有签名，供下载后处理调用） */
export async function convertMedia(input: string, targetExt: string, dest: string, signal?: AbortSignal): Promise<string> {
  await convertTo(input, targetExt, dest, { signal })
  return dest
}

/** 独立的文件转换（转换工具用）：视频 / 音频 / 图片可互相转换为任意支持格式 */
export async function convertFile(input: string, targetExt: string, outDir: string, options: ConvertOptions = {}): Promise<string> {
  const ext = normalizeConvertExt(targetExt)
  if (!ALL_CONVERT_FORMATS.includes(ext)) throw new Error('不支持的输出格式: ' + ext)
  const base = path.basename(input, path.extname(input))
  const dest = uniquePath(path.join(outDir, base + '.' + ext))
  await convertTo(input, ext, dest, options)
  return dest
}

/** 分离音频：去掉画面只保留音轨，兼容时无损拷贝，否则重编码 */
export async function extractAudioFile(
  input: string,
  targetExt: string,
  outDir: string,
  options: Pick<ConvertOptions, 'signal'> = {}
): Promise<string> {
  const ext = normalizeConvertExt(targetExt)
  if (!isAudioFormat(ext)) throw new Error('分离音频只能选择音频格式: ' + ext)
  return convertFile(input, ext, outDir, { ...options, preferLosslessAudio: true })
}
