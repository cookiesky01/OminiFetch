// B 站字幕：视频页本身不会暴露字幕地址，需要走播放器接口 player/v2
// 拿到 aisubtitle.hdslb.com 的 JSON，下载后由 subtitle.ts 转成 SRT。

import crypto from 'node:crypto'
import type { ResourceItem } from '../shared/types'
import { getText } from './util/net'
import { cookieHeaderFor } from './util/nodefetch'
import { trimTitle } from './util/classify'

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export interface BilibiliTarget {
  bvid?: string
  aid?: string
  page: number
}

/** 只认单视频页（/video/BVxxx 或 /video/av123），直播、番剧、专栏都不走这里 */
export function bilibiliTarget(url: string): BilibiliTarget | null {
  if (!/bilibili\.com/i.test(url) || !/\/video\//i.test(url)) return null
  const bvid = /\/video\/(BV[0-9A-Za-z]+)/i.exec(url)?.[1]
  const aid = /\/video\/av(\d+)/i.exec(url)?.[1]
  if (!bvid && !aid) return null
  const page = Number(/[?&]p=(\d+)/.exec(url)?.[1] ?? 1) || 1
  return { bvid, aid, page }
}

interface ViewData {
  title?: string
  cid?: number
  pages?: Array<{ cid?: number; page?: number; part?: string }>
}

interface SubtitleEntry {
  lan?: string
  lan_doc?: string
  subtitle_url?: string
  ai_type?: number
}

function apiError(payload: { code?: number; message?: string }, what: string): Error {
  const code = Number(payload?.code ?? 0)
  const message = String(payload?.message ?? '')
  if (code === -404) return new Error(what + '不存在或已删除')
  if (code === -403) return new Error(what + '需要登录 / 有权限限制')
  if (code === -352) return new Error(what + '被风控拦截，请先在应用内登录 B 站账号后重试')
  return new Error(what + '失败（code=' + (code || 'unknown') + (message ? '，' + message : '') + '）')
}

function parseApiJson<T>(text: string): T {
  const value = String(text ?? '').trim()
  if (!value || value.startsWith('<')) {
    throw new Error('B 站接口返回了网页（可能触发风控），请稍后重试或先登录 B 站')
  }
  return JSON.parse(value) as T
}

export async function bilibiliSubtitleItems(url: string, signal?: AbortSignal): Promise<ResourceItem[]> {
  const target = bilibiliTarget(url)
  if (!target) return []
  const headers = { Referer: url, 'User-Agent': DESKTOP_UA }
  const idQuery = target.bvid ? 'bvid=' + encodeURIComponent(target.bvid) : 'aid=' + encodeURIComponent(target.aid ?? '')

  const viewRes = await getText('https://api.bilibili.com/x/web-interface/view?' + idQuery, {
    headers,
    timeoutMs: 12000,
    maxBytes: 2 * 1024 * 1024,
    signal
  })
  const view = parseApiJson<{ code?: number; message?: string; data?: ViewData }>(viewRes.text)
  if (Number(view.code) !== 0 || !view.data) throw apiError(view, '读取视频信息')

  const data = view.data
  const pageCid =
    data.pages?.find((p) => Number(p.page) === target.page)?.cid ?? data.cid ?? data.pages?.[0]?.cid
  if (!pageCid) throw new Error('没找到分 P 的 cid')

  const playerRes = await getText(
    'https://api.bilibili.com/x/player/v2?' + idQuery + '&cid=' + encodeURIComponent(String(pageCid)),
    { headers, timeoutMs: 12000, maxBytes: 2 * 1024 * 1024, signal }
  )
  const player = parseApiJson<{
    code?: number
    message?: string
    data?: { subtitle?: { subtitles?: SubtitleEntry[] } }
  }>(playerRes.text)
  if (Number(player.code) !== 0) throw apiError(player, '读取播放器信息')

  const entries = player.data?.subtitle?.subtitles ?? []
  const videoTitle = trimTitle(String(data.title ?? '哔哩哔哩视频'))
  const items: ResourceItem[] = []
  for (const entry of entries) {
    const raw = String(entry?.subtitle_url ?? '').trim()
    if (!raw) continue
    const subtitleUrl = raw.startsWith('//') ? 'https:' + raw : raw.replace(/^http:/i, 'https:')
    const lang = String(entry.lan_doc ?? entry.lan ?? '字幕')
    const isAi = Number(entry.ai_type ?? 0) > 0 || /ai|自动/i.test(lang)
    items.push({
      id: crypto.randomUUID(),
      url: subtitleUrl,
      kind: 'subtitle',
      title: trimTitle(videoTitle + ' · ' + ('字幕 ' + lang)),
      ext: 'json',
      site: 'bilibili.com',
      pageUrl: url,
      headers: { Referer: url, 'User-Agent': DESKTOP_UA },
      engine: 'http',
      source: 'page',
      downloadable: true,
      note: 'B站' + (isAi ? ' AI ' : ' ') + '字幕 · 下载后自动转 SRT'
    })
  }
  if (!items.length) {
    // 大部分视频本来就没有字幕，静默跳过即可，不必每次都在解析提示里报一条
    return []
  }
  return items
}

// ---------------------------------------------------------------------------
// B 站「列表」：UP 主投稿、收藏夹、合集（season）、系列、稍后再看
// 直接读 B 站接口，不经过 yt-dlp；列表里的视频逐个作为可下载条目返回。
// ---------------------------------------------------------------------------

export type BiliListKind = 'space' | 'fav' | 'season' | 'series' | 'watchlater'

export interface BiliListTarget {
  kind: BiliListKind
  mid?: string
  mediaId?: string
  seasonId?: string
  seriesId?: string
}

export interface BiliListEntry {
  bvid: string
  cid?: string
  title: string
  duration?: number
  cover?: string
  pubdate?: number
}

export interface BiliListResult {
  kind: BiliListKind
  title: string
  total: number
  entries: BiliListEntry[]
  warnings: string[]
}

const LIST_LIMIT = 500
const WBI_MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
  12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52
]

