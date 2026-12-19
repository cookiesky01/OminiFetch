import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { requestBuffer } from '../util/net'
import { EngineInput, EngineOutput, throwIfAborted } from './types'

function decodeXml(buffer: Buffer, encoding: string): string {
  const enc = encoding.toLowerCase()
  const tryDecode = (fn: () => Buffer): string => {
    try {
      return fn().toString('utf8')
    } catch {
      return ''
    }
  }
  let text = ''
  if (enc.includes('br')) text = tryDecode(() => zlib.brotliDecompressSync(buffer))
  else if (enc.includes('gzip')) text = tryDecode(() => zlib.gunzipSync(buffer))
  else if (enc.includes('deflate')) text = tryDecode(() => zlib.inflateSync(buffer)) || tryDecode(() => zlib.inflateRawSync(buffer))
  if (!text) text = buffer.toString('utf8')
  // 有些环境里服务端压缩了但没带 Content-Encoding：按 XML 头判断并兜底解压
  if (!text.trimStart().startsWith('<')) {
    text =
      tryDecode(() => zlib.inflateSync(buffer)) ||
      tryDecode(() => zlib.inflateRawSync(buffer)) ||
      tryDecode(() => zlib.gunzipSync(buffer)) ||
      tryDecode(() => zlib.brotliDecompressSync(buffer)) ||
      text
  }
  return text
}

function assColor(color: number): string {
  const value = Number.isFinite(color) ? color & 0xffffff : 0xffffff
  const r = (value >> 16) & 0xff
  const g = (value >> 8) & 0xff
  const b = value & 0xff
  const hex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase()
  return '&H00' + hex(b) + hex(g) + hex(r) + '&'
}

function assTime(seconds: number): string {
  const total = Math.max(0, seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = Math.floor(total % 60)
  const cs = Math.min(99, Math.max(0, Math.round((total - Math.floor(total)) * 100)))
  return h + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') + '.' + String(cs).padStart(2, '0')
}

function cleanText(text: string): string {
  return text
    .replace(/<[^>]+>/g, '')
    .replace(/[{}]/g, '')
    .replace(/\\/g, '＼')
    .replace(/\r?\n/g, '\\N')
    .trim()
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCharCode(Number(code)))
}

export function danmakuXmlToAss(xml: string): string {
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1920',
    'PlayResY: 1080',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Microsoft YaHei,44,&H00FFFFFF,&H00FFFFFF,&H00101010,&H80000000,0,0,0,0,100,100,0,0,1,2,1,7,20,20,20,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ]
  const events: string[] = []
  let lane = 0
  const pattern = /<d\s+p="([^"]*)"[^>]*>([\s\S]*?)<\/d>/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(xml)) && events.length < 30000) {
    const parts = match[1].split(',')
    const time = Number(parts[0])
    if (!Number.isFinite(time) || time < 0) continue
    const mode = Number(parts[1]) || 1
    const fontSize = Math.max(20, Math.min(64, Number(parts[2]) || 44))
    const color = assColor(Number(parts[3]) || 0xffffff)
    const text = cleanText(decodeEntities(match[2]))
    if (!text) continue
    const y = 40 + (lane % 12) * 74
    lane += 1
    const tag = '\\fs' + fontSize + '\\c' + color
    if (mode === 5) {
      events.push('Dialogue: 0,' + assTime(time) + ',' + assTime(time + 4) + ',Default,,0,0,0,,' + '{' + tag + '\\an8\\pos(960,' + y + ')}' + text)
    } else if (mode === 4) {
      events.push('Dialogue: 0,' + assTime(time) + ',' + assTime(time + 4) + ',Default,,0,0,0,,' + '{' + tag + '\\an2\\pos(960,' + (1080 - y) + ')}' + text)
    } else {
      events.push(
        'Dialogue: 0,' + assTime(time) + ',' + assTime(time + 8) + ',Default,,0,0,0,,' +
          '{' + tag + '\\move(1920,' + y + ',-520,' + y + ')}' + text
      )
    }
  }
  return header.join('\r\n') + '\r\n' + events.join('\r\n') + '\r\n'
}

export async function writeDanmakuAss(
  url: string,
  headers: Record<string, string> | undefined,
  dest: string,
  signal?: AbortSignal
): Promise<number> {
  const response = await requestBuffer(url, {
    headers,
    timeoutMs: 25000,
    maxBytes: 30 * 1024 * 1024,
    signal
  })
  if (response.status >= 400) throw new Error('弹幕接口 HTTP ' + response.status)
  if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
  const xml = decodeXml(response.body, response.headers['content-encoding'] ?? '')
  if (!/<d\s+p="/i.test(xml)) throw new Error('弹幕接口返回的内容无法识别（可能被风控）')
  const ass = danmakuXmlToAss(xml)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, ass, 'utf8')
  return fs.statSync(dest).size
}

export async function downloadDanmaku(input: EngineInput): Promise<EngineOutput> {
  throwIfAborted(input.runtime.signal)
  input.runtime.progress(0, 0, '读取弹幕')
  const size = await writeDanmakuAss(input.url, input.headers, input.savePath, input.runtime.signal)
  input.runtime.progress(size, size, '弹幕已转 ASS')
  return { file: input.savePath, totalBytes: size }
}
