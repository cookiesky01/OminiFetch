// 快手解析：自研分享页/网页版解析，免登录，H.264/H.265 双编码，支持图集
// 移植自 link-downloader 的 KuaishouShareIE

import { getText, requestBuffer } from '../util/net'
import { ANDROID_UA, DESKTOP_UA, type SocialFormat, type SocialImage, type SocialResult } from './types'
import { asArray, asRecord, collapseSpace, extractJsonAfter, imageExt, num, str, traverse, urlOrNone } from './util'

const DESKTOP_HEADERS: Record<string, string> = {
  'User-Agent': DESKTOP_UA,
  Referer: 'https://www.kuaishou.com/'
}
const MOBILE_HEADERS: Record<string, string> = {
  'User-Agent': ANDROID_UA,
  Referer: 'https://m.gifshow.com/'
}

/** 快手作品链接识别 */
export function isKuaishouPost(url: string): boolean {
  return /(?:v\.kuaishou(?:\.app)?\.com\/[\w-]+|(?:www\.)?kuaishou\.com\/(?:f\/[\w-]+|short-video\/\w+)|(?:v\.m\.chenzhongtech\.com|m\.gifshow\.com|c\.kuaishou\.com|v\.m\.kuaishou\.com)\/fw\/photo\/\w+)/i.test(url)
}

function extractId(url: string): string | undefined {
  return /\/(?:short-video|photo)\/(\w+)/i.exec(url)?.[1] || /[?&]photoId=(\w+)/i.exec(url)?.[1]
}

async function resolvePage(url: string): Promise<string> {
  if (/\/short-video\//i.test(url)) return url
  try {
    const res = await requestBuffer(url, { headers: { 'User-Agent': ANDROID_UA, Referer: 'https://www.kuaishou.com/' }, timeoutMs: 20000, maxBytes: 1024 * 1024 })
    return res.url || url
  } catch {
    return url
  }
}

function codec(rep: Record<string, unknown>): string | undefined {
  const raw = str(rep.videoCodec)
  const map: Record<string, string> = { avc: 'h264', hevc: 'h265' }
  return raw ? map[raw] || raw : undefined
}

function flattenRepresentations(container: unknown): unknown[] {
  const out: unknown[] = []
  const walk = (value: unknown) => {
    const rec = asRecord(value)
    if (!rec) return
    const reps = asArray(rec.representation)
    if (reps) out.push(...reps)
    for (const v of Object.values(rec)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v)
      else if (Array.isArray(v)) for (const item of v) if (item && typeof item === 'object') walk(item)
    }
  }
  walk(container)
  return out
}

function atlasData(photo: Record<string, unknown>): Record<string, unknown> {
  const direct = asRecord(photo.atlas)
  if (direct) return direct
  for (const key of ['ext_params', 'extParams']) {
    const ext = asRecord(photo[key])
    const atlas = asRecord(ext?.atlas)
    if (atlas) return atlas
  }
  return {}
}