let wbiCache: { key: string; expires: number } | null = null

export function bilibiliListTarget(url: string): BiliListTarget | null {
  if (!/bilibili\.com/i.test(url)) return null
  const fav = /\/favlist\?(?:[^#]*&)?fid=(\d+)/i.exec(url)
  if (fav) {
    const mid = /space\.bilibili\.com\/(\d+)/i.exec(url)?.[1]
    return { kind: 'fav', mid, mediaId: fav[1] }
  }
  const lists = /space\.bilibili\.com\/(\d+)\/lists\/(\d+)/i.exec(url)
  if (lists) return { kind: 'season', mid: lists[1], seasonId: lists[2] }
  const season = /\/lists\/(\d+)/i.exec(url)
  if (season) {
    const mid = /space\.bilibili\.com\/(\d+)/i.exec(url)?.[1]
    return { kind: 'season', mid, seasonId: season[1] }
  }
  const series = /space\.bilibili\.com\/(\d+)\/seriesdetail\?sid=(\d+)/i.exec(url) || /series_id=(\d+)/i.exec(url)
  if (series) {
    const mid = /space\.bilibili\.com\/(\d+)/i.exec(url)?.[1]
    return { kind: 'series', mid, seriesId: series[2] ?? series[1] }
  }
  if (/space\.bilibili\.com\/(\d+)/i.test(url) && !/\/video\//i.test(url)) {
    const mid = /space\.bilibili\.com\/(\d+)/i.exec(url)?.[1]
    if (mid) return { kind: 'space', mid }
  }
  if (/bilibili\.com\/watchlater/i.test(url)) return { kind: 'watchlater' }
  return null
}

let biliSessionReady = false

/** 新安装还没有 B 站 Cookie 时，先访问一次主页拿到 buvid3，否则 WBI 接口会被风控成 HTML */
async function ensureBiliSession(): Promise<void> {
  if (biliSessionReady) return
  biliSessionReady = true
  try {
    await getText('https://www.bilibili.com/', {
      headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': DESKTOP_UA },
      timeoutMs: 8000,
      maxBytes: 512 * 1024
    })
  } catch {
    /* 拿不到也继续，后面的登录 Cookie 可能已经够用 */
  }
}

async function biliApi<T>(url: string, signal?: AbortSignal): Promise<T> {
  await ensureBiliSession()
  const cookie = await cookieHeaderFor('https://www.bilibili.com')
  const res = await getText(url, {
    headers: {
      Referer: 'https://www.bilibili.com/',
      Origin: 'https://www.bilibili.com',
      'User-Agent': DESKTOP_UA,
      ...(cookie ? { Cookie: cookie } : {})
    },
    timeoutMs: 15000,
    maxBytes: 8 * 1024 * 1024,
    signal
  })
  return parseApiJson<T>(res.text)
}

async function wbiKey(signal?: AbortSignal): Promise<string> {
  if (wbiCache && wbiCache.expires > Date.now()) return wbiCache.key
  const nav = await biliApi<{ data?: { wbi_img?: { img_url?: string; sub_url?: string } } }>(
    'https://api.bilibili.com/x/web-interface/nav',
    signal
  )
  const img = /([^/]+)\.(?:png|jpg)$/i.exec(nav.data?.wbi_img?.img_url ?? '')?.[1] ?? ''
  const sub = /([^/]+)\.(?:png|jpg)$/i.exec(nav.data?.wbi_img?.sub_url ?? '')?.[1] ?? ''
  if (!img || !sub) throw new Error('B站 WBI 签名参数获取失败，请稍后重试')
  const raw = img + sub
  const key = WBI_MIXIN.map((index) => raw[index] ?? '').join('').slice(0, 32)
  wbiCache = { key, expires: Date.now() + 60 * 60 * 1000 }
  return key
}

async function signedUrl(base: string, params: Record<string, string | number>, signal?: AbortSignal): Promise<string> {
  const key = await wbiKey(signal)
  const next: Record<string, string | number> = { ...params, wts: Math.round(Date.now() / 1000) }
  const query = Object.keys(next)
    .sort()
    .map((name) => {
      const value = String(next[name]).replace(/[!'()*]/g, '')
      return encodeURIComponent(name) + '=' + encodeURIComponent(value)
    })
    .join('&')
  const wRid = crypto.createHash('md5').update(query + key).digest('hex')
  return base + '?' + query + '&w_rid=' + wRid
}

function entryOf(item: Record<string, unknown>): BiliListEntry | null {
  const bvid = String(item.bvid ?? '').trim()
  if (!bvid) return null
  return {
    bvid,
    cid: item.cid ? String(item.cid) : undefined,
    title: trimTitle(String(item.title ?? bvid), 120),
    duration: Number(item.duration) || undefined,
    cover: typeof item.pic === 'string' ? item.pic : undefined,
    pubdate: Number(item.pubdate ?? item.created ?? item.ctime) || undefined
  }
}

export async function bilibiliListEntries(url: string, signal?: AbortSignal): Promise<BiliListResult | null> {
  const api = <T>(target: string): Promise<T> => biliApi<T>(target, signal)
  const target = bilibiliListTarget(url)
  if (!target) return null
  const entries: BiliListEntry[] = []
  const warnings: string[] = []
  let title = 'B站列表'
  let total = 0

  const push = (items: Array<Record<string, unknown>>) => {
    for (const item of items) {
      const entry = entryOf(item)
      if (entry && !entries.some((old) => old.bvid === entry.bvid)) entries.push(entry)
    }
  }

  if (target.kind === 'fav') {
    if (!target.mediaId) throw new Error('收藏夹链接缺少 fid')
    let page = 1
    for (; page <= 25 && entries.length < LIST_LIMIT; page++) {
      const data = await api<{
        code?: number
        message?: string
        data?: { info?: { title?: string; media_count?: number }; medias?: Array<Record<string, unknown>>; has_more?: boolean }
      }>(
        'https://api.bilibili.com/x/v3/fav/resource/list?media_id=' + encodeURIComponent(target.mediaId) +
          '&pn=' + page + '&ps=20&platform=web&order=mtime&type=0'
      )
      if (Number(data.code) !== 0) throw apiError(data, '读取收藏夹')
      if (page === 1) {
        title = String(data.data?.info?.title ?? 'B站收藏夹')
        total = Number(data.data?.info?.media_count ?? 0)
      }
      const medias = Array.isArray(data.data?.medias) ? data.data!.medias! : []
      push(medias.filter((item) => Number(item.type) === 2 || item.bvid))
      if (!data.data?.has_more || !medias.length) break
    }
  } else if (target.kind === 'season') {
    if (!target.mid || !target.seasonId) throw new Error('合集链接缺少 UP 主或合集 ID')
    for (let page = 1; page <= 25 && entries.length < LIST_LIMIT; page++) {
      const data = await api<{
        code?: number
        message?: string
        data?: { archives?: Array<Record<string, unknown>>; page?: { total?: number }; meta?: { name?: string } }
      }>(
        'https://api.bilibili.com/x/polymer/web-space/seasons_archives_list?mid=' + encodeURIComponent(target.mid) +
          '&season_id=' + encodeURIComponent(target.seasonId) + '&page_num=' + page + '&page_size=30&sort_reverse=false'
      )
      if (Number(data.code) !== 0) throw apiError(data, '读取合集')
      if (page === 1) {
        title = String(data.data?.meta?.name ?? 'B站合集')
        total = Number(data.data?.page?.total ?? 0)
      }
      const archives = Array.isArray(data.data?.archives) ? data.data!.archives! : []
      push(archives)
      if (!archives.length || entries.length >= total) break
    }
  } else if (target.kind === 'series') {
    if (!target.seriesId) throw new Error('系列链接缺少 series_id')
    const mid = target.mid ?? ''
    for (let page = 1; page <= 25 && entries.length < LIST_LIMIT; page++) {
      const data = await api<{
        code?: number
        message?: string
        data?: { archives?: Array<Record<string, unknown>>; page?: { total?: number } }
      }>(
        'https://api.bilibili.com/x/series/archives?mid=' + encodeURIComponent(mid) +
          '&series_id=' + encodeURIComponent(target.seriesId) + '&pn=' + page + '&ps=20&order=mtime'
      )
      if (Number(data.code) !== 0) throw apiError(data, '读取系列')
      if (page === 1) total = Number(data.data?.page?.total ?? 0)
      const archives = Array.isArray(data.data?.archives) ? data.data!.archives! : []
      push(archives)
      if (!archives.length || entries.length >= total) break
    }
    title = 'B站系列'
  } else if (target.kind === 'space') {
    if (!target.mid) throw new Error('UP 主主页缺少 mid')
    for (let page = 1; page <= 40 && entries.length < LIST_LIMIT; page++) {
      const requestUrl = await signedUrl('https://api.bilibili.com/x/space/wbi/arc/search', {
        mid: target.mid,
        ps: 30,
        pn: page,
        order: 'pubdate',
        platform: 'web',
        web_location: 1550101
      }, signal)
      const data = await api<{
        code?: number
        message?: string
        data?: { list?: { vlist?: Array<Record<string, unknown>> }; page?: { count?: number } }
      }>(requestUrl)
      if (Number(data.code) !== 0) throw apiError(data, '读取 UP 主投稿')
      if (page === 1) total = Number(data.data?.page?.count ?? 0)
      const vlist = Array.isArray(data.data?.list?.vlist) ? data.data!.list!.vlist! : []
      push(vlist)
      if (!vlist.length || entries.length >= total) break
    }
    title = 'UP 主投稿视频'
  } else if (target.kind === 'watchlater') {
    const data = await api<{
      code?: number
      message?: string
      data?: { list?: Array<Record<string, unknown>>; count?: number }
    }>('https://api.bilibili.com/x/v2/history/toview')
    if (Number(data.code) !== 0) throw apiError(data, '读取稍后再看')
    push(data.data?.list ?? [])
    total = Number(data.data?.count ?? entries.length)
    title = '稍后再看'
  }

  if (entries.length > LIST_LIMIT) entries.length = LIST_LIMIT
  if (entries.length >= LIST_LIMIT && total > entries.length) {
    warnings.push('列表超过 ' + LIST_LIMIT + ' 个视频，只列出前 ' + LIST_LIMIT + ' 个')
  }
  return { kind: target.kind, title, total: total || entries.length, entries, warnings }
}

/** 取 B 站视频当前分 P 的 cid（弹幕烧录用） */
export async function bilibiliCid(url: string, signal?: AbortSignal): Promise<string> {
  const target = bilibiliTarget(url)
  if (!target) return ''
  const headers = { Referer: url, 'User-Agent': DESKTOP_UA }
  const idQuery = target.bvid ? 'bvid=' + encodeURIComponent(target.bvid) : 'aid=' + encodeURIComponent(target.aid ?? '')
  const viewRes = await getText('https://api.bilibili.com/x/web-interface/view?' + idQuery, {
    headers,
    timeoutMs: 12000,
    maxBytes: 2 * 1024 * 1024,
    signal
  })
  const view = parseApiJson<{ code?: number; message?: string; data?: ViewData }>(viewRes.text)
  if (Number(view.code) !== 0 || !view.data) throw apiError(view, '读取视频信息')
  const data = view.data
  const cid = data.pages?.find((p) => Number(p.page) === target.page)?.cid ?? data.cid ?? data.pages?.[0]?.cid
  return cid ? String(cid) : ''
}

/** B 站视频弹幕：返回一条 engine=danmaku 的 ASS 字幕条目（下载时拉 XML 转 ASS） */
export async function bilibiliDanmakuItems(url: string, signal?: AbortSignal): Promise<ResourceItem[]> {
  const target = bilibiliTarget(url)
  if (!target) return []
  const headers = { Referer: url, 'User-Agent': DESKTOP_UA }
  const idQuery = target.bvid ? 'bvid=' + encodeURIComponent(target.bvid) : 'aid=' + encodeURIComponent(target.aid ?? '')
  const viewRes = await getText('https://api.bilibili.com/x/web-interface/view?' + idQuery, {
    headers,
    timeoutMs: 12000,
    maxBytes: 2 * 1024 * 1024,
    signal
  })
  const view = parseApiJson<{ code?: number; message?: string; data?: ViewData }>(viewRes.text)
  if (Number(view.code) !== 0 || !view.data) throw apiError(view, '读取视频信息')
  const data = view.data
  const cid =
    data.pages?.find((p) => Number(p.page) === target.page)?.cid ?? data.cid ?? data.pages?.[0]?.cid
  if (!cid) throw new Error('没找到分 P 的 cid，无法读取弹幕')
  return [
    {
      id: crypto.randomUUID(),
      url: 'https://api.bilibili.com/x/v1/dm/list.so?oid=' + encodeURIComponent(String(cid)),
      kind: 'subtitle',
      title: trimTitle(String(data.title ?? '哔哩哔哩视频') + ' · 弹幕'),
      ext: 'ass',
      site: 'bilibili.com',
      pageUrl: url,
      headers,
      engine: 'danmaku',
      source: 'page',
      downloadable: true,
      note: 'B站弹幕 · 下载后转 ASS'
    }
  ]
}
