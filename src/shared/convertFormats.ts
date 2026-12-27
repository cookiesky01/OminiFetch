/** 格式转换与分离音频共用的格式目录（主进程、渲染进程、测试共用） */

export const VIDEO_FORMATS = ['mp4', 'mkv', 'webm', 'flv', 'mov', 'avi', 'gif'] as const
export const AUDIO_FORMATS = ['mp3', 'm4a', 'wav', 'flac', 'ogg', 'aac'] as const
export const IMAGE_FORMATS = ['jpg', 'png', 'webp', 'bmp'] as const

export const ALL_CONVERT_FORMATS: string[] = [...VIDEO_FORMATS, ...AUDIO_FORMATS, ...IMAGE_FORMATS]

export type MediaKind = 'video' | 'audio' | 'image' | 'other'
export type ConvertMode = 'convert' | 'extract'

const VIDEO_INPUTS = new Set<string>([
  ...VIDEO_FORMATS,
  'm4v', 'wmv', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts', 'mxf', 'vob', 'rm', 'rmvb',
  'asf', 'wtv', '3gp', 'ogv', 'f4v', 'm3u8', 'm3u', 'mpd'
])
const AUDIO_INPUTS = new Set<string>([
  ...AUDIO_FORMATS,
  'opus', 'm4b', 'oga', 'wma', 'aif', 'aiff', 'caf', 'voc', 'mid', 'midi'
])
const IMAGE_INPUTS = new Set<string>([
  ...IMAGE_FORMATS,
  'jpeg', 'avif', 'heic', 'heif', 'jfif', 'jxl', 'svg', 'apng', 'ico', 'tif', 'tiff'
])

export function extOf(file: string): string {
  const clean = file.split(/[?#]/)[0]
  const idx = clean.lastIndexOf('.')
  return idx >= 0 ? clean.slice(idx + 1).toLowerCase() : ''
}

export function kindOfFile(file: string): MediaKind {
  const ext = extOf(file)
  if (VIDEO_INPUTS.has(ext)) return 'video'
  if (AUDIO_INPUTS.has(ext)) return 'audio'
  if (IMAGE_INPUTS.has(ext)) return 'image'
  return 'other'
}

export function normalizeConvertExt(ext: string): string {
  const clean = ext.toLowerCase().replace(/^\./, '').trim()
  return clean === 'jpeg' ? 'jpg' : clean
}

export function isAudioFormat(ext: string): boolean {
  return AUDIO_FORMATS.includes(normalizeConvertExt(ext) as (typeof AUDIO_FORMATS)[number])
}

export function isImageFormat(ext: string): boolean {
  return IMAGE_FORMATS.includes(normalizeConvertExt(ext) as (typeof IMAGE_FORMATS)[number])
}

export function isVideoFormat(ext: string): boolean {
  return VIDEO_FORMATS.includes(normalizeConvertExt(ext) as (typeof VIDEO_FORMATS)[number])
}

export function defaultFormatFor(kind: MediaKind): string {
  if (kind === 'image') return 'png'
  if (kind === 'audio') return 'mp3'
  return 'mp4'
}

export function formatsForMode(mode: ConvertMode): string[] {
  return mode === 'extract' ? [...AUDIO_FORMATS] : [...ALL_CONVERT_FORMATS]
}

export function formatGroups(mode: ConvertMode = 'convert'): Array<{ label: string; formats: readonly string[] }> {
  if (mode === 'extract') return [{ label: '音频（仅提取音轨）', formats: AUDIO_FORMATS }]
  return [
    { label: '视频', formats: VIDEO_FORMATS },
    { label: '音频（分离音轨）', formats: AUDIO_FORMATS },
    { label: '图片', formats: IMAGE_FORMATS }
  ]
}
