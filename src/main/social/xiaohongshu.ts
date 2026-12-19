// 小红书解析：图文笔记（原图、实况）与视频笔记，xhslink 短链
// 移植自 link-downloader 的 XiaoHongShuNoteIE（视频笔记仍优先交给 yt-dlp，这里补图文与短链）

import { getText, requestBuffer } from '../util/net'
import { DESKTOP_UA, type SocialFormat, type SocialImage, type SocialResult } from './types'
import { asRecord, asArray, collapseSpace, extractJsonAfter, imageExt, num, str, traverse, urlOrNone } from './util'

const HEADERS: Record<string, string> = {
  'User-Agent': DESKTOP_UA,
  Referer: 'https://www.xiaohongshu.com/'
}

export function isXhsNote(url: string): boolean {
  return /(xiaohongshu\.com|rednote\.com|xhslink\.com)/i.test(url) &&
    /(?:explore|discovery\/item|user\/profile\/[\da-f]+)\/[\da-f]{24}|xhslink\.com\/[a-z]?\/?[\w-]+/i.test(url)
}

function extractId(url: string): string | undefined {
  return /\/(?:explore|discovery\/item|user\/profile\/[\da-f]+)\/([\da-f]{24})/i.exec(url)?.[1]
}

/** 从分享文本里拆出 xsec_token（小红书网页版现在要求） */
function tokenFrom(url: string): string {
  return /[?&]xsec_token=([^&#]+)/i.exec(url)?.[1] ?? ''
}

function buildVideoFormats(note: Record<string, unknown>): SocialFormat[] {
  const stream = asRecord(traverse(note, 'video', 'media', 'stream')) ?? {}
  const formats: SocialFormat[] = []
  for (const [codec, streams] of Object.entries(stream)) {
    for (const value of asArray(streams) ?? []) {
      const st = asRecord(value)
      if (!st) continue
      const urls = [urlOrNone(st.masterUrl), ...(asArray(st.backupUrls) ?? []).map(urlOrNone)].filter((u): u is string => !!u)
      if (!urls.length) continue
      formats.push({
        id: `${codec}-${num(st.qualityType) ?? str(st.streamType) ?? formats.length}`,
        label: str(st.qualityLabel) || (num(st.height) ? `${st.height}P · ${codec}` : codec),
        url: urls[0],
        candidates: urls.slice(1),
        ext: 'mp4',
        width: num(st.width),
        height: num(st.height),
        fps: num(st.fps),
        tbr: num(traverse(st, 'avgBitrate')) ? num(traverse(st, 'avgBitrate'))! / 1000 : undefined,
        filesize: num(st.size),
        vcodec: str(st.videoCodec) || codec,
        acodec: str(st.audioCodec),
        headers: HEADERS
      })
    }
  }
  return formats
}

function buildImage(img: unknown): SocialImage | undefined {
  const rec = asRecord(img)
  if (!rec) return undefined
  const shown =
    urlOrNone(rec.urlDefault) || urlOrNone(rec.url) ||
    (asArray(rec.infoList) ?? []).map((v) => urlOrNone(asRecord(v)?.url)).find((u): u is string => !!u)
  if (!shown) return undefined
  // 从网页展示图里取出图片标识，拼成原图地址（sns-img-bd 是原图，imageView2 让服务器转成 jpg）
  const withoutQuery = shown.split('?')[0]
  const parts = withoutQuery.split('/')
  const token = parts.slice(5).join('/').split('!')[0]
  const urls = token
    ? [
        `https://sns-img-bd.xhscdn.com/${token}?imageView2/format/jpg`,
        `https://ci.xiaohongshu.com/${token}?imageView2/format/jpg`,
        `https://sns-img-bd.xhscdn.com/${token}`
      ]
    : []
  const all = [...urls, shown]
  const liveRaw =
    traverse(rec, 'stream', 'h264', 0, 'masterUrl') ??
    traverse(rec, 'stream', 'h265', 0, 'masterUrl') ??
    traverse(rec, 'stream', 'h264', 0, 'backupUrls', 0)
  const liveUrl = urlOrNone(liveRaw)
  return {
    url: all[0],
    ext: token ? 'jpg' : imageExt(shown, 'webp'),
    altUrls: all.slice(1),
    width: num(rec.width),
    height: num(rec.height),
    headers: HEADERS,
    ...(rec.livePhoto && liveUrl ? { live: { url: liveUrl, ext: 'mp4' } } : {})
  }
}

/** 小红书解析入口 */
export async function parseXiaohongshu(url: string): Promise<SocialResult | undefined> {
  let noteId = extractId(url)
  let pageUrl = url
  if (!noteId) {
    try {
      const res = await requestBuffer(url, { headers: HEADERS, timeoutMs: 20000, maxBytes: 4 * 1024 * 1024 })
      pageUrl = res.url
      noteId = extractId(pageUrl)
    } catch {
      /* ignore */
    }
  }
  if (!noteId) return undefined

  const token = tokenFrom(pageUrl) || tokenFrom(url)
  const fetchUrl = token && !pageUrl.includes('xsec_token')
    ? `${pageUrl}${pageUrl.includes('?') ? '&' : '?'}xsec_token=${encodeURIComponent(token)}`
    : pageUrl

  const { text } = await getText(fetchUrl, { headers: HEADERS, timeoutMs: 25000, maxBytes: 8 * 1024 * 1024 })
  const state = extractJsonAfter(text, /window\.__INITIAL_STATE__\s*=/, true) as Record<string, unknown> | undefined
  const detailMap = asRecord(traverse(state, 'note', 'noteDetailMap'))
  let note = asRecord(traverse(detailMap, noteId, 'note'))
  if (!note && detailMap) {
    // 没有命中指定 id 时退而取第一条带内容的笔记。
    // （原实现循环覆盖 note，最终会拿到「最后一条」笔记，容易解析出完全无关的内容）
    for (const value of Object.values(detailMap)) {
      const candidate = asRecord(asRecord(value)?.note)
      if (candidate) {
        note = candidate
        break
      }
    }
  }
  if (!note) {
    if (/\/login/i.test(fetchUrl) || /登录|login/i.exec(/<title[^>]*>([\s\S]{0,200})<\/title>/i.exec(text)?.[1] ?? '')?.[0]) {
      throw new Error('小红书要求登录后才能看这篇笔记：请先用「登录」打开小红书完成验证')
    }
    throw new Error('小红书未返回笔记内容：请复制带 xsec_token 的完整分享链接，或笔记已删除')
  }

  const user = asRecord(note.user) ?? {}
  const title = collapseSpace(str(note.title) || str(note.desc) || '').slice(0, 100) || `小红书_${noteId}`
  const base: Partial<SocialResult> = {
    id: noteId,
    title,
    description: str(note.desc),
    uploader: str(user.nickname) || str(user.nickName),
    webpageUrl: fetchUrl,
    note: '小红书'
  }

  if (note.type === 'video') {
    const formats = buildVideoFormats(note)
    if (!formats.length) throw new Error('小红书视频笔记里没有找到视频地址')
    const cover = urlOrNone(traverse(note, 'imageList', 0, 'urlDefault')) || urlOrNone(traverse(note, 'imageList', 0, 'url'))
    return { ...base, formats, thumbnail: cover, duration: num(traverse(note, 'video', 'capa', 'duration')) } as SocialResult
  }

  const images = (asArray(note.imageList) ?? []).map(buildImage).filter((img): img is SocialImage => !!img)
  if (!images.length) throw new Error('图文笔记中没有找到图片')
  return { ...base, formats: [], images } as SocialResult
}
