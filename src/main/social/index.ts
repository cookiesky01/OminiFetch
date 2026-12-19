// 社交平台自研解析统一入口：识别平台 → 解析 → 转成统一的 ResourceItem
// 覆盖 yt-dlp 官方支持薄弱的抖音 / 快手 / 小红书图文，以及 X / Instagram / TikTok 图片帖

import crypto from 'node:crypto'
import type { Kind, ResourceItem, Variant } from '../../shared/types'
import { siteOf, trimTitle } from '../util/classify'
import type { SocialFormat, SocialResult } from './types'
import { extractDouyin, isDouyinPost } from './douyin'
import { parseKuaishou, isKuaishouPost } from './kuaishou'
import { parseXiaohongshu, isXhsNote } from './xiaohongshu'
import { parseX, isXPost } from './twitter'
import { parseInstagram, isInstagramPost } from './instagram'
import { parseTikTok, isTikTokPost } from './tiktok'

export type SocialPlatform = 'douyin' | 'kuaishou' | 'xiaohongshu' | 'x' | 'instagram' | 'tiktok'

export function detectSocialPlatform(url: string): SocialPlatform | undefined {
  if (isDouyinPost(url)) return 'douyin'
  if (isKuaishouPost(url)) return 'kuaishou'
  if (isXhsNote(url)) return 'xiaohongshu'
  if (isTikTokPost(url)) return 'tiktok'
  if (isXPost(url)) return 'x'
  if (isInstagramPost(url)) return 'instagram'
  return undefined
}

/** 该链接是否值得优先走自研解析（纯视频站仍交给 yt-dlp） */
export function shouldUseSocial(url: string): boolean {
  return !!detectSocialPlatform(url)
}

export async function extractSocial(url: string, signal?: AbortSignal): Promise<SocialResult | undefined> {
  const platform = detectSocialPlatform(url)
  if (!platform) return undefined
  if (signal?.aborted) return undefined

  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('社交解析超时')), 45000)
  })
  try {
    const task =
      platform === 'douyin' ? extractDouyin(url) :
      platform === 'kuaishou' ? parseKuaishou(url) :
      platform === 'xiaohongshu' ? parseXiaohongshu(url) :
      platform === 'x' ? parseX(url) :
      platform === 'instagram' ? parseInstagram(url) :
      parseTikTok(url)
    return (await Promise.race([task, timeout])) as SocialResult | undefined
  } catch (err) {
    if (signal?.aborted) return undefined
    throw err
  } finally {
    // 定时器必须清理：原本每个链接都会留一个 40 秒的计时器，批量解析时白白占资源
    if (timer) clearTimeout(timer)
  }
}

function makeId(): string {
  return crypto.randomUUID()
}

function formatVariant(fmt: SocialFormat, index: number): Variant {
  return {
    id: `social-${fmt.id || index}`,
    label: fmt.label,
    url: fmt.url,
    ext: fmt.ext || 'mp4',
    size: fmt.filesize,
    height: fmt.height,
    bandwidth: fmt.tbr ? Math.round(fmt.tbr * 1000) : undefined,
    codec: fmt.vcodec,
    note: fmt.candidates?.length ? `备用直链 ${fmt.candidates.length} 个` : undefined
  }
}

/** 把解析结果转换成资源项：图文按每张图一项，视频按清晰度生成一项+多个 variant */
export function buildSocialItems(result: SocialResult, pageUrl: string): ResourceItem[] {
  const items: ResourceItem[] = []
  const baseHeaders = result.formats.find((f) => f.headers)?.headers ||
    result.images?.find((i) => i.headers)?.headers

  const push = (seed: {
    url: string
    kind: Kind
    title: string
    ext: string
    headers?: Record<string, string>
    size?: number
    width?: number
    height?: number
    duration?: number
    variants?: Variant[]
    note?: string
    thumbnail?: string
  }) => {
    items.push({
      id: makeId(),
      url: seed.url,
      kind: seed.kind,
      title: trimTitle(seed.title),
      ext: (seed.ext || 'bin').toLowerCase(),
      headers: seed.headers ?? baseHeaders,
      size: seed.size,
      width: seed.width,
      height: seed.height,
      duration: seed.duration,
      site: siteOf(seed.url || pageUrl),
      pageUrl: result.webpageUrl || pageUrl,
      engine: 'http',
      source: 'ytdlp',
      variants: seed.variants,
      selectedVariantId: seed.variants?.[0]?.id,
      downloadable: true,
      note: seed.note,
      thumbnail: seed.thumbnail
    })
  }

  // 图文帖：每张图一项 + 实况视频 + 背景音乐
  if (result.images?.length) {
    result.images.forEach((img, i) => {
      const suffix = result.images!.length > 1 ? ` (${i + 1}/${result.images!.length})` : ''
      push({
        url: img.url,
        kind: 'image',
        title: result.title + suffix,
        ext: img.ext,
        headers: img.headers,
        width: img.width,
        height: img.height,
        note: (result.note ? result.note + ' · ' : '') + '图文原图' + (img.altUrls?.length ? ' · 含备用地址' : '')
      })
      if (img.live?.url) {
        push({
          url: img.live.url,
          kind: 'video',
          title: result.title + suffix + ' · 实况',
          ext: img.live.ext,
          headers: img.headers,
          note: (result.note ? result.note + ' · ' : '') + '实况图视频'
        })
      }
    })
    if (result.music?.url) {
      push({
        url: result.music.url,
        kind: 'audio',
        title: result.music.title || result.title + ' · 背景音乐',
        ext: result.music.ext,
        duration: result.music.duration,
        note: (result.note ? result.note + ' · ' : '') + '图文背景音乐'
      })
    }
    return items
  }

  // 视频 / 音频：一个资源项，清晰度为 variant（直链切换）
  const videoFormats = result.formats.filter((f) => f.vcodec !== 'none' && f.vcodec !== 'mute')
  const audioFormats = result.formats.filter((f) => (!f.vcodec || f.vcodec === 'none') && f.acodec)
  if (videoFormats.length) {
    const variants = videoFormats.map(formatVariant)
    const best = videoFormats.find((f) => f.id === 'original' || f.id === 'default') ?? videoFormats[videoFormats.length - 1]
    push({
      url: best.url,
      kind: 'video',
      title: result.title,
      ext: best.ext,
      headers: best.headers ?? baseHeaders,
      width: best.width,
      height: best.height,
      duration: result.duration,
      variants,
      thumbnail: result.thumbnail,
      note: (result.note ? result.note + ' · ' : '') + (result.uploader ? '作者 ' + result.uploader + ' · ' : '') + '自研解析 · 免登录'
    })
  }
  if (audioFormats.length) {
    const audio = audioFormats[0]
    push({
      url: audio.url,
      kind: 'audio',
      title: result.title + ' · 音频',
      ext: audio.ext,
      headers: audio.headers ?? baseHeaders,
      duration: result.duration,
      note: (result.note ? result.note + ' · ' : '') + '音轨'
    })
  }
  return items
}
