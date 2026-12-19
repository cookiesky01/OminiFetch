// 微博补充解析（不抢占 yt-dlp）：从 m.weibo.cn 的公开 JSON 接口取视频直链与图集原图。
// 只在用户粘贴微博正文/视频页时追加结果，失败不影响后续网页嗅探与 yt-dlp。

import crypto from 'node:crypto'
import type { Kind, ResourceItem, Variant } from '../../shared/types'
import { getText } from '../util/net'
import { extOf, siteOf, trimTitle } from '../util/classify'
import { MOBILE_UA } from './types'
import { asArray, asRecord, num, str, traverse, urlOrNone } from './util'

const HEADERS: Record<string, string> = {
  'User-Agent': MOBILE_UA,
  Referer: 'https://m.weibo.cn/',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9'
}

/** 能定位到「单条微博」的链接才值得请求接口 */
export function weiboStatusId(url: string): string | undefined {
  const patterns = [
    /m\.weibo\.cn\/(?:detail|status)\/(\d{6,})/i,
    /(?:www\.)?weibo\.com\/detail\/(\d{6,})/i,
    /(?:www\.)?weibo\.com\/status\/([A-Za-z0-9]{6,})/i,
    // 个人主页下的单条微博：weibo.com/<uid>/<mid>，排除 setting/profile 这类路由
    /(?:www\.)?weibo\.(?:com|cn)\/\d+\/([A-Za-z0-9]{8,14})(?:[?#]|$)/i
  ]
  for (const re of patterns) {
    const m = re.exec(url)
    if (!m) continue
    // 微博 mid 是 base62，一定含数字；纯字母的基本是普通路由
    if (/\d/.test(m[1])) return m[1]
  }
  return undefined
}

function imageExtFrom(url: string): string {
  const ext = extOf(url)
  return ext && ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif'].includes(ext) ? (ext === 'jpeg' ? 'jpg' : ext) : 'jpg'
}

function makeItem(seed: {
  url: string
  kind: Kind
  title: string
  ext: string
  size?: number
  duration?: number
  variants?: Variant[]
  note?: string
  thumbnail?: string
  pageUrl: string
}): ResourceItem {
  return {
    id: crypto.randomUUID(),
    url: seed.url,
    kind: seed.kind,
    title: trimTitle(seed.title),
    ext: seed.ext.toLowerCase(),
    size: seed.size,
    duration: seed.duration,
    site: siteOf(seed.url),
    pageUrl: seed.pageUrl,
    headers: { ...HEADERS },
    engine: 'http',
    variants: seed.variants,
    selectedVariantId: seed.variants?.[0]?.id,
    source: 'page',
    downloadable: true,
    note: seed.note,
    thumbnail: seed.thumbnail
  }
}

/** 微博正文 / 视频页 → 视频（多清晰度）+ 图集原图 */
export async function weiboItems(url: string): Promise<ResourceItem[]> {
  const id = weiboStatusId(url)
  if (!id) return []
  const res = await getText('https://m.weibo.cn/statuses/show?id=' + encodeURIComponent(id), {
    headers: HEADERS,
    timeoutMs: 15000,
    maxBytes: 4 * 1024 * 1024
  })
  if (res.status >= 400) throw new Error('HTTP ' + res.status)
  const text = res.text.trim()
  if (!text || text.startsWith('<')) {
    // 未登录时 m.weibo.cn 会 302 到 visitor 授权页，返回的是 HTML
    throw new Error('微博要求登录：请先用内置浏览器登录微博后再解析')
  }
  const payload = JSON.parse(text) as Record<string, unknown>
  const data = asRecord(payload.data)
  if (!data) {
    throw new Error('接口没有返回微博内容（可能已删除、仅粉丝可见或接口风控）')
  }

  const body = String(str(data.text) ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
  const title = trimTitle(body || '微博 ' + id)
  const pageUrl = 'https://m.weibo.cn/detail/' + id
  const items: ResourceItem[] = []

  const pageInfo = asRecord(data.page_info)
  const media = asRecord(pageInfo?.media_info)
  const hd = urlOrNone(media?.stream_url_hd)
  const sd = urlOrNone(media?.stream_url)
  const cover = urlOrNone(media?.page_pic) || urlOrNone(pageInfo?.page_pic) || urlOrNone(traverse(data, 'page_pic', 'url'))
  const duration = num(media?.duration)

  if (hd || sd) {
    const variants: Variant[] = []
    if (hd) {
      variants.push({ id: 'wb-hd', label: '高清', url: hd, ext: 'mp4' })
    }
    if (sd && sd !== hd) {
      variants.push({ id: 'wb-sd', label: '标清', url: sd, ext: 'mp4' })
    }
    const best = variants[0]
    items.push(
      makeItem({
        url: best.url,
        kind: 'video',
        title,
        ext: 'mp4',
        duration,
        variants,
        thumbnail: cover || undefined,
        note: '微博 · 原声视频' + (variants.length > 1 ? ' · 可选清晰度' : ''),
        pageUrl
      })
    )
  }

  // 图集：pics / pic_ids 两种返回结构
  const pics = asArray(data.pics) ?? []
  const images: string[] = []
  for (const pic of pics) {
    const rec = asRecord(pic)
    const large = urlOrNone(traverse(rec, 'largest', 'url')) || urlOrNone(traverse(rec, 'large', 'url')) || urlOrNone(rec?.url)
    if (large) images.push(large)
  }
  if (!images.length) {
    for (const pid of asArray(data.pic_ids) ?? []) {
      if (typeof pid === 'string' && pid) images.push('https://wx1.sinaimg.cn/large/' + pid + '.jpg')
    }
  }
  images.forEach((img, index) => {
    const suffix = images.length > 1 ? ' (' + (index + 1) + '/' + images.length + ')' : ''
    items.push(
      makeItem({
        url: img,
        kind: 'image',
        title: title + suffix,
        ext: imageExtFrom(img),
        thumbnail: img,
        note: '微博 · 原图',
        pageUrl
      })
    )
  })

  if (!items.length) throw new Error('该微博没有可下载的视频或图片')
  return items
}
