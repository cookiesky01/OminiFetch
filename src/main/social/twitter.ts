// X (Twitter) 图片帖解析：yt-dlp 只取视频，纯图片推文报「No video could be found」
// 移植自 link-downloader 的 _tweet_photos / _tweet_gallery（从 Twitter 页面内嵌 JSON 取原图）

import { getText } from '../util/net'
import { DESKTOP_UA, type SocialImage, type SocialResult } from './types'
import { asArray, asRecord, collapseSpace, extractJsonAfter, imageExt, num, str, traverse, urlOrNone } from './util'

const HEADERS: Record<string, string> = {
  'User-Agent': DESKTOP_UA,
  Referer: 'https://x.com/'
}

export function isXPost(url: string): boolean {
  return /(?:x\.com|twitter\.com)\/\w+\/status\/\d+/i.test(url)
}

function tweetId(url: string): string | undefined {
  return /\/status\/(\d+)/i.exec(url)?.[1]
}

/** 从页面里搜索推文 JSON：优先 primitive/<id>.json 结构，覆盖Root 与 tweetDetail 两种形态 */
function findStatus(json: unknown, id: string): Record<string, unknown> | undefined {
  const visited = new Set<unknown>()
  const walk = (value: unknown, depth: number): Record<string, unknown> | undefined => {
    if (!value || typeof value !== 'object' || depth > 20 || visited.has(value)) return undefined
    visited.add(value)
    const rec = asRecord(value)
    if (rec) {
      const candidates = [
        rec[id],
        rec[`tweet-${id}`],
        traverse(rec, 'tweetResult', 'result', 'tweet'),
        traverse(rec, 'data', 'tweetResult', 'result', 'tweet')
      ]
      for (const c of candidates) {
        const cRec = asRecord(c)
        if (cRec && (cRec.rest_id === id || cRec.id_str === id || cRec.full_text || cRec.legacy)) return cRec
      }
      if (rec.rest_id === id || rec.id_str === id || /status\/(\d+)/i.test(str(rec.url || '') || '')) return rec
      for (const v of Object.values(rec)) {
        const found = walk(v, depth + 1)
        if (found) return found
      }
    }
    if (Array.isArray(value)) {
      for (const v of value) {
        const found = walk(v, depth + 1)
        if (found) return found
      }
    }
    return undefined
  }
  return walk(json, 0)
}

function photosFrom(status: Record<string, unknown>): SocialImage[] {
  const legacy = asRecord(status.legacy) ?? status
  for (const st of [legacy, asRecord(traverse(legacy, 'quoted_status')) ?? {}]) {
    const media = (asArray(traverse(st, 'extended_entities', 'media')) ?? [])
      .map(asRecord)
      .filter((m): m is Record<string, unknown> => !!m && m.type === 'photo')
    const photos: SocialImage[] = []
    for (const m of media) {
      const src = urlOrNone(m.media_url_https) || urlOrNone(m.media_url)
      if (!src) continue
      const ext = imageExt(src)
      const base = src.split('?')[0].replace(/\.\w+$/, '')
      const orig = asRecord(m.original_info) ?? {}
      photos.push({
        url: `${base}?format=${ext}&name=orig`,
        ext,
        altUrls: [`${base}?format=${ext}&name=4096x4096`, `${base}?format=${ext}&name=large`],
        width: num(orig.width),
        height: num(orig.height),
        headers: HEADERS
      })
    }
    if (photos.length) return photos
  }
  return []
}

/** X 图片帖解析：仅当推文不含视频时返回图文结果；含视频返回 undefined 交给 yt-dlp */
export async function parseX(url: string): Promise<SocialResult | undefined> {
  const id = tweetId(url)
  if (!id) return undefined
  const { text } = await getText(url, { headers: HEADERS, timeoutMs: 25000, maxBytes: 8 * 1024 * 1024 })
  const marker = /\bwindow\.__NEXT_DATA__\s*=\s*/.test(text)
    ? /window\.__NEXT_DATA__\s*=/
    : /window\.__INITIAL_STATE__\s*=/
  // __NEXT_DATA__ 是标准 JSON 对象；这里用通用括号提取
  const json = extractJsonAfter(text, marker) as unknown
  const status = json ? findStatus(json, id) : undefined
  if (!status) return undefined

  const legacy = asRecord(status.legacy) ?? status
  const user = asRecord(traverse(legacy, 'user')) ?? asRecord(traverse(status, 'core', 'user_results', 'result', 'legacy')) ?? {}
  const mediaTypes = (asArray(traverse(legacy, 'extended_entities', 'media')) ?? []).map((m) => str(asRecord(m)?.type))
  const hasVideo = mediaTypes.some((t) => t && t !== 'photo') || !!legacy.card
  const photos = photosFrom(status)
  if (!photos.length || hasVideo) return undefined // 视频帖 / 无图：交给 yt-dlp

  const rawText = str(legacy.full_text) || str(legacy.text) || ''
  const cleanText = rawText.replace(/\s*https?:\/\/t\.co\/\S+/gi, '').trim()
  const title = collapseSpace(cleanText).slice(0, 100) || `${str(user.name) || 'X'} 的图片`
  const sn = str(user.screen_name)
  return {
    id,
    title,
    description: cleanText,
    uploader: str(user.name),
    webpageUrl: `https://x.com/${sn || 'i/web'}/status/${id}`,
    formats: [],
    images: photos,
    note: `X 图文 · ${photos.length} 张图片（原图）`
  }
}
