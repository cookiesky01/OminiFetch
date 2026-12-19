import type { Kind } from '../../shared/types'

export interface HlsKey {
  method: string
  uri?: string
  iv?: string
  keyFormat?: string
}

export interface HlsByteRange {
  offset?: number
  length: number
}

export interface HlsSegment {
  url: string
  duration: number
  seq: number
  key?: HlsKey
  byteRange?: HlsByteRange
}

export interface HlsMap {
  url: string
  byteRange?: HlsByteRange
}

export interface MediaPlaylist {
  segments: HlsSegment[]
  map?: HlsMap
  targetDuration: number
  totalDuration: number
  mediaSequence: number
  endList: boolean
  encrypted: boolean
  kind: Kind
}

export interface HlsVariant {
  url: string
  bandwidth: number
  width?: number
  height?: number
  codecs?: string
  name?: string
  frameRate?: number
  /** 关联的音轨组（EXT-X-MEDIA 的 GROUP-ID） */
  audioGroup?: string
}

/** 主清单里的分离轨道（常见于 TYPE=AUDIO：视频流不含声音） */
export interface HlsRendition {
  type: string
  groupId: string
  name?: string
  language?: string
  uri?: string
  isDefault: boolean
  channels?: string
}

export type ParsedPlaylist =
  | { type: 'master'; variants: HlsVariant[]; renditions: HlsRendition[] }
  | { type: 'media'; media: MediaPlaylist }

const HLS_EXT = /\.(m3u8|m3u)(\?|#|$)/i

export function looksLikeHls(url: string): boolean {
  return HLS_EXT.test(url)
}

export function resolveUrl(uri: string, base: string): string {
  try {
    return new URL(uri, base).href
  } catch {
    return uri
  }
}

export function parseAttrs(input: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /([A-Za-z0-9-]+)=("([^"]*)"|[^,]*)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(input))) {
    out[m[1].toUpperCase()] = (m[3] !== undefined ? m[3] : m[2]).trim()
  }
  return out
}

function parseByteRange(value: string): HlsByteRange | undefined {
  const m = /^(\d+)(?:@(\d+))?$/.exec(value.trim())
  if (!m) return undefined
  return { length: Number(m[1]), offset: m[2] !== undefined ? Number(m[2]) : undefined }
}

