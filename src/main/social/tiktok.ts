// TikTok 图文（Photo 模式）解析：yt-dlp 只认 /video/ 且只给背景音乐
// 移植自 link-downloader 的 _tiktok_images / TikTokPhotoIE

import { getText } from '../util/net'
import { DESKTOP_UA, type SocialImage, type SocialResult } from './types'
import { asArray, asRecord, collapseSpace, imageExt, num, str, traverse, urlOrNone } from './util'

const HEADERS: Record<string, string> = {
  'User-Agent': DESKTOP_UA,
  Referer: 'https://www.tiktok.com/'
}

export function isTikTokPost(url: string): boolean {
  return /tiktok\.com\/@[^/]+\/(video|photo)\/\d+/i.test(url)
}

function postId(url: string): string | undefined {
  return /\/(?:video|photo)\/(\d+)/i.exec(url)?.[1]
}

function imagesFrom(aweme: unknown): SocialImage[] {
  const rec = asRecord(aweme)
  if (!rec) return []
  const images: SocialImage[] = []
  for (const img of asArray(rec.images) ?? []) {
    const ir = asRecord(img)
    if (!ir) continue
    const urls = (asArray(ir.urlList) ?? asArray(ir.url_list) ?? []).map(urlOrNone).filter((u): u is string => !!u)
    // TikTok 的 imageURL.urlList 有时是对象
    const nested = (asArray(traverse(ir, 'imageURL', 'urlList')) ?? []).map(urlOrNone).filter((u): u is string => !!u)
    const all = [...urls, ...nested]
    if (!all.length) continue
    all.sort((a, b) => (imageExt(a) === 'jpg' ? 0 : 1) - (imageExt(b) === 'jpg' ? 0 : 1))
    images.push({
      url: all[0],
      ext: imageExt(all[0]),
      altUrls: all.slice(1),
      width: num(ir.imageWidth),
      height: num(ir.imageHeight),
      headers: HEADERS
    })
  }
  return images
}

function findAweme(json: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!json || typeof json !== 'object' || depth > 25) return undefined
  const rec = asRecord(json)
  if (rec) {
    for (const key of ['itemInfo', 'videoData', 'aweme_detail', 'awemeDetail']) {
      const node = asRecord(rec[key])
      const detail = asRecord(node?.awemeDetail) ?? asRecord(node?.aweme_detail) ?? node
      if (detail && (detail.images || detail.video)) return detail
    }
    for (const v of Object.values(rec)) {
      const found = findAweme(v, depth + 1)
      if (found) return found
    }
  }
  if (Array.isArray(json)) {
    for (const v of json) {
      const found = findAweme(v, depth + 1)
      if (found) return found
    }
  }
  return undefined
}

export async function parseTikTok(url: string): Promise<SocialResult | undefined> {
  if (!/\/(photo)\/\d+/i.test(url)) return undefined // 普通视频交给 yt-dlp
  const id = postId(url)
  if (!id) return undefined
  const { text } = await getText(url, { headers: HEADERS, timeoutMs: 25000, maxBytes: 8 * 1024 * 1024 })
  let json: unknown
  try {
    const m = /window\.__UNIVERSAL_DATA_FOR_REHYDRATION__\s*=\s*(\{[\s\S]*?\});?<\/script>/i.exec(text)
    json = m ? JSON.parse(m[1]) : undefined
  } catch {
    json = undefined
  }
  const aweme = json ? findAweme(json) : undefined
  const images = aweme ? imagesFrom(aweme) : []
  if (!images.length) return undefined

  const desc = collapseSpace(str(aweme?.desc) || '')
  const author = asRecord(traverse(aweme, 'author')) ?? {}
  return {
    id,
    title: desc.slice(0, 100) || `TikTok ${id}`,
    description: desc,
    uploader: str(author.uniqueId) || str(author.nickname),
    webpageUrl: url,
    formats: [],
    images,
    note: `TikTok 图文 · ${images.length} 张图片`
  }
}
