import { XMLParser } from 'fast-xml-parser'
import { parseIsoDuration } from '../util/classify'

export interface DashRepresentation {
  id: string
  mimeType: string
  codecs: string
  bandwidth: number
  width?: number
  height?: number
  init?: string
  segments: string[]
  duration: number
}

export interface DashManifest {
  duration: number
  video: DashRepresentation[]
  audio: DashRepresentation[]
  warnings: string[]
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  textNodeName: '#text',
  parseAttributeValue: false,
  trimValues: true,
  isArray: (name) =>
    ['Period', 'AdaptationSet', 'Representation', 'SegmentTemplate', 'SegmentList', 'SegmentURL', 'S', 'BaseURL', 'SegmentTimeline'].includes(name)
})

type AnyNode = Record<string, any>

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

function joinUrl(base: string, rel: string): string {
  if (!rel) return base
  try {
    return new URL(rel, base).href
  } catch {
    return rel
  }
}

function fillTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\$(RepresentationID|Number|Time|Bandwidth|SubNumber)(?:%0(\d+)d)?\$/g, (_all, key: string, pad?: string) => {
    const raw = vars[key]
    if (raw === undefined) return '0'
    const value = String(raw)
    return pad ? value.padStart(Number(pad), '0') : value
  })
}

function nodeBaseUrl(node: AnyNode | undefined, parentBase: string): string {
  if (!node) return parentBase
  const base = node.BaseURL
  const first = Array.isArray(base) ? base[0] : base
  const text = typeof first === 'string' ? first : first && typeof first === 'object' ? first['#text'] : undefined
  return text ? joinUrl(parentBase, String(text)) : parentBase
}

function buildSegments(
  rep: AnyNode,
  adapt: AnyNode,
  baseUrl: string,
  periodDuration: number
): { segments: string[]; init?: string } {
  const templates = (rep.SegmentTemplate ?? adapt.SegmentTemplate ?? []) as AnyNode[]
  const template: AnyNode | undefined = asArray(templates)[0]
  const lists = (rep.SegmentList ?? adapt.SegmentList ?? []) as AnyNode[]
  const list: AnyNode | undefined = asArray(lists)[0]

  if (template) {
    const media: string = template.media ?? ''
    const initialization: string = template.initialization ?? ''
    const timescale = Number(template.timescale ?? 1) || 1
    const segDuration = Number(template.duration ?? 0) || 0
    const startNumber = Number(template.startNumber ?? 1) || 1
    const vars: Record<string, string | number> = {
      RepresentationID: rep.id ?? '',
      Bandwidth: rep.bandwidth ?? 0
    }
    const init = initialization ? joinUrl(baseUrl, fillTemplate(initialization, vars)) : undefined
    const timeline = asArray(template.SegmentTimeline ?? [])[0] as AnyNode | undefined
    const segments: string[] = []

    if (timeline) {
      const items = asArray(timeline.S) as AnyNode[]
      let time = 0
      let number = startNumber
      for (const s of items) {
        const d = Number(s.d ?? 0) || 0
        if (s.t !== undefined) time = Number(s.t) || 0
        const repeat = s.r !== undefined ? Number(s.r) : 0
        const count = repeat >= 0 ? repeat + 1 : 1
        for (let i = 0; i < count; i++) {
          if (!media) break
          segments.push(joinUrl(baseUrl, fillTemplate(media, { ...vars, Number: number, Time: time })))
          time += d
          number++
        }
      }
    } else if (segDuration > 0 && media) {
      const total = periodDuration > 0 ? periodDuration : Number(template._duration ?? 0)
      const count = Math.max(1, Math.ceil((total * timescale) / segDuration))
      let time = 0
      for (let i = 0; i < count; i++) {
        segments.push(joinUrl(baseUrl, fillTemplate(media, { ...vars, Number: startNumber + i, Time: time })))
        time += segDuration
      }
    }
    return { segments, init }
  }

  if (list) {
    const initNode = asArray(list.Initialization ?? [])[0] as AnyNode | undefined
    const init = initNode?.sourceURL ? joinUrl(baseUrl, String(initNode.sourceURL)) : undefined
    const segments = asArray(list.SegmentURL)
      .map((s: AnyNode) => (s.media ? joinUrl(baseUrl, String(s.media)) : ''))
      .filter(Boolean)
    return { segments, init }
  }

  // SegmentBase / 单文件：直接将 BaseURL 作为唯一分片
  return { segments: [baseUrl], init: undefined }
}

export function parseMpd(xml: string, manifestUrl: string): DashManifest {
  const doc = parser.parse(xml) as AnyNode
  const mpd = doc.MPD as AnyNode
  if (!mpd) throw new Error('不是有效的 MPD 清单')
  const warnings: string[] = []
  if (String(mpd.type ?? 'static').toLowerCase() === 'dynamic') {
    warnings.push('直播型 DASH 清单，可能仅能下载已缓存片段')
  }
  const totalDuration = parseIsoDuration(String(mpd.mediaPresentationDuration ?? ''))
  const mpdBase = nodeBaseUrl(mpd, manifestUrl)

  const video: DashRepresentation[] = []
  const audio: DashRepresentation[] = []

  const periods = asArray(mpd.Period) as AnyNode[]
  for (const period of periods) {
    const periodDuration = parseIsoDuration(String(period.duration ?? '')) || totalDuration
    const periodBase = nodeBaseUrl(period, mpdBase)
    const sets = asArray(period.AdaptationSet) as AnyNode[]
    for (const adapt of sets) {
      const adaptBase = nodeBaseUrl(adapt, periodBase)
      const mime = String(adapt.mimeType ?? adapt.contentType ?? '')
      const contentType = String(adapt.contentType ?? '')
      for (const rep of asArray(adapt.Representation) as AnyNode[]) {
        const repBase = nodeBaseUrl(rep, adaptBase)
        const repMime = String(rep.mimeType ?? mime)
        const isVideo = /^video/i.test(repMime) || /video/i.test(contentType)
        const isAudio = /^audio/i.test(repMime) || /audio/i.test(contentType)
        if (!isVideo && !isAudio) continue
        const { segments, init } = buildSegments(rep, adapt, repBase, periodDuration)
        if (!segments.length) continue
        const item: DashRepresentation = {
          id: String(rep.id ?? ''),
          mimeType: repMime,
          codecs: String(rep.codecs ?? adapt.codecs ?? ''),
          bandwidth: Number(rep.bandwidth ?? adapt.bandwidth ?? 0) || 0,
          width: rep.width ? Number(rep.width) : undefined,
          height: rep.height ? Number(rep.height) : undefined,
          init,
          segments,
          duration: periodDuration
        }
        if (isVideo) video.push(item)
        else audio.push(item)
      }
    }
  }

  video.sort((a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth)
  audio.sort((a, b) => b.bandwidth - a.bandwidth)
  if (!video.length && !audio.length) throw new Error('清单中没有可下载的音视频轨道')
  return { duration: totalDuration, video, audio, warnings }
}
