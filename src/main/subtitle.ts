import fs from 'node:fs'

/**
 * 字幕 JSON → SRT。
 *
 * 目前能识别两种最常见的结构：
 *  1. B 站字幕（aisubtitle.hdslb.com）：{ body: [{ from, to, content }] } 或直接是数组
 *  2. YouTube json3：{ events: [{ tStartMs, dDurationMs, segs: [{ utf8 }] }] }
 */

export interface SubtitleCue {
  start: number
  end: number
  text: string
}

function decodeEntities(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\\n/g, '\n')
    .trim()
}

function cue(start: number, end: number, text: string): SubtitleCue | null {
  const clean = decodeEntities(text)
  if (!clean) return null
  const safeStart = Number.isFinite(start) ? Math.max(0, start) : 0
  const safeEnd = Number.isFinite(end) && end > safeStart ? end : safeStart + 2
  return { start: safeStart, end: safeEnd, text: clean }
}

/** 解析字幕 JSON，识别失败返回空数组 */
export function parseSubtitleJson(raw: string): SubtitleCue[] {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return []
  }
  const out: SubtitleCue[] = []

  const body = Array.isArray(data)
    ? data
    : (data as { body?: unknown })?.body
  if (Array.isArray(body)) {
    for (const row of body) {
      const rec = row as { from?: number; to?: number; content?: string }
      const item = cue(Number(rec?.from), Number(rec?.to), String(rec?.content ?? ''))
      if (item) out.push(item)
    }
    if (out.length) return out
  }

  const events = (data as { events?: unknown })?.events
  if (Array.isArray(events)) {
    for (const row of events) {
      const rec = row as { tStartMs?: number; dDurationMs?: number; segs?: Array<{ utf8?: string }> }
      if (!Array.isArray(rec?.segs)) continue
      const text = rec.segs.map((seg) => String(seg?.utf8 ?? '')).join('')
      const start = (Number(rec.tStartMs) || 0) / 1000
      const end = start + (Number(rec.dDurationMs) || 0) / 1000
      const item = cue(start, end, text)
      if (item) out.push(item)
    }
  }
  return out
}

function stamp(seconds: number): string {
  const total = Math.max(0, Math.round(seconds * 1000))
  const ms = total % 1000
  const s = Math.floor(total / 1000)
  const hh = Math.floor(s / 3600)
  const mm = Math.floor((s % 3600) / 60)
  const ss = s % 60
  const pad = (v: number, n = 2) => String(v).padStart(n, '0')
  return pad(hh) + ':' + pad(mm) + ':' + pad(ss) + ',' + pad(ms, 3)
}

export function cuesToSrt(cues: SubtitleCue[]): string {
  return (
    cues
      .map((c, i) => (i + 1) + '\n' + stamp(c.start) + ' --> ' + stamp(c.end) + '\n' + c.text)
      .join('\n\n') + '\n'
  )
}

export function cuesToVtt(cues: SubtitleCue[]): string {
  const body = cues
    .map((c) => stamp(c.start).replace(',', '.') + ' --> ' + stamp(c.end).replace(',', '.') + '\n' + c.text)
    .join('\n\n')
  return 'WEBVTT\n\n' + body + '\n'
}

/**
 * 把下载下来的字幕 JSON 转成 SRT（B 站字幕接口给的就是 JSON）。
 * 返回是否转换成功；失败时调用方保留原文件即可。
 */
export async function convertJsonSubtitleToSrt(input: string, dest: string): Promise<boolean> {
  try {
    const raw = await fs.promises.readFile(input, 'utf8')
    const cues = parseSubtitleJson(raw)
    if (!cues.length) return false
    await fs.promises.writeFile(dest, cuesToSrt(cues), 'utf8')
    return true
  } catch {
    return false
  }
}
