// Instagram 图片帖解析：yt-dlp 只取视频，纯图片帖报「No video formats found」
// 移植自 link-downloader 的 _ig_image / _patch_instagram

import { getText } from '../util/net'
import { DESKTOP_UA, type SocialImage, type SocialResult } from './types'
import { asArray, asRecord, collapseSpace, extractJsonAfter, imageExt, num, str, traverse, urlOrNone } from './util'

const HEADERS: Record<string, string> = {
  'User-Agent': DESKTOP_UA,
  Referer: 'https://www.instagram.com/'
}

export function isInstagramPost(url: string): boolean {
  return /instagram\.com\/(?:p|reel|reels|tv)\/[\w-]+/i.test(url)
}

function shortcode(url: string): string | undefined {
  return /instagram\.com\/(?:p|reel|reels|tv)\/([\w-]+)/i.exec(url)?.[1]
}

function imageFrom(media: unknown): SocialImage | undefined {
  const rec = asRecord(media)
  if (!rec) return undefined
  const candidates = (asArray(traverse(rec, 'image_versions2', 'candidates')) ?? []).map(asRecord).filter(Boolean) as Record<string, unknown>[]
  if (!candidates.length) return undefined
  const best = candidates.reduce((a, b) => ((num(b.width) || 0) * (num(b.height) || 0) > (num(a.width) || 0) * (num(a.height) || 0) ? b : a))
  const url = urlOrNone(best.url)
  if (!url) return undefined
  return {
    url,
    ext: imageExt(url),
    width: num(best.width),
    height: num(best.height),
    altUrls: candidates.filter((c) => c !== best).map((c) => urlOrNone(c.url)).filter((u): u is string => !!u).slice(0, 2),
    headers: HEADERS
  }
}

/** 查找帖子数据节点（xdt_shortcode_media / PolarisPostRootQuery 等） */
function findPost(json: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!json || typeof json !== 'object' || depth > 20) return undefined
  const rec = asRecord(json)
  if (rec) {
    for (const key of ['xdt_shortcode_media', 'shortcode_media']) {
      const node = asRecord(rec[key])
      if (node && (node.image_versions2 || node.carousel_media || node.video_versions)) return node
    }
    for (const v of Object.values(rec)) {
      const found = findPost(v, depth + 1)
      if (found) return found
    }
  }
  if (Array.isArray(json)) {
    for (const v of json) {
      const found = findPost(v, depth + 1)
      if (found) return found
    }
  }
  return undefined
}

export async function parseInstagram(url: string): Promise<SocialResult | undefined> {
  const code = shortcode(url)
  if (!code) return undefined
  const { text } = await getText(url, { headers: HEADERS, timeoutMs: 25000, maxBytes: 8 * 1024 * 1024 })
  const state = extractJsonAfter(text, /window\.__bbox\s*=|window\.__INITIAL_STATE__\s*=/) as Record<string, unknown> | undefined
  const post = state ? findPost(state) : undefined
  if (!post) return undefined

  const items = asArray(post.carousel_media) ?? [post]
  const images = items.map(imageFrom).filter((img): img is SocialImage => !!img)
  if (!images.length) return undefined // 纯视频帖交给 yt-dlp

  const caption = collapseSpace(str(traverse(post, 'edge_media_to_caption', 'edges', 0, 'node', 'text')) || str(post.caption) || '')
  const owner = asRecord(post.owner) ?? {}
  return {
    id: code,
    title: caption.slice(0, 100) || `Instagram ${code}`,
    description: caption,
    uploader: str(owner.username),
    webpageUrl: url,
    formats: [],
    images,
    note: `Instagram 图文 · ${images.length} 张图片`
  }
}
