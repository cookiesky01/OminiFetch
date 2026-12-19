// 抖音解析：自研分享页解析，免登录、无水印、支持 540p/720p/1080p/原画与图文帖
// 移植自 link-downloader 的 DouyinShareIE

import { getText, header, requestBuffer } from '../util/net'
import { MOBILE_UA, type SocialFormat, type SocialImage, type SocialResult } from './types'
import { asRecord, asArray, collapseSpace, extractJsonAfter, imageExt, num, probeMp4Header, str, traverse, urlOrNone } from './util'

const HEADERS: Record<string, string> = {
  'User-Agent': MOBILE_UA,
  Referer: 'https://www.douyin.com/'
}

/** 抖音作品链接识别 */
export function isDouyinPost(url: string): boolean {
  return /(^|\.)(douyin\.com|iesdouyin\.com)/i.test(url) &&
    /(?:video|note|slides)\/\d+|modal_id=\d+|v\.douyin\.com\/[\w-]+/i.test(url)
}

function extractId(url: string): string | undefined {
  const m = /\/(?:video|note|slides)\/(\d+)/i.exec(url) || /[?&]modal_id=(\d+)/i.exec(url)
  return m?.[1]
}

async function resolveId(url: string): Promise<string | undefined> {
  const direct = extractId(url)
  if (direct) return direct
  // 短链 v.douyin.com：跟随跳转后取 id
  try {
    const res = await requestBuffer(url, { headers: HEADERS, timeoutMs: 20000, maxBytes: 1024 * 1024 })
    return extractId(res.url) || extractId(res.body.toString('utf8').slice(0, 20000)) ||
      /\/(?:video|note|slides)\/(\d+)/i.exec(res.body.toString('utf8'))?.[1]
  } catch {
    return undefined
  }
}

/** 拉取分享页上的作品数据 */
async function fetchItem(awemeId: string): Promise<Record<string, unknown> | undefined> {
  const pageUrl = `https://www.iesdouyin.com/share/video/${awemeId}/`
  const headers = { ...HEADERS, Cookie: 'gfkadpd=1243,16720' }
  let lastRes: Record<string, unknown> | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { text } = await getText(pageUrl, { headers, timeoutMs: 25000, maxBytes: 8 * 1024 * 1024 })
      const data = extractJsonAfter(text, /window\._ROUTER_DATA\s*=/) as Record<string, unknown> | undefined
      // loaderData.{any}.videoInfoRes
      const loader = asRecord(data?.loaderData)
      let res: Record<string, unknown> | undefined
      if (loader) {
        for (const val of Object.values(loader)) {
          const candidate = asRecord(asRecord(val)?.videoInfoRes)
          if (candidate) { res = candidate; break }
        }
      }
      if (res) {
        lastRes = res
        const items = asArray(res.item_list)
        const item = items?.length ? asRecord(items[0]) : undefined
        if (item) return item
        break
      }
    } catch {
      /* 重试 */
    }
  }
  void lastRes
  return undefined
}

function buildImage(img: unknown): SocialImage | undefined {
  const rec = asRecord(img)
  if (!rec) return undefined
  const urls = (asArray(rec.url_list) ?? []).map(urlOrNone).filter((u): u is string => !!u)
  if (!urls.length) return undefined
  const jpegs = urls.filter((u) => imageExt(u) === 'jpg')
  const main = (jpegs.length ? jpegs : urls)[urls.length - 1]
  const liveRaw = traverse(rec, 'video', 'play_addr', 'url_list', 0)
  const liveUrl = urlOrNone(liveRaw)
  return {
    url: main,
    ext: imageExt(main),
    altUrls: urls.filter((u) => u !== main),
    width: num(rec.width),
    height: num(rec.height),
    headers: HEADERS,
    ...(liveUrl ? { live: { url: liveUrl.replace('/playwm/', '/play/'), ext: 'mp4' } } : {})
  }
}

function buildMusic(item: Record<string, unknown>): SocialResult['music'] | undefined {
  const url = urlOrNone(traverse(item, 'music', 'play_url', 'url_list', 0))
  if (!url) return undefined
  const ext = url.includes('.mp3') ? 'mp3' : 'm4a'
  return { url, ext, title: str(traverse(item, 'music', 'title')), duration: num(traverse(item, 'music', 'duration')) }
}

