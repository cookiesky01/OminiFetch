import fs from 'node:fs'
import path from 'node:path'
import { ffmpegArgs, ffmpegBin, probeVideoSize } from './ffmpeg'

export interface WatermarkRegion {
  x: number
  y: number
  w: number
  h: number
}

/** 使用 ffmpeg delogo 模糊覆盖指定区域（图片 / 视频） */
export async function removeWatermark(
  input: string,
  region: WatermarkRegion,
  dest: string,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
  if (!ffmpegBin()) throw new Error('未找到 ffmpeg')
  const size = await probeVideoSize(input)
  if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
  if (!size) throw new Error('无法获取媒体尺寸')
  const width = size.width
  const height = size.height
  const x = Math.max(1, Math.round(region.x * width))
  const y = Math.max(1, Math.round(region.y * height))
  const w = Math.min(width - x - 1, Math.max(2, Math.round(region.w * width)))
  const h = Math.min(height - y - 1, Math.max(2, Math.round(region.h * height)))
  if (w < 2 || h < 2) throw new Error('去水印区域过小')
  const filter = 'delogo=x=' + x + ':y=' + y + ':w=' + w + ':h=' + h + ':show=0'
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const isImage = /\.(png|jpe?g|webp|bmp|gif|avif)$/i.test(input)
  const args = isImage
    ? ['-i', input, '-vf', filter, '-frames:v', '1', '-update', '1', dest]
    : ['-i', input, '-vf', filter, '-c:a', 'copy', dest]
  await ffmpegArgs(args, undefined, signal)
  return dest
}
