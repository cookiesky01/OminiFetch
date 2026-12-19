// 社交平台自研解析器公共类型
// 参考 link-downloader 的 extractors.py，产出统一格式，再由 buildSocialItems 转成 ResourceItem。

export interface SocialFormat {
  /** 清晰度/编码标识，如 540p / 720p / original / h264-1080p */
  id: string
  /** 展示名，如 540p、原画、H.265 1080P */
  label: string
  url: string
  ext: string
  width?: number
  height?: number
  fps?: number
  tbr?: number
  filesize?: number
  vcodec?: string
  acodec?: string
  headers?: Record<string, string>
  /** 备用直链（官方 CDN 优先时可放前面） */
  candidates?: string[]
}

export interface SocialImage {
  url: string
  ext: string
  width?: number
  height?: number
  altUrls?: string[]
  headers?: Record<string, string>
  /** 实况图（Live Photo）附带的视频 */
  live?: { url: string; ext: string }
}

export interface SocialMusic {
  url: string
  ext: string
  title?: string
  duration?: number
}

export interface SocialResult {
  id: string
  title: string
  description?: string
  uploader?: string
  duration?: number
  thumbnail?: string
  webpageUrl: string
  /** 视频/音频格式（可含音频轨） */
  formats: SocialFormat[]
  /** 图文图片（存在时按图文卡片处理） */
  images?: SocialImage[]
  /** 图文背景音乐 */
  music?: SocialMusic
  /** 平台提示文案 */
  note?: string
}

export const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
export const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
export const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