function parseKey(line: string, base: string): HlsKey | undefined {
  const attrs = parseAttrs(line.replace(/^#EXT-X-KEY:/i, ''))
  const method = (attrs.METHOD || '').toUpperCase()
  if (!method || method === 'NONE') return undefined
  return {
    method,
    uri: attrs.URI ? resolveUrl(attrs.URI, base) : undefined,
    iv: attrs.IV,
    keyFormat: attrs.KEYFORMAT
  }
}

export function parseM3u8(content: string, baseUrl: string): ParsedPlaylist {
  const text = content.replace(/^\uFEFF/, '')
  if (!text.includes('#EXTM3U')) {
    throw new Error('不是有效的 m3u8 文本')
  }
  if (/#EXT-X-STREAM-INF/i.test(text)) {
    const lines = text.split(/\r?\n/)
    const variants: HlsVariant[] = []
    const renditions: HlsRendition[] = []
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim()
      const upper = line.toUpperCase()
      if (upper.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseAttrs(line.replace(/^#EXT-X-MEDIA:/i, ''))
        const groupId = attrs['GROUP-ID'] || ''
        const type = (attrs.TYPE || '').toUpperCase()
        if (groupId && (type === 'AUDIO' || type === 'SUBTITLES')) {
          renditions.push({
            type,
            groupId,
            name: attrs.NAME,
            language: attrs.LANGUAGE,
            uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : undefined,
            isDefault: /^yes$/i.test(attrs.DEFAULT || ''),
            channels: attrs.CHANNELS
          })
        }
        continue
      }
      if (!upper.startsWith('#EXT-X-STREAM-INF')) continue
      const attrs = parseAttrs(line.replace(/^#EXT-X-STREAM-INF:/i, ''))
      let uri = ''
      for (let j = i + 1; j < lines.length; j++) {
        const candidate = lines[j].trim()
        if (!candidate || candidate.startsWith('#')) continue
        uri = candidate
        i = j
        break
      }
      if (!uri) continue
      const resolution = (attrs.RESOLUTION || '').match(/^(\d+)x(\d+)$/i)
      variants.push({
        url: resolveUrl(uri, baseUrl),
        bandwidth: Number(attrs.BANDWIDTH) || 0,
        width: resolution ? Number(resolution[1]) : undefined,
        height: resolution ? Number(resolution[2]) : undefined,
        codecs: attrs.CODECS,
        name: attrs.NAME,
        frameRate: attrs['FRAME-RATE'] ? Number(attrs['FRAME-RATE']) : undefined,
        audioGroup: attrs.AUDIO || undefined
      })
    }
    if (!variants.length) throw new Error('主播放列表中没有可用清晰度')
    variants.sort((a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth)
    return { type: 'master', variants, renditions }
  }

  const lines = text.split(/\r?\n/)
  const segments: HlsSegment[] = []
  let pendingDuration = 0
  let pendingRange: HlsByteRange | undefined
  let currentKey: HlsKey | undefined
  let map: HlsMap | undefined
  let targetDuration = 0
  let mediaSequence = 0
  let endList = false
  let encrypted = false
  let seq = 0
  let totalDuration = 0
  let lastRangeEnd = 0

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#')) {
      const upper = line.toUpperCase()
      if (upper.startsWith('#EXTINF:')) {
        const m = /^#EXTINF:([0-9.]+)/i.exec(line)
        pendingDuration = m ? Number(m[1]) : 0
      } else if (upper.startsWith('#EXT-X-TARGETDURATION:')) {
        targetDuration = Number(line.split(':')[1]) || 0
      } else if (upper.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = Number(line.split(':')[1]) || 0
        seq = mediaSequence
      } else if (upper.startsWith('#EXT-X-KEY:')) {
        const key = parseKey(line, baseUrl)
        currentKey = key
        if (key) encrypted = true
      } else if (upper.startsWith('#EXT-X-MAP:')) {
        const attrs = parseAttrs(line.replace(/^#EXT-X-MAP:/i, ''))
        if (attrs.URI) {
          map = {
            url: resolveUrl(attrs.URI, baseUrl),
            byteRange: attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE) : undefined
          }
        }
      } else if (upper.startsWith('#EXT-X-BYTERANGE:')) {
        pendingRange = parseByteRange(line.split(':')[1] || '')
      } else if (upper.startsWith('#EXT-X-ENDLIST')) {
        endList = true
      }
      continue
    }
    const url = resolveUrl(line, baseUrl)
    const range = pendingRange
    if (range) {
      if (range.offset === undefined) range.offset = lastRangeEnd
      lastRangeEnd = (range.offset || 0) + range.length
    }
    segments.push({ url, duration: pendingDuration, seq: seq++, key: currentKey, byteRange: range })
    totalDuration += pendingDuration
    pendingDuration = 0
    pendingRange = undefined
  }

  if (!segments.length) throw new Error('播放列表中没有分片')

  const ext = (() => {
    try {
      const path = new URL(segments[0].url).pathname.toLowerCase()
      return path.endsWith('.m4s') || path.endsWith('.mp4') ? 'mp4' : 'ts'
    } catch {
      return 'ts'
    }
  })()

  return {
    type: 'media',
    media: {
      segments,
      map,
      targetDuration,
      totalDuration,
      mediaSequence,
      endList,
      encrypted,
      kind: ext === 'mp4' ? 'video' : 'video'
    }
  }
}

export function variantLabel(v: HlsVariant): string {
  if (v.height) return v.height + 'p' + (v.frameRate && v.frameRate > 30 ? Math.round(v.frameRate) : '')
  if (v.bandwidth) return Math.round(v.bandwidth / 1000) + ' kbps'
  return '清晰度'
}

export function buildVariantId(v: HlsVariant, i: number): string {
  return 'hls-' + i + '-' + (v.height || v.bandwidth || 0)
}