function buildAtlas(photo: Record<string, unknown>, meta: Partial<SocialResult>): SocialResult | undefined {
  const atlas = atlasData(photo)
  const cdnsRaw = atlas.cdnList
  const cdns = new Set<string>()
  const addCdn = (v: unknown) => {
    if (typeof v === 'string' && v) cdns.add(v.replace(/^\/+|\/+$/g, ''))
    else if (v && typeof v === 'object') {
      const c = str((v as Record<string, unknown>).cdn)
      if (c) cdns.add(c.replace(/^\/+|\/+$/g, ''))
    }
  }
  if (Array.isArray(cdnsRaw)) cdnsRaw.forEach(addCdn)
  else addCdn(atlas.cdn)
  const hosts = cdns.size ? [...cdns] : ['p2.a.yximgs.com']
  const sizes = asArray(atlas.size) ?? []
  const images: SocialImage[] = []
  const list = asArray(atlas.list) ?? []
  list.forEach((path, i) => {
    if (typeof path !== 'string' || !path) return
    const urls = /^https?:/i.test(path) ? [path] : hosts.map((h) => `https://${h}/${path.replace(/^\/+/, '')}`)
    if (!urls.length) return
    const size = asRecord(sizes[i]) ?? {}
    images.push({
      url: urls[0],
      ext: imageExt(urls[0]),
      altUrls: urls.slice(1),
      width: num(size.w),
      height: num(size.h),
      headers: MOBILE_HEADERS
    })
  })
  if (!images.length) return undefined
  let music: SocialResult['music']
  const musicPath = str(atlas.music)
  if (musicPath) {
    const url = /^https?:/i.test(musicPath) ? musicPath : `https://${hosts[0]}/${musicPath.replace(/^\/+/, '')}`
    const ext = /\.(mp3|m4a|aac|wav)(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase() || 'm4a'
    music = { url, ext }
  }
  return { formats: [], images, music, ...meta } as SocialResult
}

/** 手机分享页解析（电脑网页版拒绝访问时的兜底：图集也在里面） */
async function fromMobile(photoId: string): Promise<SocialResult | undefined> {
  const url = `https://m.gifshow.com/fw/photo/${photoId}`
  const { text } = await getText(url, { headers: MOBILE_HEADERS, timeoutMs: 25000, maxBytes: 8 * 1024 * 1024 })
  const state = extractJsonAfter(text, /window\.INIT_STATE\s*=/) as Record<string, unknown> | undefined
  let photo: Record<string, unknown> | undefined
  if (state) {
    for (const value of Object.values(state)) {
      const rec = asRecord(value)
      const p = asRecord(rec?.photo)
      if (p && str(p.photoId)) { photo = p; break }
    }
  }
  if (!photo) {
    if (/captcha/i.test(text)) throw new Error('快手要求人机验证，请稍后重试')
    throw new Error('快手未返回作品数据（可能已删除或设为私密）')
  }
  const caption = collapseSpace(str(photo.caption) || '')
  const meta: Partial<SocialResult> = {
    id: photoId,
    title: caption || `快手_${photoId}`,
    description: caption,
    uploader: str(photo.userName),
    webpageUrl: `https://www.kuaishou.com/short-video/${photoId}`,
    note: '快手 · 手机分享页解析'
  }
  if (str(photo.photoType) && photo.photoType !== 'VIDEO') {
    const gallery = buildAtlas(photo, meta)
    if (gallery) return gallery
  }
  let formats = flattenRepresentations(photo.manifest)
    .map((rep) => asRecord(rep))
    .filter((rep): rep is Record<string, unknown> => !!rep)
    .map((rep) => ({
      id: `${str(rep.videoCodec) || 'v'}-${num(rep.qualityType) ?? str(rep.id) ?? 0}`,
      label: str(rep.qualityLabel) || (num(rep.height) ? rep.height + 'P' : '视频'),
      url: urlOrNone(rep.url) || '',
      ext: 'mp4',
      width: num(rep.width),
      height: num(rep.height),
      fps: num(rep.frameRate),
      tbr: num(rep.avgBitrate),
      filesize: num(rep.fileSize),
      vcodec: codec(rep),
      acodec: 'aac',
      headers: MOBILE_HEADERS
    }))
    .filter((f) => !!f.url)
  if (!formats.length) {
    const main = urlOrNone(traverse(photo, 'mainMvUrls', 0, 'url'))
    if (main) {
      formats = [{
        id: 'main', label: '默认', url: main, ext: 'mp4',
        width: num(photo.width), height: num(photo.height),
        fps: undefined, tbr: undefined, filesize: undefined, vcodec: undefined,
        acodec: 'aac', headers: MOBILE_HEADERS
      }]
    }
  }
  if (!formats.length) {
    const gallery = buildAtlas(photo, meta)
    if (gallery) return gallery
    throw new Error('没有找到视频地址')
  }
  return {
    ...meta,
    id: photoId,
    title: meta.title || `快手_${photoId}`,
    webpageUrl: meta.webpageUrl || `https://www.kuaishou.com/short-video/${photoId}`,
    formats,
    duration: (num(photo.duration) ?? 0) / 1000 || undefined,
    thumbnail: urlOrNone(traverse(photo, 'coverUrls', 0, 'url'))
  } as SocialResult
}

/** 快手解析主入口 */
export async function parseKuaishou(url: string): Promise<SocialResult | undefined> {
  let pageUrl = url
  if (!/\/short-video\//i.test(url)) {
    try {
      const res = await requestBuffer(url, { headers: DESKTOP_HEADERS, timeoutMs: 20000, maxBytes: 2 * 1024 * 1024 })
      pageUrl = res.url
    } catch {
      /* ignore */
    }
  }
  const photoId = /\/(?:short-video|photo)\/(\w+)/i.exec(pageUrl)?.[1] || /[?&]photoId=(\w+)/i.exec(pageUrl)?.[1]
  if (!photoId) return undefined
  if (!/\/short-video\//i.test(pageUrl)) pageUrl = `https://www.kuaishou.com/short-video/${photoId}`

  // 电脑网页版：window.__APOLLO_STATE__
  try {
    const { text } = await getText(pageUrl, { headers: DESKTOP_HEADERS, timeoutMs: 25000, maxBytes: 8 * 1024 * 1024 })
    const state = extractJsonAfter(text, /window\.__APOLLO_STATE__\s*=/) as Record<string, unknown> | undefined
    const client = asRecord(state?.defaultClient) ?? {}
    let photo = asRecord(client[`VisionVideoDetailPhoto:${photoId}`])
    if (!photo) {
      for (const [key, value] of Object.entries(client)) {
        if (key.startsWith('VisionVideoDetailPhoto:')) { photo = asRecord(value); break }
      }
    }
    if (photo) {
      const resources = asRecord(traverse(photo, 'videoResource', 'json'))
      const formats: SocialFormat[] = []
      for (const [codecKey, vcodec] of [['h264', 'h264'], ['hevc', 'h265']] as const) {
        const reps = flattenRepresentations(resources?.[codecKey])
        for (const value of reps) {
          const rep = asRecord(value)
          const repUrl = urlOrNone(rep?.url)
          if (!rep || !repUrl) continue
          formats.push({
            id: `${codecKey}-${num(rep.qualityType) ?? str(rep.id) ?? formats.length}`,
            label: str(rep.qualityLabel) || (num(rep.height) ? rep.height + 'P' : '视频'),
            url: repUrl,
            ext: 'mp4',
            width: num(rep.width),
            height: num(rep.height),
            fps: num(rep.frameRate),
            tbr: num(rep.avgBitrate),
            filesize: num(rep.fileSize),
            vcodec,
            acodec: 'aac',
            headers: DESKTOP_HEADERS
          })
        }
      }
      if (!formats.length) {
        for (const [key, vcodec] of [['photoUrl', 'h264'], ['photoH265Url', 'h265']] as const) {
          const u = urlOrNone(photo[key])
          if (u) formats.push({ id: key, label: vcodec === 'h265' ? 'H.265' : 'H.264', url: u, ext: 'mp4', vcodec, acodec: 'aac', headers: DESKTOP_HEADERS })
        }
      }
      if (formats.length) {
        const author = Object.entries(client).find(([key]) => key.startsWith('VisionVideoDetailAuthor:'))?.[1]
        const caption = collapseSpace(str(photo.caption) || '')
        return {
          id: photoId,
          title: caption || `快手_${photoId}`,
          description: caption,
          uploader: str(asRecord(author)?.name),
          duration: (num(photo.duration) ?? 0) / 1000 || undefined,
          thumbnail: urlOrNone(photo.coverUrl),
          webpageUrl: pageUrl,
          formats,
          note: '快手 · H.264/H.265 双编码'
        }
      }
    }
  } catch {
    /* 回退手机分享页 */
  }
  return fromMobile(photoId)
}