/** 探测各清晰度：aweme.snssdk.com/aweme/v1/play/?video_id=...&ratio=... */
async function buildFormats(awemeId: string, video: Record<string, unknown>): Promise<SocialFormat[]> {
  const uri = str(traverse(video, 'play_addr', 'uri'))
  const srcW = num(video.width)
  const srcH = num(video.height)
  const fallback = urlOrNone(traverse(video, 'play_addr', 'url_list', 0))

  if (!uri) {
    if (!fallback) return []
    return [{
      id: 'default',
      label: '默认',
      url: fallback.replace('/playwm/', '/play/'),
      ext: 'mp4',
      width: srcW,
      height: srcH,
      headers: HEADERS
    }]
  }

  const ratios = ['540p', '720p', '1080p', 'default'] as const
  const probeOne = async (ratio: (typeof ratios)[number]): Promise<SocialFormat | null> => {
    const url = `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(uri)}&ratio=${ratio}&line=0`
    try {
      const res = await requestBuffer(url, {
        headers: { ...HEADERS, Range: 'bytes=0-65535' },
        timeoutMs: 15000,
        maxBytes: 128 * 1024
      })
      const contentRange = header(res.headers, 'content-range') || ''
      const sizeMatch = /\/(\d+)$/.exec(contentRange)
      const size = sizeMatch ? Number(sizeMatch[1]) : undefined
      const probe = probeMp4Header(res.body.subarray(0, 128 * 1024))
      let width = probe.width
      let height = probe.height
      if (ratio === 'default' && !(width && height)) {
        width = srcW
        height = srcH
      }
      const isOriginal = ratio === 'default'
      return {
        id: isOriginal ? 'original' : ratio,
        label: isOriginal ? '原画' : ratio,
        url,
        ext: 'mp4',
        width,
        height,
        vcodec: probe.codec,
        acodec: 'aac',
        filesize: size,
        headers: HEADERS
      }
    } catch {
      /* 该清晰度不可用 */
      return null
    }
  }

  // 四个清晰度并行探测：原来串行 await，每个 15s 超时会把解析拖到 1 分钟
  const probed = await Promise.all(ratios.map((ratio) => probeOne(ratio)))
  const formats: SocialFormat[] = []
  const seenSize = new Map<number, SocialFormat>()
  for (const fmt of probed) {
    if (!fmt) continue
    if (fmt.filesize && seenSize.has(fmt.filesize)) {
      // 请求的清晰度不存在时服务器回落到其它档位：把 default 标记为原画
      if (fmt.id === 'original') {
        const prev = seenSize.get(fmt.filesize)!
        prev.id = 'original'
        prev.label = '原画'
      }
      continue
    }
    formats.push(fmt)
    if (fmt.filesize) seenSize.set(fmt.filesize, fmt)
  }
  if (!formats.length) {
    const url = `https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(uri)}&ratio=default&line=0`
    formats.push({ id: 'original', label: '原画', url, ext: 'mp4', width: srcW, height: srcH, headers: HEADERS })
  }
  return formats
}

export async function extractDouyin(url: string): Promise<SocialResult | undefined> {
  const awemeId = await resolveId(url)
  if (!awemeId) return undefined
  const item = await fetchItem(awemeId)
  if (!item) return undefined

  const title = collapseSpace(str(item.desc) || '') || `抖音_${awemeId}`
  const video = asRecord(item.video) ?? {}
  const info: SocialResult = {
    id: awemeId,
    title,
    description: str(item.desc),
    uploader: str(traverse(item, 'author', 'nickname')),
    duration: (num(video.duration) ?? 0) / 1000 || undefined,
    thumbnail: urlOrNone(traverse(video, 'cover', 'url_list', 0)),
    webpageUrl: `https://www.douyin.com/video/${awemeId}`,
    formats: []
  }

  const images = asArray(item.images)?.map(buildImage).filter((i): i is SocialImage => !!i) ?? []
  if (images.length) {
    info.images = images
    info.music = buildMusic(item)
    info.thumbnail = info.thumbnail || images[0]?.url
    info.note = `抖音图文 · ${images.length} 张图片`
    return info
  }

  info.formats = await buildFormats(awemeId, video)
  return info
}
