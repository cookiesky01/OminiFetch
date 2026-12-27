import crypto from 'node:crypto'
import { AnalyzeProgress, AnalyzeResult, Kind, ResourceItem, Variant } from '../shared/types'
import { getText, header, requestBuffer } from './util/net'
import { extOf, kindFromExt, kindFromMime, filenameFromUrl, siteOf, trimTitle, formatDuration } from './util/classify'
import { getNetdiskAdapter } from './netdisk'
import type { NetdiskFile } from './netdisk/types'
import { getNetdiskLoginState } from './netdisk/login'
import { parseNetdiskLink, unsupportedNetdiskLabel, withNetdiskPwd } from './netdisk/detect'
import { runPluginsForUrl } from './plugins'
import { parseM3u8, variantLabel } from './media/m3u8'
import { parseMpd } from './media/mpd'
import { probeUrl } from './engines/http'
import { ytdlpProbe, YtdlpFormat, YtdlpInfo, YtdlpSubtitle } from './engines/ytdlp'
import { exportCookiesFor } from './util/cookies'
import { cookieHeaderFor } from './util/nodefetch'
import { sniffPage } from './sniff'
import { extractSocial, buildSocialItems, shouldUseSocial } from './social'
import { weiboItems, weiboStatusId } from './social/weibo'
import { bilibiliCid, bilibiliDanmakuItems, bilibiliListEntries, bilibiliListTarget, bilibiliSubtitleItems } from './bilibili'
import { denoStatus, ensureDenoRuntime } from './runtime'
import { isTorrentInput, probeTorrent } from './torrent'
import { douyuRoomInfo, douyuStream } from './live/douyu'
import { parseDouyuRoomId } from './util/douyuSign'

const KNOWN_SITES = [
  /youtube\.com|youtu\.be/i,
  /bilibili\.com|b23\.tv|acg\.tv/i,
  /douyin\.com|iesdouyin\.com/i,
  /tiktok\.com/i,
  /twitter\.com|x\.com/i,
  /instagram\.com/i,
  /vimeo\.com/i,
  /youku\.com|tudou\.com/i,
  /iqiyi\.com/i,
  /v\.qq\.com|weixin\.qq\.com/i,
  /weibo\.com|weibo\.cn/i,
  /xiaohongshu\.com|xhslink\.com/i,
  /kuaishou\.com|chenzhongtech\.com|gifshow\.com/i,
  /douyu\.com/i,
  /huya\.com/i,
  /ximalaya\.com/i,
  /music\.163\.com/i,
  /y\.qq\.com|qqmusic/i,
  /kugou\.com/i,
  /kuwo\.cn/i,
  /twitch\.tv/i,
  /dailymotion\.com/i,
  /facebook\.com|fb\.watch/i,
  /mgtv\.com/i,
  /sohu\.com/i,
  /le\.com/i,
  /pptv\.com/i,
  /1905\.com/i,
  /ixigua\.com|toutiao\.com/i,
  /zhihu\.com/i,
  /douban\.com/i,
  /acfun\.cn/i,
  /huya\.com|longzhu\.com/i,
  /yy\.com/i,
  /zhanqi\.tv/i,
  /nicovideo\.jp/i,
  /soundcloud\.com/i,
  /bandcamp\.com/i,
  /bitchute\.com|rumble\.com|odysee\.com/i,
  /pinterest\.com/i,
  /reddit\.com/i,
  /vk\.com/i,
  /weixin\.qq\.com|channels\.weixin\.qq\.com/i
]

const DOWNLOADABLE_EXT = new Set([
  'mp4','m4v','mkv','webm','mov','avi','flv','wmv','mpg','mpeg','ts','m2ts','mts','mxf','vob','rm','asf','wtv','3gp','ogv','rmvb','f4v',
  'mp3','m4a','m4b','aac','flac','wav','ogg','oga','opus','wma','ape','mka','amr','ac3','dts','mid','midi','aif','aiff','caf','voc',
  'jpg','jpeg','png','gif','webp','bmp','svg','ico','tif','tiff','avif','heic','heif','jfif','jxl','dng',
  'pdf','doc','docx','xls','xlsx','ppt','pptx','txt','md','rtf','epub','csv','json','xml','mobi','azw3','azw','fb2','djvu','xps',
  'zip','rar','7z','tar','gz','tgz','bz2','xz','zst','lz4','br','z','wim','iso','dmg','apk','exe','msi','cab','pkg','deb','rpm',
  'srt','ass','ssa','vtt','sub','lrc','smi','ttml','dfxp','sbv','m3u','m3u8','mpd',
  'js','mjs','cjs','jsx','ts','tsx','css','scss','less','vue','svelte','map','wasm','html','htm'
])

export interface AnalyzeContext {
  deepSniff: boolean
  useYtdlp: boolean
  liveQuality?: string
  onProgress?: (p: AnalyzeProgress) => void
  /** 每解析完一个链接就回调一次，界面可以先显示已有结果 */
  onResult?: (result: AnalyzeResult) => void
  /** B 站视频是否同时列出弹幕（下载为 ASS） */
  bilibiliDanmaku?: boolean
  signal?: AbortSignal
}

function ensureAlive(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error('ABORTED')
    error.name = 'AbortError'
    throw error
  }
}

/** 常见短链域名：命中后先跟随跳转拿到真实地址，再做平台识别 */
const SHORT_LINK_HOST =
  /(^|\.)(xhslink\.com|t\.co|b23\.tv|v\.douyin\.com|v\.kuaishou\.com|v\.m\.chenzhongtech\.com|chenzhongtech\.com|kuaishou\.app|url\.cn|t\.cn|dwz\.cn|suo\.im|sourl\.cn|w\.url\.cn|163cn\.tv|bili2233\.cn|m\.tb\.cn|bit\.ly|tinyurl\.com|t\.ly|rebrand\.ly|shorturl\.at|is\.gd|goo\.gl|ow\.ly|pse\.is|trib\.al|fb\.watch|picsum\.photos)$/i

async function resolveShortLink(url: string, signal?: AbortSignal): Promise<string> {
  let current = url
  for (let i = 0; i < 5; i++) {
    ensureAlive(signal)
    let host = ''
    try {
      host = new URL(current).hostname
    } catch {
      return url
    }
    if (!SHORT_LINK_HOST.test(host)) return current
    try {
      // 走 Chromium 网络栈：带登录态 Cookie、跟随系统代理，很多短链服务会按 UA/IP 分流
      const response = await requestBuffer(current, {
        method: 'GET',
        redirect: 'manual',
        timeoutMs: 12000,
        maxBytes: 256 * 1024,
        headers: headersFor(current),
        signal
      })
      if (signal?.aborted) {
        const error = new Error('ABORTED')
        error.name = 'AbortError'
        throw error
      }
      const location = header(response.headers, 'location') || ''
      if (response.status < 300 || response.status >= 400 || !location) return current
      let next: string
      try {
        next = new URL(location, current).href
      } catch {
        return current
      }
      // 短链只应跳转到 http(s)，拒绝跳到 file:// 等协议
      if (!/^https?:\/\//i.test(next)) return current
      current = next
    } catch (err) {
      if (signal?.aborted || (err as Error)?.name === 'AbortError') throw err
      return current
    }
  }
  return current
}

export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^magnet:\?/i.test(trimmed)) return trimmed
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      new URL(trimmed)
      return trimmed
    } catch {
      return ''
    }
  }
  // 只给“像域名 / 带端口 / IPv4”的输入补协议；分享文案里的普通文字直接丢弃
  const looksLikeHost =
    /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?([/?#].*)?$/i.test(trimmed) ||
    /^\d{1,3}(\.\d{1,3}){3}(:\d+)?([/?#].*)?$/.test(trimmed)
  if (!looksLikeHost) return ''
  return 'https://' + trimmed.replace(/^\/+/, '')
}

function makeId(): string {
  return crypto.randomUUID()
}

function headersFor(url: string): Record<string, string> {
  try {
    const u = new URL(url)
    return { Referer: u.origin + '/', Accept: '*/*' }
  } catch {
    return { Accept: '*/*' }
  }
}

function isKnownSite(url: string): boolean {
  return KNOWN_SITES.some((re) => re.test(url))
}

/** 明显的二进制直链，绕过 yt-dlp / 网页嗅探，按扩展名或已知下载端点识别 */
function forcedDirect(url: string): { ext: string; kind: Kind; title: string } | null {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    const pathname = parsed.pathname
    if (host === 'codeload.github.com' && /\/zip\/|\/tar\.gz\//i.test(pathname)) {
      const name = pathname.split('/').filter(Boolean).slice(-1)[0] || 'archive'
      return { ext: pathname.includes('/zip/') ? 'zip' : 'gz', kind: 'archive', title: name }
    }
    if (host === 'httpbin.org' && /^\/gzip\/?$/i.test(pathname)) {
      return { ext: 'gz', kind: 'archive', title: 'httpbin-gzip' }
    }
    if (host === 'api.github.com') {
      return { ext: 'json', kind: 'document', title: pathname.split('/').filter(Boolean).slice(-1)[0] || 'github-api' }
    }
    const ext = extOf(url)
    if (!ext || ['html', 'htm', 'php', 'asp', 'aspx', 'jsp', 'm3u8', 'm3u', 'mpd'].includes(ext)) return null
    const kind = kindFromExt(ext)
    if (kind === 'other') return null
    return { ext, kind, title: filenameFromUrl(url) || 'download' }
  } catch {
    return null
  }
}

const ACADEMIC_HOST =
  /(sciencedirect|springer|wiley|tandfonline|ieee|nature\.com|science\.org|acs\.org|cnki|wanfangdata|cqvip|arxiv|pubmed|ncbi\.nlm|plos|frontiersin|mdpi|cell\.com|doi\.org|onlinelibrary|sagepub|jstor)/i

export function extractDoi(input: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(input)
    } catch {
      return input
    }
  })()
  const m = /doi\.org\/(10\.[^\s?#]+)/i.exec(decoded)
  if (m) return m[1]
  if (/^10\.\d{4,9}\/\S+$/.test(decoded)) return decoded
  return ''
}

/** 通过 OpenAlex 查询开放获取 PDF（不绕过付费墙，仅返回 OA 版本） */
async function lookupOpenAccessPdf(doi: string): Promise<string | null> {
  try {
    const url = 'https://api.openalex.org/works/doi:' + encodeURIComponent(doi).replace(/%2F/g, '/')
    const res = await requestBuffer(url, { timeoutMs: 12000, maxBytes: 3 * 1024 * 1024 })
    if (res.status !== 200) return null
    const data = JSON.parse(res.body.toString('utf8')) as {
      best_oa_location?: { pdf_url?: string }
      locations?: Array<{ pdf_url?: string }>
    }
    const candidates: string[] = []
    if (data.best_oa_location?.pdf_url) candidates.push(data.best_oa_location.pdf_url)
    for (const loc of data.locations ?? []) {
      if (loc.pdf_url) candidates.push(loc.pdf_url)
    }
    if (candidates[0]) return candidates[0]
  } catch {
    /* 继续尝试 Unpaywall */
  }
  try {
    const res = await requestBuffer(
      'https://api.unpaywall.org/v2/' + encodeURIComponent(doi).replace(/%2F/g, '/') + '?email=omnifetch@users.noreply.github.com',
      { timeoutMs: 12000, maxBytes: 2 * 1024 * 1024 }
    )
    if (res.status !== 200) return null
    const data = JSON.parse(res.body.toString('utf8')) as { best_oa_location?: { url_for_pdf?: string } }
    return data.best_oa_location?.url_for_pdf ?? null
  } catch {
    return null
  }
}

async function academicItems(url: string, warnings: string[]): Promise<ResourceItem[]> {
  const out: ResourceItem[] = []

  const arxiv = /arxiv\.org\/(?:abs|pdf)\/([a-z\-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\/pdf)?/i.exec(url)
  if (arxiv) {
    const id = arxiv[1]
    out.push(
      makeItem({
        url: 'https://arxiv.org/pdf/' + id,
        kind: 'document',
        title: 'arXiv ' + id,
        ext: 'pdf',
        engine: 'http',
        source: 'page',
        headers: headersFor(url),
        note: 'arXiv PDF'
      })
    )
  }

  if (/cnki\.net|wanfangdata|cqvip/i.test(url)) {
    warnings.push('知网/万方/维普需机构登录：请先用「内置浏览器登录」，登录后再解析；CAJ 格式需 CAJViewer 打开')
  }

  const doi = extractDoi(url)
  if (doi) {
    const pdf = await lookupOpenAccessPdf(doi)
    if (pdf) {
      out.push(
        makeItem({
          url: pdf,
          kind: 'document',
          title: trimTitle('OA PDF · ' + doi),
          ext: 'pdf',
          engine: 'http',
          source: 'page',
          headers: headersFor(pdf),
          note: '开放获取 · OpenAlex'
        })
      )
    }
  }
  return out
}

/** 从页面 meta / link 中提取论文 PDF 直链 */
function extractPdfLinks(html: string, pageUrl: string): string[] {
  const found = new Set<string>()
  const add = (raw: string | undefined) => {
    if (!raw) return
    const value = raw.trim()
    if (!/^https?:/i.test(value) && !value.startsWith('/')) return
    try {
      const abs = new URL(value, pageUrl).href
      if (/^https?:/i.test(abs)) found.add(abs)
    } catch {
      /* ignore */
    }
  }
  const metaPatterns = [
    /<meta[^>]+(?:name|property)\s*=\s*["'](?:citation_pdf_url|bepress_citation_pdf_url|eprints\.document_url)["'][^>]*content\s*=\s*["']([^"']+)["']/gi,
    /<meta[^>]+content\s*=\s*["']([^"']+)["'][^>]*(?:name|property)\s*=\s*["'](?:citation_pdf_url|bepress_citation_pdf_url)["']/gi
  ]
  for (const re of metaPatterns) for (const m of html.matchAll(re)) add(m[1])
  for (const m of html.matchAll(/<link[^>]+type\s*=\s*["']application\/pdf["'][^>]*href\s*=\s*["']([^"']+)["']/gi)) add(m[1])
  for (const m of html.matchAll(/<link[^>]+href\s*=\s*["']([^"']+)["'][^>]*type\s*=\s*["']application\/pdf["']/gi)) add(m[1])
  for (const m of html.matchAll(/<a[^>]+href\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const href = m[1]
    if (/pdfft|pdfdirect|\/pdf\/|download=true|[?&]pdf=|viewType=pdf/i.test(href)) add(href)
  }
  return [...found]
}

export async function analyzeUrls(urls: string[], ctx: AnalyzeContext): Promise<AnalyzeResult[]> {
  const total = urls.length
  const results: AnalyzeResult[] = []
  const queue = [...urls]
  let sequence = 0
  const workerCount = Math.min(4, Math.max(1, queue.length))

  const runOne = async (raw: string): Promise<AnalyzeResult> => {
    const index = ++sequence
    ensureAlive(ctx.signal)
    const normalized = normalizeUrl(raw)
    if (!normalized) {
      return { url: raw.trim(), originalUrl: raw.trim(), pageTitle: '', items: [], warnings: ['已跳过：不是有效链接'], elapsed: 0 }
    }
    let url = normalized
    const originalUrl = url
    url = await resolveShortLink(url, ctx.signal)
    const started = Date.now()
    const warning: string[] = []
    const items: ResourceItem[] = []
    const notify = (stage: string) => ctx.onProgress?.({ url, stage, index, total })
    let pageTitle = ''

    try {
      notify('分析链接')
      const site = siteOf(url)
      const ext = extOf(url)
      if (url !== originalUrl) warning.push('已跟随跳转：' + url)
      if (/y\.qq\.com\/n\/ryqq_v2\/player/i.test(url)) {
        warning.push('QQ 音乐播放页不含歌曲 ID，无法直接定位音频；请改用歌曲详情页（y.qq.com/n/ryqq/songDetail/...）或先在应用内登录 QQ 音乐后再播放/嗅探')
      }

      // B站 UP 主主页 / 收藏夹 / 合集 / 系列 / 稍后再看：直接读列表接口，把每个视频作为可勾选条目返回
      if (bilibiliListTarget(url)) {
        notify('读取B站列表')
        const list = await bilibiliListEntries(url, ctx.signal)
        if (list) {
          const listItems = list.entries.map((entry) =>
            makeItem({
              url: 'https://www.bilibili.com/video/' + entry.bvid,
              kind: 'video',
              title: entry.title,
              ext: 'mp4',
              duration: entry.duration,
              thumbnail: entry.cover,
              site: 'bilibili.com',
              pageUrl: 'https://www.bilibili.com/video/' + entry.bvid,
              headers: { Referer: 'https://www.bilibili.com/' },
              engine: 'ytdlp',
              source: 'page',
              note: (list.title || 'B站列表') + ' · 共 ' + (list.total || list.entries.length) + ' 个'
            })
          ).map((item, index) => {
            const entry = list.entries[index]
            if (entry?.cid && item.kind === 'video') {
              item.bilibili = { cid: entry.cid, url: 'https://www.bilibili.com/video/' + entry.bvid }
            }
            return item
          })
          warning.push(...list.warnings)
          if (!listItems.length) warning.push('这个列表里没有可下载的视频（可能全部失效或需要登录）')
          return {
            url,
            originalUrl,
            pageTitle: list.title + ' · ' + listItems.length + ' 个视频',
            items: dedupe(listItems),
            warnings: warning,
            elapsed: Date.now() - started
          }
        }
      }

      let specialized = false
      // 抖音作品页优先交给自研解析（能拿到多清晰度 + 原画）；这里只兜底非作品页链接，
      // 避免同一条链接把分享页抓两遍、解析时间翻倍
      if (/douyin\.com|iesdouyin\.com/i.test(url) && !/live\./i.test(url) && !shouldUseSocial(url)) {
        notify('解析抖音视频')
        try {
          const shareItems = await buildDouyinShareItems(url, warning, ctx.signal)
          if (shareItems.length) {
            items.push(...shareItems)
            specialized = true
          }
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
          warning.push('抖音页面解析失败：' + (err as Error).message)
        }
      }

      if (/live\.bilibili\.com/i.test(url)) {
        notify('解析 B 站直播')
        try {
          items.push(...(await buildBilibiliLiveItems(url, warning, ctx.liveQuality, ctx.signal)))
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
          warning.push('B站直播解析失败：' + (err as Error).message)
        }
        return { url, originalUrl, pageTitle, items: dedupe(items), warnings: warning, elapsed: Date.now() - started }
      }

      if (/live\.douyin\.com/i.test(url)) {
        notify('解析抖音直播')
        try {
          const liveItems = await buildDouyinLiveItems(url, warning, ctx.liveQuality, ctx.signal)
          items.push(...liveItems)
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
          warning.push('抖音直播解析失败：' + (err as Error).message)
        }
        return { url, originalUrl, pageTitle, items: dedupe(items), warnings: warning, elapsed: Date.now() - started }
      }

      // 斗鱼直播：页面 HTML 里没有播放地址，走 websec 签名接口取 FLV（同时给出清晰度列表）
      if (/douyu\.com/i.test(url) && parseDouyuRoomId(url)) {
        notify('解析斗鱼直播')
        try {
          items.push(...(await buildDouyuLiveItems(url, warning, ctx.liveQuality)))
        } catch (err) {
          warning.push('斗鱼直播解析失败：' + (err as Error).message)
        }
        return { url, originalUrl, pageTitle, items: dedupe(items), warnings: warning, elapsed: Date.now() - started }
      }

      // 磁力 / BT 种子：先拉元数据，再把种子里的文件逐个作为可下载条目
      if (isTorrentInput(url)) {
        notify('读取磁力 / 种子信息')
        try {
          const info = await probeTorrent(url, ctx.signal, 180000)
          const files = info.files.filter((file) => file.length > 0).slice(0, 500)
          if (!files.length) warning.push('种子里没有可下载文件')
          if (info.files.length > files.length) warning.push('种子文件超过 500 个，只列出前 500 个')
          for (const file of files) {
            const fileExt = extOf(file.name)
            const kind = kindFromExt(fileExt)
            items.push(
              makeItem({
                url: url + '#file-' + file.index,
                kind: kind === 'other' ? 'other' : kind,
                title: trimTitle(file.path || file.name),
                ext: fileExt || 'bin',
                size: file.length,
                site: 'BT',
                pageUrl: url,
                engine: 'torrent',
                source: 'page',
                note: '种子 · ' + info.name,
                torrent: { source: url, fileIndex: file.index, path: file.path, name: file.name }
              })
            )
          }
          return {
            url,
            originalUrl,
            pageTitle: info.name,
            items: dedupe(items),
            warnings: warning,
            elapsed: Date.now() - started
          }
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
          warning.push('种子解析失败：' + (err as Error).message)
          return { url, originalUrl, pageTitle, items: [], warnings: warning, elapsed: Date.now() - started }
        }
      }

      // 网盘分享（百度 / 夸克 / 123 / Mega）：列出分享里的文件，统一归入「网盘资源」分类；
      // 下载时再按平台适配器解析直链（夸克/123 需要先登录，Mega 匿名可下）
      const netdiskLink = parseNetdiskLink(url)
      if (netdiskLink) {
        const adapter = getNetdiskAdapter(netdiskLink.provider)
        if (adapter) {
          notify('读取' + adapter.label + '文件列表')
          if (!netdiskLink.pwd) {
            warning.push('链接未带提取码；若分享设置了提取码，请使用「分享链接?pwd=提取码」格式')
          }
          if (netdiskLink.provider === 'pan123' && !getNetdiskLoginState().loggedIn) {
            warning.push('123 云盘下载前需要登录：点资源卡片上的「扫码登录」用 123云盘 App 扫码确认即可（登录一次长期有效）')
          }
          // 不同网盘的「登录」提示不一样：123 云盘要扫码换令牌，夸克/百度复用浏览器 Cookie
          // 卡片上已经有「需登录 123云盘」标签，这里不再重复平台名
          const loginNote =
            netdiskLink.provider === 'pan123'
              ? ' · 下载前需扫码登录'
              : adapter.needsLogin
                ? ' · 下载时需登录账号'
                : ' · 匿名直链下载'
          let listedFiles = 0
          let listFailed = false
          let partialTimer: NodeJS.Timeout | null = null
          const seenFiles = new Set<string>()
          const addNetdiskFile = (file: NetdiskFile) => {
            if (file.isDir) return
            const key = file.fileId + '|' + (file.relPath || file.name)
            if (seenFiles.has(key)) return
            seenFiles.add(key)
            if (listedFiles % 100 === 0) ensureAlive(ctx.signal)
            items.push(
              makeItem({
                url: withNetdiskPwd(netdiskLink),
                kind: 'netdisk',
                title: file.relPath || file.name,
                ext: extOf(file.name),
                size: file.size || undefined,
                site: adapter.label,
                engine: 'netdisk',
                source: 'page',
                note: loginNote.replace(/^ · /, ''),
                netdisk: {
                  provider: netdiskLink.provider,
                  shareId: netdiskLink.shareId,
                  shareUrl: netdiskLink.url,
                  pwd: netdiskLink.pwd,
                  extra: netdiskLink.extra,
                  file: {
                    fileId: file.fileId,
                    name: file.name,
                    path: file.relPath || file.name,
                    size: file.size,
                    data: file.data
                  }
                }
              })
            )
            listedFiles += 1
            if (partialTimer) return
            partialTimer = setTimeout(() => {
              partialTimer = null
              if (ctx.signal?.aborted) return
              try {
                ctx.onResult?.({
                  url,
                  originalUrl,
                  pageTitle: adapter.label + ' · 读取中 ' + listedFiles + ' 个',
                  items: dedupe(items.slice()),
                  warnings: warning.slice(),
                  elapsed: Date.now() - started
                })
              } catch {
                /* ignore */
              }
            }, 180)
          }
          try {
            ensureAlive(ctx.signal)
            // 复用内置浏览器的百度/夸克 Cookie：登录态或刚完成的分享验证都会保存在这里
            const netdiskCookie = await cookieHeaderFor(netdiskLink.url).catch(() => '')
            const listed = await adapter.list(
              {
                provider: netdiskLink.provider,
                shareId: netdiskLink.shareId,
                shareUrl: netdiskLink.url,
                pwd: netdiskLink.pwd,
                extra: netdiskLink.extra,
                file: { fileId: '', name: '' }
              },
              {
                cookie: netdiskCookie || undefined,
                signal: ctx.signal,
                note: (message) => warning.push(message),
                onFiles: (files) => {
                  for (const file of files) addNetdiskFile(file)
                }
              }
            )
            for (const file of listed.files) addNetdiskFile(file)
            if (partialTimer) {
              clearTimeout(partialTimer)
              partialTimer = null
            }
            if (!listed.files.length) warning.push(adapter.label + '分享中没有可下载的文件')
          } catch (err) {
            if (partialTimer) {
              clearTimeout(partialTimer)
              partialTimer = null
            }
            if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
            listFailed = true
            warning.push(adapter.label + '解析失败：' + (err as Error).message)
          }
          // 列表失败时不塞「网页离线版」：网盘链接给用户的结果应该是文件或明确的失败原因，
          // 而不是一个容易误解的 HTML 下载项；真正的空分享才保留网页保存入口
          if (!listFailed && listedFiles === 0) {
            items.push(
              makeItem({
                url,
                kind: 'other',
                title: trimTitle(adapter.label + '分享 · 网页离线版'),
                ext: 'html',
                engine: 'page',
                source: 'page',
                note: '网页离线保存'
              })
            )
          }
          return { url, originalUrl, pageTitle, items: dedupe(items), warnings: warning, elapsed: Date.now() - started }
        }
      }

      // 暂不支持的网盘：明确提示，不再把它当普通网页嗅探
      const unsupportedNetdisk = unsupportedNetdiskLabel(url)
      if (unsupportedNetdisk) {
        warning.push(unsupportedNetdisk + '暂不支持网盘解析；可用「网页离线保存」，或先在应用内浏览器登录该网盘后手动下载')
        items.push(
          makeItem({
            url,
            kind: 'other',
            title: trimTitle(unsupportedNetdisk + '分享 · 网页离线版'),
            ext: 'html',
            engine: 'page',
            source: 'page',
            note: '网页离线保存'
          })
        )
        return { url, originalUrl, pageTitle, items: dedupe(items), warnings: warning, elapsed: Date.now() - started }
      }

      if (ACADEMIC_HOST.test(url) || extractDoi(url)) {
        notify('检索学术资源')
        try {
          items.push(...(await academicItems(url, warning)))
        } catch (err) {
          warning.push('学术资源检索失败: ' + (err as Error).message)
        }
      }

      // 微博：用 m.weibo.cn 接口补一份原声视频 + 图集原图（仅追加，不抢占后续 yt-dlp / 嗅探）。
      // 匿名访问会被 302 到 visitor 授权页，这类失败静默跳过，避免每条微博都多一条红字提示。
      if (weiboStatusId(url)) {
        notify('解析微博内容')
        try {
          const weibo = await weiboItems(url)
          if (weibo.length) items.push(...weibo)
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
          const message = (err as Error).message || ''
          if (!/要求登录|HTTP 3\d\d/.test(message)) warning.push('微博解析失败：' + message)
        }
      }

      if (/live\.kuaishou\.com|kuaishou\.com\/u\//i.test(url)) {
        try {
          items.push(...(await buildKuaishouLiveItems(url, warning, ctx.signal)))
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
          warning.push('快手直播解析失败：' + (err as Error).message)
        }
      }
      const kuaishouLive =
        /live\.kuaishou\.com|kuaishou\.com\/u\//i.test(url) ||
        /xiaohongshu\.com\/livestream|live\.xiaohongshu\.com/i.test(url)
      if (kuaishouLive && !items.some((item) => item.live)) {
        notify('嗅探直播流')
        try {
          const sniff = await sniffPage(url, { waitMs: 5000, timeoutMs: 30000, signal: ctx.signal })
          const liveItems = itemsFromSniff(sniff, url, pageTitle)
          for (const item of liveItems) {
            if (item.kind === 'video' || item.kind === 'audio') item.live = true
          }
          items.push(...liveItems)
          if (sniff.pageTitle) pageTitle = sniff.pageTitle
        } catch (err) {
          warning.push('快手直播嗅探失败：' + (err as Error).message)
        }
      }

      // 社交平台自研解析：优先于网页嗅探 / yt-dlp，拿到结果就直接返回（抖音/快手/小红书图文/X 图片帖等）
      if (shouldUseSocial(url)) {
        notify('解析社交平台')
        try {
          const social = await extractSocial(url, ctx.signal)
          if (social) {
            const socialItems = buildSocialItems(social, url)
            if (socialItems.length) {
              if (social.note) warning.push(social.note)
              ensureAlive(ctx.signal)
              return { url, originalUrl, pageTitle: social.title, items: dedupe(socialItems), warnings: warning, elapsed: Date.now() - started }
            }
          }
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
          warning.push('社交平台解析失败：' + (err as Error).message)
          // 自研解析失败时，抖音再退回分享页 `_ROUTER_DATA` 解析，然后继续走 yt-dlp / 网页嗅探
          if (/douyin\.com|iesdouyin\.com/i.test(url) && !/live\./i.test(url)) {
            try {
              const shareItems = await buildDouyinShareItems(url, warning, ctx.signal)
              if (shareItems.length) {
                items.push(...shareItems)
                specialized = true
                ensureAlive(ctx.signal)
                return { url, originalUrl, pageTitle, items: dedupe(shareItems), warnings: warning, elapsed: Date.now() - started }
              }
            } catch {
              /* 继续兜底 */
            }
          }
        }
      }

      const forced = forcedDirect(url)
      if (forced) {
        notify('识别直链文件')
        items.push(
          makeItem({
            url,
            kind: forced.kind,
            title: trimTitle(forced.title),
            ext: forced.ext,
            engine: 'http',
            source: 'direct',
            headers: headersFor(url)
          })
        )
      } else if (isHlsExt(url)) {
        notify('解析 HLS 播放列表')
        const item = await buildHlsItem(url, warning, ctx.signal)
        if (item) items.push(item)
      } else if (isDashExt(url)) {
        notify('解析 DASH 清单')
        items.push(...(await buildDashItems(url, warning, ctx.signal)))
      } else {
        let probed = false
        try {
          const probe = await probeUrl(url, headersFor(url))
          const fileExt = ext || extOf(probe.fileName) || guessExtFromMime(probe.contentType)
          const kind =
            (fileExt && kindFromExt(fileExt) !== 'other' ? kindFromExt(fileExt) : null) ??
            kindFromMime(probe.contentType)
          if (kind && kind !== 'other' && probe.size > 0 && !/text\/html/i.test(probe.contentType)) {
            if (isHlsExt(url) || /mpegurl/i.test(probe.contentType)) {
              const item = await buildHlsItem(url, warning, ctx.signal)
              if (item) items.push(item)
            } else if (/dash\+xml/i.test(probe.contentType)) {
              items.push(...(await buildDashItems(url, warning, ctx.signal)))
            } else {
              items.push(
                makeItem({
                  url,
                  kind,
                  title: trimTitle(
                    probe.fileName
                      ? probe.fileName.replace(/\.[a-z0-9]+$/i, '')
                      : filenameFromUrl(url)
                  ),
                  ext: fileExt,
                  size: probe.size,
                  contentType: probe.contentType,
                  site,
                  engine: 'http',
                  source: 'direct',
                  headers: headersFor(url)
                })
              )
            }
            probed = true
          }
        } catch {
          /* 按网页继续 */
        }

        if (!probed) {
          notify('读取页面资源')
          // 页面体积过大 / 被拒绝时不要让整条链接直接失败：记一条提示，继续用嗅探与站点解析兜底
          let page: { status: number; headers: Record<string, string>; body: Buffer; url: string } | null = null
          try {
            page = await requestBuffer(url, {
              headers: headersFor(url),
              timeoutMs: 25000,
              maxBytes: 16 * 1024 * 1024,
              signal: ctx.signal
            })
          } catch (err) {
            if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
            warning.push('页面读取失败：' + (err as Error).message + '（继续尝试深度嗅探 / 站点解析）')
          }
          if (page) {
            const ctype = header(page.headers, 'content-type')
            if (/text\/html|application\/xhtml/i.test(ctype) || (!ctype && !DOWNLOADABLE_EXT.has(ext))) {
              const html = page.body.toString('utf8')
              const titleMatch = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(html)
              pageTitle = titleMatch ? decodeEntities(titleMatch[1]).trim() : ''
              items.push(...extractFromHtml(html, url))
              items.push(
                makeItem({
                  url,
                  kind: 'document',
                  title: trimTitle((pageTitle || filenameFromUrl(url)) + ' · 网页离线版'),
                  ext: 'html',
                  engine: 'page',
                  source: 'page',
                  pageUrl: url,
                  headers: { Referer: url },
                  note: 'HTML + CSS/JS/图片内联'
                })
              )
              if (!items.some((item) => item.ext === 'pdf')) {
                const doiMeta = /<meta[^>]+(?:name|property)\s*=\s*["']citation_doi["'][^>]*content\s*=\s*["']([^"']+)["']/i.exec(html)
                const metaDoi = doiMeta?.[1]
                if (metaDoi) {
                  const pdf = await lookupOpenAccessPdf(metaDoi)
                  if (pdf) {
                    items.push(
                      makeItem({
                        url: pdf,
                        kind: 'document',
                        title: trimTitle('OA PDF · ' + metaDoi),
                        ext: 'pdf',
                        engine: 'http',
                        source: 'page',
                        pageUrl: url,
                        headers: { Referer: url },
                        note: '开放获取 · OpenAlex'
                      })
                    )
                  } else {
                    warning.push('该论文暂无开放获取 PDF（' + metaDoi + '）')
                  }
                }
              }
            } else {
              const kind = kindFromMime(ctype) ?? kindFromExt(ext)
              if (kind !== 'other') {
                items.push(
                  makeItem({
                    url,
                    kind,
                    title: trimTitle(filenameFromUrl(url)),
                    ext: ext || guessExtFromMime(ctype),
                    size: page.body.length,
                    contentType: ctype,
                    site,
                    engine: 'http',
                    source: 'direct',
                    headers: headersFor(url)
                  })
                )
              }
            }
          }

          // 两段式嗅探：页面源码里已经拿到音视频时直接返回；只有“脚本加载/播放器后才有地址”的站点
          // 或静态源码什么都没找到时才开无头浏览器，避免每个普通网页都固定等 5 秒。
          const dynamicPage = /douyin\.com|iesdouyin\.com|kuaishou\.com|xiaohongshu\.com|xhslink\.com|tiktok\.com|twitter\.com|x\.com|instagram\.com|weibo\.com|douyu\.com|huya\.com/i.test(url)
          const staticMedia = items.filter(
            (item) => (item.kind === 'video' || item.kind === 'audio') && item.source !== 'sniff'
          )
          if (ctx.deepSniff && !specialized && (staticMedia.length === 0 || dynamicPage)) {
            notify('深度嗅探页面请求')
            try {
              const sniff = await sniffPage(url, { waitMs: 1800, timeoutMs: 30000, signal: ctx.signal })
              if (sniff.pageTitle && !pageTitle) pageTitle = sniff.pageTitle
              const sniffItems = itemsFromSniff(sniff, url, pageTitle)
              if (/douyu\.com|huya\.com|kuaishou\.com|xiaohongshu\.com\/livestream/i.test(url)) {
                for (const item of sniffItems) {
                  if (item.kind === 'video' || item.kind === 'audio') item.live = true
                }
              }
              items.push(...sniffItems)
              if (sniff.warnings.length) warning.push(...sniff.warnings)
            } catch (err) {
              warning.push('深度嗅探失败: ' + (err as Error).message)
            }
          }
        }
      }

      const mediaCount = items.filter((i) => i.kind === 'video' || i.kind === 'audio').length
      const directFile = items.some((i) => i.source === 'direct' && i.engine === 'http')
      const shouldProbeYtdlp = ctx.useYtdlp && !specialized && (isKnownSite(url) || (!directFile && mediaCount === 0))
      if (shouldProbeYtdlp) {
        if (/youtube\.com|youtu\.be/i.test(url) && !denoStatus().installed) {
          notify('准备 YouTube 解析组件')
          try {
            await ensureDenoRuntime()
          } catch (err) {
            warning.push('YouTube 组件下载失败：' + (err as Error).message + '（可在 设置 → 解析内核 里重试）')
          }
        }
        notify('尝试站点解析引擎')
        try {
          const cookiesFile = await exportCookiesFor(url)
          const info = await ytdlpProbe(url, cookiesFile ?? undefined, 40000, ctx.signal)
          if (info) {
            const ytItems = itemsFromYtdlp(info, url, pageTitle)
            items.push(...ytItems)
            if (!ytItems.length) warning.push('站点解析未返回可下载格式')
          } else {
            warning.push('站点解析引擎不支持该链接')
          }
        } catch (err) {
          warning.push('站点解析失败: ' + (err as Error).message)
        }
      }

      // B 站字幕不在页面 HTML 里，要单独问播放器接口；字幕是单独文件，不影响视频/音频条目
      if (/bilibili\.com\/video\//i.test(url)) {
        notify('读取 B 站字幕')
        try {
          items.push(...(await bilibiliSubtitleItems(url, ctx.signal)))
        } catch (err) {
          if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
          const message = (err as Error).message || ''
          // 没登录 / 没字幕都属于正常情况，不打扰用户
          if (!/登录|权限|字幕/.test(message)) warning.push('B站字幕读取失败：' + message)
        }
        if (ctx.bilibiliDanmaku) {
          try {
            items.push(...(await bilibiliDanmakuItems(url, ctx.signal)))
          } catch (err) {
            if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
            warning.push('B站弹幕读取失败：' + (err as Error).message)
          }
        }
        try {
          const cid = await bilibiliCid(url, ctx.signal)
          if (cid) {
            for (const item of items) {
              if (item.kind === 'video') item.bilibili = { cid, url }
            }
          }
        } catch {
          /* 烧录弹幕是可选能力，取不到 cid 不影响普通下载 */
        }
      }

      // 页面里发现的 HLS 链接补充清晰度
      let enriched = 0
      for (const item of items) {
        if (enriched >= 3) break
        if (item.engine === 'hls' && !item.variants?.length && item.source !== 'direct') {
          try {
            const better = await buildHlsItem(item.url, warning, ctx.signal)
            if (better?.variants?.length) {
              item.variants = better.variants
              item.selectedVariantId = better.selectedVariantId
              item.duration = item.duration || better.duration
              enriched++
            }
          } catch {
            /* ignore */
          }
        }
      }

      ensureAlive(ctx.signal)
      if (/douyu\.com|huya\.com|kuaishou\.com|xiaohongshu\.com\/livestream/i.test(url)) {
        const liveItems = items.filter((item) => item.live && (item.kind === 'video' || item.kind === 'audio'))
        if (liveItems.length) {
          items.length = 0
          items.push(...liveItems)
        }
      }
      // 音视频分离的站点：额外给一条「含音轨」条目（原视频/音频条目保留）
      try {
        items.push(...pairSniffedTracks(items, url))
      } catch {
        /* 配对只是锦上添花，失败不影响已有结果 */
      }
      const merged = dedupe(items)
      if (ACADEMIC_HOST.test(url) && !merged.some((item) => item.ext === 'pdf')) {
        warning.push('未找到论文 PDF：订阅内容请先用「内置浏览器登录」再解析；知网 CAJ 需 CAJViewer 打开')
      }
      try {
        const pluginItems = await runPluginsForUrl(url, warning)
        if (pluginItems.length) merged.push(...pluginItems)
      } catch (err) {
        warning.push('插件执行失败：' + (err as Error).message)
      }
      // 插件结果也要参与去重与排序，并与网页/站点解析结果保持同一展示规则
      const finalItems = dedupe(merged)
      finalItems.sort(sortItems)
      if (/douyin\.com|iesdouyin\.com/i.test(url) && !finalItems.some((item) => item.kind === 'video')) {
        warning.push('抖音可能要求登录或验证码：请先在应用内用「登录」打开抖音完成验证，再解析或使用官方抖音技能')
      }
      if (!finalItems.length) warning.push('未找到可下载资源（可能需要登录，或内容为受保护资源）')
      return { url, originalUrl, pageTitle, items: finalItems, warnings: warning, elapsed: Date.now() - started }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || ctx.signal?.aborted) throw err
      warning.push('解析失败: ' + (err as Error).message)
      return { url, originalUrl, pageTitle, items: dedupe(items), warnings: warning, elapsed: Date.now() - started }
    }
  }

  const workers = new Array(workerCount).fill(0).map(async () => {
    while (queue.length) {
      const raw = queue.shift()
      if (raw === undefined) break
      const result = await runOne(raw)
      results.push(result)
      try {
        ctx.onResult?.(result)
      } catch {
        /* 回调失败不影响解析 */
      }
    }
  })
  await Promise.all(workers)
  const byUrl = new Map<string, AnalyzeResult>()
  for (const result of results) {
    byUrl.set(result.url, result)
    if (result.originalUrl) byUrl.set(result.originalUrl, result)
  }
  // 无效链接的结果以原始文本为 key（normalizeUrl 返回空串），这里回退到原始输入，
  // 否则「已跳过：不是有效链接」的提示会被 filter 丢掉
  return urls
    .map((u) => byUrl.get(normalizeUrl(u)) ?? byUrl.get(u.trim()))
    .filter((v): v is AnalyzeResult => !!v)
}

function isHlsExt(url: string): boolean {
  return /\.m3u8?(\?|#|$)/i.test(url)
}
function isDashExt(url: string): boolean {
  return /\.mpd(\?|#|$)/i.test(url)
}

interface ItemSeed {
  url: string
  kind: Kind
  title: string
  ext: string
  size?: number
  contentType?: string
  width?: number
  height?: number
  duration?: number
  site?: string
  author?: string
  pageUrl?: string
  headers?: Record<string, string>
  engine: ResourceItem['engine']
  variants?: Variant[]
  selectedVariantId?: string
  encrypted?: boolean
  source: ResourceItem['source']
  note?: string
  thumbnail?: string
  downloadable?: boolean
  baidu?: ResourceItem['baidu']
  netdisk?: ResourceItem['netdisk']
  live?: boolean
  /** engine=merge 时配套的音轨直链 */
  audioUrl?: string
  torrent?: ResourceItem['torrent']
}

function makeItem(seed: ItemSeed): ResourceItem {
  return {
    id: makeId(),
    url: seed.url,
    kind: seed.kind,
    title: seed.title || filenameFromUrl(seed.url),
    ext: (seed.ext || 'bin').toLowerCase(),
    size: seed.size,
    contentType: seed.contentType,
    width: seed.width,
    height: seed.height,
    duration: seed.duration,
    site: seed.site || siteOf(seed.url),
    author: seed.author,
    pageUrl: seed.pageUrl,
    headers: seed.headers,
    engine: seed.engine,
    variants: seed.variants,
    selectedVariantId: seed.selectedVariantId,
    encrypted: seed.encrypted,
    source: seed.source,
    downloadable: seed.downloadable !== false,
    note: seed.note,
    thumbnail: seed.thumbnail,
    baidu: seed.baidu,
    netdisk: seed.netdisk,
    live: seed.live,
    audioUrl: seed.audioUrl,
    torrent: seed.torrent
  }
}

async function buildBilibiliLiveItems(url: string, warnings: string[], quality?: string, signal?: AbortSignal): Promise<ResourceItem[]> {
  ensureAlive(signal)
  const roomId = /live\.bilibili\.com\/(\d+)/i.exec(url)?.[1]
  if (!roomId) throw new Error('无法识别直播间号')
  let title = 'B站直播 ' + roomId
  try {
    const info = await requestBuffer('https://api.live.bilibili.com/room/v1/Room/get_info?room_id=' + roomId, {
      timeoutMs: 15000,
      maxBytes: 1024 * 1024,
      headers: { Referer: url },
      signal
    })
    const data = JSON.parse(info.body.toString('utf8')) as { data?: { title?: string } }
    if (data?.data?.title) title = data.data.title
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err
    /* ignore */
  }
  ensureAlive(signal)
  const response = await requestBuffer(
    'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=' + roomId +
      '&protocol=0,1&format=0,1,2&codec=0,1&qn=' + encodeURIComponent(quality || '10000') + '&platform=web&ptype=8',
    { timeoutMs: 20000, maxBytes: 4 * 1024 * 1024, headers: { Referer: url }, signal }
  )
  if (response.status !== 200) throw new Error('HTTP ' + response.status)
  const payload = JSON.parse(response.body.toString('utf8')) as {
    code?: number
    data?: {
      playurl_info?: {
        playurl?: {
          stream?: Array<{
            protocol_name?: string
            format?: Array<{
              format_name?: string
              codec?: Array<{ codec_name?: string; base_url?: string; url_info?: Array<{ host?: string; extra?: string }> }>
            }>
          }>
        }
      }
    }
  }
  const streams = payload?.data?.playurl_info?.playurl?.stream ?? []
  const found: Array<{ url: string; label: string; hls: boolean }> = []
  for (const stream of streams) {
    const protocol = String(stream.protocol_name || '')
    for (const format of stream.format ?? []) {
      for (const codec of format.codec ?? []) {
        for (const info of codec.url_info ?? []) {
          if (!info?.host || !codec.base_url) continue
          const target = info.host + codec.base_url + (info.extra || '')
          const hls = /hls|m3u8/i.test(protocol) || /\.m3u8/i.test(target)
          found.push({
            url: target,
            label: (format.format_name || (hls ? 'HLS' : 'FLV')) + (codec.codec_name ? ' · ' + codec.codec_name : ''),
            hls
          })
        }
      }
    }
  }
  if (!found.length) throw new Error('没有拿到直播流地址（可能未开播）')
  const unique = new Map<string, { url: string; label: string; hls: boolean }>()
  for (const stream of found) if (!unique.has(stream.url)) unique.set(stream.url, stream)
  const items: ResourceItem[] = []
  // 只保留 FLV 线路：HLS 直播是滑动播放列表，引擎只会拉一次分片，无法持续录制
  const recordable = [...unique.values()].filter((stream) => !stream.hls)
  const lines = recordable.length ? recordable : [...unique.values()].slice(0, 1)
  let index = 0
  for (const stream of lines) {
    index++
    items.push(
      makeItem({
        url: stream.url,
        kind: 'video',
        title: trimTitle(title + ' · 直播线路 ' + index + ' · ' + stream.label),
        live: true,
        ext: stream.hls ? 'mp4' : 'flv',
        engine: stream.hls ? 'hls' : 'http',
        source: 'page',
        pageUrl: url,
        headers: { Referer: url },
        note: 'B站直播 · 持续录制，点停止结束'
      })
    )
  }
  warnings.push('直播流会持续录制，点任务「停止」结束')
  return items
}

async function buildDouyuLiveItems(url: string, warnings: string[], quality?: string): Promise<ResourceItem[]> {
  const rid = parseDouyuRoomId(url)
  if (!rid) throw new Error('无法识别斗鱼房间号')
  let title = '斗鱼直播 ' + rid
  let nickname = ''
  try {
    const info = await douyuRoomInfo(rid)
    if (info.title) title = info.title
    nickname = info.nickname || ''
    if (!info.live) throw new Error('主播当前未开播')
  } catch (err) {
    // 未开播是明确结论，直接抛；状态接口偶发失败则继续尝试取流（取流会给出更准确的错误）
    if (/未开播/.test((err as Error).message)) throw err
  }
  const stream = await douyuStream(rid, quality)
  const name = [nickname, title].filter(Boolean).join(' · ')
  warnings.push('直播流会持续录制，点任务「停止」结束')
  return [
    makeItem({
      url: stream.url,
      kind: 'video',
      title: trimTitle(name + ' · 斗鱼直播'),
      live: true,
      ext: 'flv',
      engine: 'http',
      source: 'page',
      pageUrl: url,
      headers: { Referer: url, Origin: 'https://www.douyu.com' },
      note: '斗鱼直播 · 持续录制，点停止结束'
    })
  ]
}

async function buildKuaishouLiveItems(url: string, warnings: string[], signal?: AbortSignal): Promise<ResourceItem[]> {
  ensureAlive(signal)
  const principal = /\/u\/([^/?#]+)/i.exec(url)?.[1]
  if (!principal) throw new Error('无法识别快手主播 ID')
  const response = await requestBuffer('https://live.kuaishou.com/live_api/liveroom/livedetail?principalId=' + principal, {
    timeoutMs: 20000,
    maxBytes: 2 * 1024 * 1024,
    headers: { Referer: url },
    signal
  })
  const payload = JSON.parse(response.body.toString('utf8')) as {
    data?: {
      author?: { living?: boolean; name?: string }
      liveStream?: { caption?: string; playUrls?: unknown }
    }
  }
  const data = payload?.data
  if (!data?.author?.living) throw new Error('主播当前未开播')
  const title = data.author.name || data.liveStream?.caption || '快手直播'
  const found = new Set<string>()
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (/^https?:\/\//i.test(value) && /\.(m3u8|flv)(\?|$)/i.test(value)) found.add(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>)) walk(item)
    }
  }
  walk(data.liveStream?.playUrls)
  if (!found.size) throw new Error('接口没有返回直播流地址')
  const items: ResourceItem[] = []
  let index = 0
  for (const streamUrl of found) {
    index++
    const isHls = /\.m3u8/i.test(streamUrl)
    items.push(
      makeItem({
        url: streamUrl,
        kind: 'video',
        title: trimTitle(title + ' · 快手直播线路 ' + index),
        live: true,
        ext: isHls ? 'mp4' : 'flv',
        engine: isHls ? 'hls' : 'http',
        source: 'page',
        pageUrl: url,
        headers: { Referer: url },
        note: '快手直播 · 持续录制，点停止结束'
      })
    )
    if (index >= 8) break
  }
  warnings.push('直播流会持续录制，点任务「停止」结束')
  return items
}

/**
 * 抖音分享页专用解析：页面里的 _ROUTER_DATA 通常提供「带音轨」的成片地址，
 * 比深度嗅探抓到的 DASH 分离流（视频无音轨、清晰度低）更适合直接下载。
 */
async function buildDouyinShareItems(url: string, warnings: string[], signal?: AbortSignal): Promise<ResourceItem[]> {
  ensureAlive(signal)
  const response = await requestBuffer(url, {
    timeoutMs: 20000,
    maxBytes: 10 * 1024 * 1024,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      Referer: 'https://www.douyin.com/',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    },
    signal
  })
  const html = response.body.toString('utf8')
  const match = /window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*<\/script>/.exec(html)
  if (!match) return []
  let data: unknown
  try {
    data = JSON.parse(match[1])
  } catch {
    return []
  }

  const findItem = (node: unknown): Record<string, unknown> | null => {
    if (!node || typeof node !== 'object') return null
    const record = node as Record<string, unknown>
    if (Array.isArray(record.item_list) && record.item_list.length) {
      return (record.item_list[0] as Record<string, unknown>) ?? null
    }
    for (const key of Object.keys(record)) {
      const found = findItem(record[key])
      if (found) return found
    }
    return null
  }
  const item = findItem(data)
  const video = (item?.video ?? null) as Record<string, unknown> | null
  if (!item || !video) return []

  const pickUrl = (addr: unknown): string => {
    const list = (addr as { url_list?: string[] } | null)?.url_list
    if (!Array.isArray(list) || !list.length) return ''
    return String(list[0]).replace('/playwm/', '/play/').replace('playwm', 'play')
  }

  const dedupeUrl = new Set<string>()
  const variants: Variant[] = []
  const bitRates = Array.isArray(video.bit_rate) ? (video.bit_rate as Record<string, unknown>[]) : []
  for (const entry of bitRates) {
    const target = pickUrl(entry.play_addr)
    if (!target || dedupeUrl.has(target)) continue
    dedupeUrl.add(target)
    const addr = entry.play_addr as { width?: number; height?: number } | undefined
    variants.push({
      id: 'dy-' + String(entry.gear_name || entry.bit_rate || variants.length),
      label: String(entry.gear_name || (addr?.height ? addr.height + 'P' : '线路 ' + (variants.length + 1))),
      url: target,
      ext: 'mp4',
      height: addr?.height,
      width: addr?.width,
      bandwidth: typeof entry.bit_rate === 'number' ? entry.bit_rate : undefined
    })
  }
  const main = pickUrl(video.play_addr)
  if (!main && !variants.length) return []
  if (main && !dedupeUrl.has(main)) {
    const addr = video.play_addr as { width?: number; height?: number } | undefined
    variants.unshift({
      id: 'dy-main',
      label: addr?.height ? addr.height + 'P · 原片' : '原片',
      url: main,
      ext: 'mp4',
      height: addr?.height,
      width: addr?.width
    })
  }
  variants.sort((a, b) => (b.height ?? 0) - (a.height ?? 0))

  const cover = pickUrl(video.cover) || pickUrl(video.origin_cover) || pickUrl(video.dynamic_cover)
  const durationSec = typeof video.duration === 'number' ? video.duration / 1000 : undefined
  const title = trimTitle(String(item.desc || pageTitleOf(html) || '抖音视频'))
  if (!variants.length) {
    warnings.push('抖音分享页没有返回可用地址')
    return []
  }
  const result: ResourceItem[] = [
    makeItem({
      url: variants[0].url,
      kind: 'video',
      title,
      ext: 'mp4',
      duration: durationSec,
      engine: 'http',
      variants,
      selectedVariantId: variants[0].id,
      source: 'page',
      pageUrl: url,
      thumbnail: cover || undefined,
      headers: { Referer: 'https://www.douyin.com/' },
      note: '抖音 · 带音轨成片'
    })
  ]

  // 视频之外再附一份音频（背景音乐/原声），方便单独提取
  const music = (item.music ?? null) as Record<string, unknown> | null
  const musicUrl = pickUrl(music?.play_url)
  if (musicUrl) {
    const musicTitle = String(music?.title || title + ' · 音频')
    result.push(
      makeItem({
        url: musicUrl,
        kind: 'audio',
        title: trimTitle(musicTitle),
        ext: extOf(musicUrl) || 'mp3',
        duration: typeof music?.duration === 'number' ? music.duration : undefined,
        engine: 'http',
        source: 'page',
        pageUrl: url,
        thumbnail: cover || undefined,
        headers: { Referer: 'https://www.douyin.com/' },
        note: '抖音 · 音频'
      })
    )
  }
  return result
}

function pageTitleOf(html: string): string {
  const match = /<title[^>]*>([^<]*)<\/title>/i.exec(html)
  return match ? match[1].replace(/&amp;/g, '&').trim() : ''
}

async function buildDouyinLiveItems(url: string, warnings: string[], quality?: string, signal?: AbortSignal): Promise<ResourceItem[]> {
  ensureAlive(signal)
  const response = await requestBuffer(url, {
    headers: headersFor(url),
    timeoutMs: 30000,
    maxBytes: 12 * 1024 * 1024,
    signal
  })
  if (response.status !== 200) throw new Error('HTTP ' + response.status)
  const html = response.body
    .toString('utf8')
    .replace(/\\u0026/g, '&')
    .replace(/\\"/g, '"')
    .replace(/\\\//g, '/')
  const titleMatch = /<title>([^<]*)<\/title>/i.exec(html)
  const title = trimTitle((titleMatch?.[1] || '抖音直播').replace(/&amp;/g, '&'))
  const found = new Set<string>()
  if (quality) {
    const block = /"flv_pull_url"\s*:\s*\{([^}]*)\}/.exec(html)?.[1]
    if (block) {
      const entry = new RegExp('"' + quality.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"\\s*:\\s*"([^"]+)"').exec(block)
      if (entry) found.add(entry[1].replace(/^http:\/\//i, 'https://'))
    }
    if (!found.size) {
      const entry = new RegExp('"' + quality.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"\\s*:\\s*"([^"]+\\.flv[^"]*)"').exec(html)
      if (entry) found.add(entry[1].replace(/^http:\/\//i, 'https://'))
    }
  }
  if (!found.size) {
    const pattern = /(https?:\/\/[^"'\\\s]+?\.(?:flv|m3u8)(?:\?[^"'\\\s]*)?)/gi
    let match: RegExpExecArray | null
    while ((match = pattern.exec(html))) {
      const candidate = match[1].replace(/^http:\/\//i, 'https://')
      if (/\/obj\/|bytetos|douyinstatic/i.test(candidate)) continue
      found.add(candidate)
      if (found.size >= 6) break
    }
  }
  if (!found.size) throw new Error('页面中没有找到直播流地址（可能需要登录或主播未开播）')
  const items: ResourceItem[] = []
  // 优先 FLV（可持续录制）；只有 m3u8 时才退而求其次
  const allLines = [...found]
  const flvLines = allLines.filter((streamUrl) => !/\.m3u8/i.test(streamUrl))
  const lines = flvLines.length ? flvLines : allLines.slice(0, 1)
  let index = 0
  for (const streamUrl of lines) {
    index++
    const isHls = /\.m3u8/i.test(streamUrl)
    items.push(
      makeItem({
        url: streamUrl,
        kind: 'video',
        title: trimTitle(title + ' · 直播线路 ' + index),
        live: true,
        ext: isHls ? 'mp4' : 'flv',
        engine: isHls ? 'hls' : 'http',
        source: 'page',
        pageUrl: url,
        headers: { Referer: url, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' },
        note: '抖音直播 · 持续录制，点停止结束'
      })
    )
  }
  warnings.push('直播流会持续录制，点任务「停止」结束')
  return items
}

async function buildHlsItem(url: string, warnings: string[], signal?: AbortSignal): Promise<ResourceItem | null> {
  try {
    ensureAlive(signal)
    const res = await getText(url, { headers: headersFor(url), timeoutMs: 25000, signal })
    if (res.status >= 400) throw new Error('HTTP ' + res.status)
    const parsed = parseM3u8(res.text, url)
    if (parsed.type === 'master') {
      // 分离音轨：主清单用 EXT-X-MEDIA 指向单独的音频播放列表，视频流本身没有声音
      const audioFor = (group?: string): string | undefined => {
        if (!group) return undefined
        const list = parsed.renditions.filter((item) => item.type === 'AUDIO' && item.groupId === group && item.uri)
        return (list.find((item) => item.isDefault) ?? list[0])?.uri
      }
      const variants: Variant[] = parsed.variants.map((v, i) => ({
        id: 'hls-' + i,
        label: variantLabel(v),
        url: v.url,
        height: v.height,
        bandwidth: v.bandwidth,
        ext: 'mp4',
        audioUrl: audioFor(v.audioGroup)
      }))
      let duration = 0
      try {
        const mediaRes = await getText(parsed.variants[0].url, { headers: headersFor(parsed.variants[0].url), timeoutMs: 20000, signal })
        const media = parseM3u8(mediaRes.text, parsed.variants[0].url)
        if (media.type === 'media') duration = media.media.totalDuration
      } catch {
        /* ignore */
      }
      return makeItem({
        url,
        kind: 'video',
        title: filenameFromUrl(url),
        ext: 'mp4',
        duration,
        engine: 'hls',
        variants,
        selectedVariantId: variants[0]?.id,
        source: 'page',
        headers: headersFor(url),
        note:
          'HLS' +
          (parsed.variants[0]?.height ? ' · ' + parsed.variants[0].height + 'p' : '') +
          (variants.some((v) => v.audioUrl) ? ' · 含分离音轨（下载时自动合并）' : '')
      })
    }
    const media = parsed.media
    return makeItem({
      url,
      kind: 'video',
      title: filenameFromUrl(url),
      ext: 'mp4',
      duration: media.totalDuration,
      engine: 'hls',
      encrypted: media.encrypted,
      source: 'page',
      headers: headersFor(url),
      note: 'HLS' + (media.encrypted ? ' · AES-128 加密' : '')
    })
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err
    warnings.push('HLS 解析失败: ' + (err as Error).message)
    return null
  }
}

async function buildDashItems(url: string, warnings: string[], signal?: AbortSignal): Promise<ResourceItem[]> {
  try {
    ensureAlive(signal)
    const res = await getText(url, { headers: headersFor(url), timeoutMs: 25000, signal })
    if (res.status >= 400) throw new Error('HTTP ' + res.status)
    const manifest = parseMpd(res.text, url)
    for (const w of manifest.warnings) warnings.push(w)
    const out: ResourceItem[] = []
    if (manifest.video.length) {
      const variants: Variant[] = manifest.video.map((rep, i) => ({
        id: 'dash-v' + i,
        label: rep.height ? rep.height + 'p' : Math.round(rep.bandwidth / 1000) + ' kbps',
        url,
        height: rep.height,
        bandwidth: rep.bandwidth,
        ext: 'mp4',
        formatId: 'dash:' + i + ':0'
      }))
      out.push(
        makeItem({
          url,
          kind: 'video',
          title: filenameFromUrl(url),
          ext: 'mp4',
          duration: manifest.duration,
          engine: 'dash',
          variants,
          selectedVariantId: variants[0]?.id,
          source: 'page',
          headers: headersFor(url),
          note: 'DASH'
        })
      )
    } else if (manifest.audio.length) {
      out.push(
        makeItem({
          url,
          kind: 'audio',
          title: filenameFromUrl(url),
          ext: 'm4a',
          duration: manifest.duration,
          engine: 'dash',
          source: 'page',
          headers: headersFor(url),
          note: 'DASH 音频'
        })
      )
    }
    return out
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || signal?.aborted) throw err
    warnings.push('DASH 解析失败: ' + (err as Error).message)
    return []
  }
}

export function extractFromHtml(html: string, pageUrl: string): ResourceItem[] {
  const urls = new Set<string>()
  const push = (raw: string | null | undefined) => {
    if (!raw) return
    const value = raw.trim()
    if (!value || value.startsWith('data:') || value.startsWith('javascript:') || value.startsWith('blob:') || value.startsWith('#')) return
    try {
      urls.add(new URL(value, pageUrl).href)
    } catch {
      /* ignore */
    }
  }
  // 很多站点把播放地址塞在 JS/JSON 里，斜杠会被转义成 `\/` 或 `\u002F`，
  // 只扫原始 HTML 会漏掉这些地址，这里额外扫一份「反转义」副本。
  const unescaped = html.replace(/\\\//g, '/').replace(/\\u002[fF]/g, '/')
  const haystacks = unescaped === html ? [html] : [html, unescaped]

  for (const text of haystacks) {
    for (const m of text.matchAll(/<img[^>]+(?:src|data-src|data-original|data-url|data-lazy-src|data-original-src)\s*=\s*["']([^"']+)["']/gi)) push(m[1])
    for (const m of text.matchAll(/(?:srcset|data-srcset)\s*=\s*["']([^"']+)["']/gi)) {
      for (const part of m[1].split(',')) push(part.trim().split(/\s+/)[0])
    }
    for (const m of text.matchAll(/<(?:video|audio|source|track)[^>]+src\s*=\s*["']([^"']+)["']/gi)) push(m[1])
    for (const m of text.matchAll(/<(?:video|audio)[^>]+(?:data-src|data-video-src|data-play-url|data-file)\s*=\s*["']([^"']+)["']/gi)) push(m[1])
    for (const m of text.matchAll(/<script[^>]+src\s*=\s*["']([^"']+)["']/gi)) push(m[1])
    for (const m of text.matchAll(/<video[^>]+poster\s*=\s*["']([^"']+)["']/gi)) push(m[1])
    for (const m of text.matchAll(/<(?:object|embed|iframe)[^>]+(?:data|src)\s*=\s*["']([^"']+)["']/gi)) push(m[1])
    for (const m of text.matchAll(/<a[^>]+href\s*=\s*["']([^"']+)["']/gi)) push(m[1])
    for (const m of text.matchAll(/<link[^>]+href\s*=\s*["']([^"']+)["']/gi)) push(m[1])
    for (const m of text.matchAll(
      /<meta[^>]+(?:property|name|itemprop)\s*=\s*["'](?:og:video|og:video:url|og:video:secure_url|og:audio|og:image|twitter:image|twitter:player:stream|contentUrl|thumbnailUrl)["'][^>]*content\s*=\s*["']([^"']+)["']/gi
    ))
      push(m[1])
    // 播放器配置：jwplayer/video.js/dplayer 常见的 file/src/url 字段
    for (const m of text.matchAll(
      /(?:file|src|url|videoUrl|video_url|playUrl|play_url|streamUrl|stream_url|hlsUrl|hls_url|dashUrl|m3u8Url|mp4Url)\s*[:=]\s*["']([^"']+\.(?:m3u8|mpd|mp4|m4v|mkv|mov|webm|flv|mp3|m4a|aac|flac|wav|ogg|opus)(?:[?#][^"']*)?)["']/gi
    ))
      push(m[1])
    const rawRe =
      /https?:\/\/[^\s"'<>\\)]+?\.(?:mp4|m4v|mkv|webm|mov|flv|m3u8|mpd|mp3|m4a|aac|flac|wav|ogg|opus|jpg|jpeg|png|gif|webp|avif|pdf|zip|rar|7z|apk|srt|ass|vtt|js|mjs|css|json|html)(?:\?[^\s"'<>\\)]*)?/gi
    for (const m of text.matchAll(rawRe)) push(m[0])
  }

  const items: ResourceItem[] = []
  for (const pdfUrl of extractPdfLinks(html, pageUrl)) {
    items.push(
      makeItem({
        url: pdfUrl,
        kind: 'document',
        title: trimTitle(filenameFromUrl(pdfUrl) || '论文 / PDF'),
        ext: 'pdf',
        engine: 'http',
        source: 'page',
        pageUrl,
        headers: { Referer: pageUrl },
        note: 'PDF'
      })
    )
  }
  for (const url of urls) {
    if (!/^https?:/i.test(url)) continue
    const ext = extOf(url)
    if (!ext || !DOWNLOADABLE_EXT.has(ext)) continue
    if (ext === 'm4s' || ext === 'ts') continue
    const kind = kindFromExt(ext)
    if (kind === 'other') continue
    // 页面解析只收「用户看得见的内容」：脚本/样式/JSON 等页面自身资源是噪音，
    // 一页几十上百个 .js/.css 会把真正的视频、音频、图片淹没（需要时用嗅探或直链）。
    if (kind === 'code') continue
    items.push(
      makeItem({
        url,
        kind,
        title: trimTitle(filenameFromUrl(url)),
        ext: ext === 'm3u8' || ext === 'mpd' ? 'mp4' : ext,
        engine: ext === 'm3u8' ? 'hls' : ext === 'mpd' ? 'dash' : 'http',
        source: 'page',
        pageUrl,
        headers: { Referer: pageUrl },
        site: siteOf(url),
        note: ext === 'm3u8' ? 'HLS' : ext === 'mpd' ? 'DASH' : undefined
      })
    )
  }
  return items
}

function itemsFromSniff(
  sniff: {
    captures: Array<{
      url: string
      contentType: string
      size?: number
      headers?: Record<string, string>
      filename?: string
    }>
    domUrls: string[]
    pageTitle: string
  },
  pageUrl: string,
  pageTitle: string
): ResourceItem[] {
  const items: ResourceItem[] = []
  const title = pageTitle || sniff.pageTitle || siteOf(pageUrl)
  // 页面自己发出的 Referer/Origin/UA 优先，缺失时补页面地址，避免盗链 CDN 直接 403
  const mergeHeaders = (extra?: Record<string, string>): Record<string, string> => {
    const merged: Record<string, string> = { Referer: pageUrl }
    for (const [key, value] of Object.entries(extra ?? {})) {
      if (value) merged[key] = value
    }
    return merged
  }
  const push = (url: string, contentType: string, size?: number, headers?: Record<string, string>, filename?: string) => {
    if (!/^https?:/i.test(url)) return
    const ext = extOf(url)
    if (ext === 'm4s') return
    const displayName = (filename || '').trim() || filenameFromUrl(url) || title
    if (ext === 'm3u8') {
      items.push(makeItem({ url, kind: 'video', title: trimTitle(displayName), ext: 'mp4', engine: 'hls', source: 'sniff', pageUrl, headers: mergeHeaders(headers), note: 'HLS' }))
      return
    }
    if (ext === 'mpd') {
      items.push(makeItem({ url, kind: 'video', title: trimTitle(displayName), ext: 'mp4', engine: 'dash', source: 'sniff', pageUrl, headers: mergeHeaders(headers), note: 'DASH' }))
      return
    }
    const extKind = DOWNLOADABLE_EXT.has(ext) ? kindFromExt(ext) : null
    const mimeKind = kindFromMime(contentType)
    const kind = extKind && extKind !== 'other' ? extKind : mimeKind
    if (!kind || kind === 'other') return
    if (!ext && kind !== 'video' && kind !== 'audio' && kind !== 'code') return
    items.push(
      makeItem({
        url,
        kind,
        title: trimTitle(displayName),
        ext: ext || guessExtFromMime(contentType),
        contentType,
        size,
        engine: 'http',
        source: 'sniff',
        pageUrl,
        headers: mergeHeaders(headers)
      })
    )
  }
  for (const cap of sniff.captures) push(cap.url, cap.contentType, cap.size, cap.headers, cap.filename)
  for (const url of sniff.domUrls) push(url, '')
  return items
}

function itemsFromYtdlp(info: YtdlpInfo, pageUrl: string, fallbackTitle: string): ResourceItem[] {
  if (info._type === 'playlist' && Array.isArray(info.entries) && info.entries.length) {
    return info.entries.slice(0, 100).map((entry) => ytdlpItem(entry, pageUrl, fallbackTitle))
  }
  return [ytdlpItem(info, pageUrl, fallbackTitle), ...ytdlpSubtitleItems(info, pageUrl, fallbackTitle)]
}

/** 站点引擎返回的字幕列表：只挑能直接当字幕用的格式，最多 6 条，优先中/英 */
function ytdlpSubtitleItems(info: YtdlpInfo, pageUrl: string, fallbackTitle: string): ResourceItem[] {
  const usable = ['vtt', 'srt', 'json', 'ass', 'ssa']
  const rankExt = (ext: string): number => {
    const index = usable.indexOf(ext)
    return index < 0 ? 99 : index
  }
  const langRank = (lang: string): number => {
    const value = lang.toLowerCase()
    if (/^zh(-|_)?(hans|cn|sg)?$/i.test(value) || value === 'zh') return 0
    if (/^zh/.test(value)) return 1
    if (/^en/.test(value)) return 2
    return 3
  }
  const picked: Array<{ lang: string; label: string; url: string; ext: string }> = []
  const collect = (source: Record<string, YtdlpSubtitle[]> | undefined, label: string) => {
    for (const [lang, list] of Object.entries(source ?? {})) {
      const candidates = (list ?? [])
        .filter((entry) => entry?.url)
        .map((entry) => ({ ...entry, ext: String(entry.ext ?? extOf(String(entry.url)) ?? '').toLowerCase() }))
        .filter((entry) => usable.includes(entry.ext))
        .sort((a, b) => rankExt(a.ext) - rankExt(b.ext))
      const best = candidates[0]
      if (!best?.url) continue
      if (picked.some((entry) => entry.lang === lang && entry.label === label)) continue
      picked.push({ lang, label, url: String(best.url), ext: best.ext })
    }
  }
  collect(info.subtitles, '字幕')
  collect(info.automatic_captions, '自动字幕')

  return picked
    .sort(
      (a, b) =>
        langRank(a.lang) - langRank(b.lang) ||
        (a.label === '字幕' ? 0 : 1) - (b.label === '字幕' ? 0 : 1)
    )
    .slice(0, 6)
    .map((entry) =>
      makeItem({
        url: entry.url,
        kind: 'subtitle',
        title: trimTitle((info.title || fallbackTitle || '字幕') + ' · ' + entry.label + ' ' + entry.lang),
        ext: entry.ext,
        engine: 'http',
        source: 'ytdlp',
        pageUrl,
        headers: { Referer: pageUrl },
        note: entry.label + ' · ' + entry.lang + (entry.ext === 'json' ? ' · 下载后自动转 SRT' : '')
      })
    )
}

function ytdlpItem(info: YtdlpInfo, pageUrl: string, fallbackTitle: string): ResourceItem {
  const formats = (info.formats ?? []).filter((f) => (f.vcodec && f.vcodec !== 'none') || (f.acodec && f.acodec !== 'none'))
  const videoFormats = formats.filter((f) => f.vcodec && f.vcodec !== 'none' && f.height)
  const byHeight = new Map<number, YtdlpFormat>()
  for (const f of videoFormats) {
    const height = f.height as number
    const current = byHeight.get(height)
    if (!current || (f.tbr ?? 0) > (current.tbr ?? 0)) byHeight.set(height, f)
  }
  const variants: Variant[] = []
  for (const [height, f] of [...byHeight.entries()].sort((a, b) => b[0] - a[0])) {
    const needsAudio = !f.acodec || f.acodec === 'none'
    variants.push({
      id: 'yt-' + f.format_id,
      label: height + 'p',
      url: info.webpage_url || pageUrl,
      height,
      bandwidth: Math.round((f.tbr ?? 0) * 1000),
      ext: 'mp4',
      formatId: needsAudio ? f.format_id + '+bestaudio' : f.format_id
    })
  }
  if (!variants.length && formats.length) {
    // 直播流通常没有 height（flv/hls），优先 flv 线路，避免 yt-dlp 的 fmp4 安全检查
    const score = (f: YtdlpFormat) => {
      const ext = (f.ext || '').toLowerCase()
      if (ext === 'flv') return 0
      if (ext === 'mp4') return 1
      if (ext === 'm3u8') return 2
      if (ext === 'fmp4') return 4
      return 3
    }
    const ordered = [...formats].sort((a, b) => score(a) - score(b))
    for (const f of ordered.slice(0, 6)) {
      variants.push({
        id: 'yt-' + f.format_id,
        label: f.format_note || (f.ext || 'm3u8') + ' 流',
        url: info.webpage_url || pageUrl,
        ext: f.ext || 'mp4',
        formatId: f.format_id
      })
    }
  }
  const audioFormats = formats
    .filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
    .sort((a, b) => (b.tbr ?? 0) - (a.tbr ?? 0))
  const seenAudio = new Set<string>()
  for (const f of audioFormats.slice(0, 4)) {
    const abr = Math.round(f.tbr ?? 0)
    const label = '音频 ' + (abr > 0 ? abr + 'kbps' : (f.ext || 'm4a').toUpperCase())
    if (seenAudio.has(label)) continue
    seenAudio.add(label)
    variants.push({
      id: 'yt-a-' + f.format_id,
      label,
      url: info.webpage_url || pageUrl,
      ext: f.ext || 'm4a',
      formatId: f.format_id
    })
  }
  return makeItem({
    url: info.webpage_url || pageUrl,
    kind: 'video',
    title: trimTitle(info.title || fallbackTitle || '未命名'),
    ext: 'mp4',
    duration: info.duration,
    engine: 'ytdlp',
    variants: variants.length ? variants : undefined,
    selectedVariantId: variants[0]?.id,
    source: 'ytdlp',
    pageUrl,
    author: info.uploader,
    thumbnail: info.thumbnail,
    headers: { Referer: pageUrl },
    note:
      (info.extractor ? info.extractor + ' · ' : '') +
      (info.is_live || /live\./i.test(pageUrl)
        ? '直播流 · 持续录制，点停止结束'
        : info.duration
          ? formatDuration(info.duration)
          : '站点解析')
  })
}

/**
 * 嗅探到「视频轨 + 音轨」两条独立直链时，额外生成一条「含音轨」条目。
 * 原来的视频条目、音频条目都保留 —— 只想下音频的用户照样能单独下音频。
 * 只有在视频/音频各只有一条时才配对，避免把背景音乐错配到视频上。
 */
function pairSniffedTracks(items: ResourceItem[], pageUrl: string): ResourceItem[] {
  if (items.some((item) => item.engine === 'hls' || item.engine === 'dash')) return []
  // 先按 URL 去重：同一个地址可能同时出现在抓包和 DOM 采集里，不去重会误判成「多条」
  const unique = new Map<string, ResourceItem>()
  for (const item of items) {
    const key = item.url.split('#')[0]
    if (!unique.has(key)) unique.set(key, item)
  }
  const list = [...unique.values()]
  // 同一站点常常有好几档码率的视频、好几条音轨：取最大的一对，比「必须只有一条」实用得多
  const videos = list.filter((item) => item.kind === 'video' && item.engine === 'http' && item.source === 'sniff')
  const audios = list
    .filter((item) => item.kind === 'audio' && item.engine === 'http' && item.source === 'sniff')
    .sort((a, b) => (b.size ?? 0) - (a.size ?? 0))
  if (!videos.length || !audios.length) return []
  const video = videos.sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0]
  const audio = audios[0]
  // 音轨明显比视频还大，多半是另一首独立的背景音/完整音频，不是同一条视频的音轨
  if (video.size && audio.size && audio.size > video.size * 2) return []
  if (!/^(mp4|m4v|webm|mkv|mov)$/i.test(video.ext)) return []
  if (!/^(m4a|aac|mp3|opus|ogg|webm|mp4)$/i.test(audio.ext)) return []
  return [
    makeItem({
      url: video.url,
      kind: 'video',
      title: trimTitle(video.title + ' · 含音轨'),
      ext: 'mp4',
      size: video.size && audio.size ? video.size + audio.size : undefined,
      width: video.width,
      height: video.height,
      duration: video.duration,
      engine: 'merge',
      audioUrl: audio.url,
      source: 'sniff',
      pageUrl,
      headers: video.headers,
      thumbnail: video.thumbnail,
      note: '视频 + 音轨自动配对（下载时用 ffmpeg 合并）；只要音频请用单独的音频条目'
    })
  ]
}

function dedupe(items: ResourceItem[]): ResourceItem[] {
  const map = new Map<string, ResourceItem>()
  const priority: Record<ResourceItem['source'], number> = { ytdlp: 4, sniff: 3, page: 2, direct: 1 }
  for (const item of items) {
    // 自动合并条目与原始视频条目 URL 相同，必须用不同的 key，否则会被去重掉
    // 网盘分享里所有文件共用同一个分享 URL，必须按「平台 + 分享 ID + 文件 ID」区分
    const key =
      item.engine === 'torrent' && item.torrent
        ? 'torrent:' + item.torrent.source + '|' + item.torrent.fileIndex
        : item.kind === 'netdisk' && item.netdisk
        ? 'netdisk:' +
          item.netdisk.provider +
          ':' +
          item.netdisk.shareId +
          ':' +
          (item.netdisk.file.fileId || item.netdisk.file.name)
        : item.engine === 'merge'
          ? 'merge:' + item.url.split('#')[0] + '|' + (item.audioUrl ?? '')
          : item.url.split('#')[0]
    const existing = map.get(key)
    if (!existing) {
      map.set(key, item)
      continue
    }
    if (priority[item.source] > priority[existing.source]) map.set(key, item)
    else if (item.variants && !existing.variants) {
      existing.variants = item.variants
      existing.selectedVariantId = item.selectedVariantId ?? existing.selectedVariantId
    }
  }
  return [...map.values()]
}

function sortItems(a: ResourceItem, b: ResourceItem): number {
  const order: Kind[] = ['video', 'audio', 'image', 'document', 'code', 'archive', 'netdisk', 'subtitle', 'other']
  const diff = order.indexOf(a.kind) - order.indexOf(b.kind)
  if (diff !== 0) return diff
  return (b.size ?? 0) - (a.size ?? 0)
}

function guessExtFromMime(mime: string): string {
  const map: Record<string, string> = {
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/x-matroska': 'mkv',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/flac': 'flac',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'application/pdf': 'pdf',
    'application/zip': 'zip',
    'application/x-rar-compressed': 'rar',
    'text/vtt': 'vtt',
    'application/javascript': 'js',
    'text/javascript': 'js',
    'text/css': 'css'
  }
  const clean = (mime || '').split(';')[0].trim().toLowerCase()
  return map[clean] ?? 'bin'
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
}
