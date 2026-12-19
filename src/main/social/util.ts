// 社交解析器通用工具：JSON 字面量提取、图片扩展名、MP4 头探测等

/** 从图片地址猜扩展名（jpeg 归一为 jpg） */
export function imageExt(url: string, fallback = 'jpg'): string {
  const m = /\.(jpe?g|png|webp|gif|heic|avif)(?:[?#~]|$)/i.exec(url || '') ||
    /[?&]format=(jpe?g|png|webp|gif)/i.exec(url || '')
  const ext = (m?.[1] || fallback).toLowerCase()
  return ext === 'jpeg' ? 'jpg' : ext
}

/** 把 JS 对象字面量转换为严格 JSON（处理裸 key、单引号、尾随逗号、undefined/NaN） */
export function jsToJson(src: string): string {
  let out = src
  // 去掉块注释与行注释（谨慎：只处理 // 和 /* */ 出现在 JSON 外的常见情况）
  out = out.replace(/\/\*[\s\S]*?\*\//g, '')
  // 裸 key：{foo: ...} / {foo-bar:...} → {"foo": ...}
  out = out.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
  // undefined / Infinity / NaN → null
  out = out.replace(/\b(undefined|Infinity|NaN)\b/g, 'null')
  // 尾随逗号
  out = out.replace(/,\s*([}\]])/g, '$1')
  return out
}

/**
 * 从文本中定位 `标记 = {...}` 并提取花括号包裹的 JSON/JS 对象字面量。
 * 使用括号平衡 + 字符串状态机，能正确处理嵌套与字符串内的括号。
 */
export function extractJsonAfter(text: string, marker: RegExp, transform = false): unknown {
  const m = marker.exec(text)
  if (!m) return undefined
  const start = text.indexOf('{', m.index + m[0].length - 1)
  if (start < 0) return undefined
  let depth = 0
  let inStr = false
  let quote = ''
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === quote) inStr = false
      continue
    }
    if (c === '"' || c === "'") {
      inStr = true
      quote = c
      continue
    }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        const raw = text.slice(start, i + 1)
        try {
          return JSON.parse(transform ? jsToJson(raw) : raw)
        } catch {
          try {
            return JSON.parse(jsToJson(raw))
          } catch {
            return undefined
          }
        }
      }
    }
  }
  return undefined
}

export type Json = Record<string, unknown>

export function asRecord(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined
}

export function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

export function urlOrNone(value: unknown): string | undefined {
  const s = str(value)
  return s && /^https?:\/\//i.test(s) ? s : undefined
}

/** 安全路径取值：traverse(obj, 'a', 0, 'b') */
export function traverse(obj: unknown, ...path: Array<string | number>): unknown {
  let cur: unknown = obj
  for (const key of path) {
    if (cur == null) return undefined
    cur = (cur as Record<string | number, unknown>)[key]
  }
  return cur
}

/** 折叠空白字符 */
export function collapseSpace(text: string): string {
  return text.split(/\s+/).join(' ').trim()
}

const CODEC_NAMES: Record<string, string> = {
  avc1: 'h264', avc3: 'h264', hvc1: 'h265', hev1: 'h265', av01: 'av1', vp09: 'vp9'
}

/** 从 MP4 文件头若干字节里解析视频轨宽高与编码（moov 前置时有效） */
export function probeMp4Header(data: Buffer): { width?: number; height?: number; codec?: string } {
  let width: number | undefined
  let height: number | undefined
  let codec: string | undefined
  let pos = 0
  while (true) {
    pos = data.indexOf('tkhd', pos)
    if (pos < 4 || pos + 92 > data.length) break
    const base = pos - 4
    const version = data[base + 8]
    const off = base + 8 + 4 + (version === 1 ? 32 : 20) + 16
    if (off + 44 > data.length) break
    const matrixA = data.readInt32BE(off)
    const matrixB = data.readInt32BE(off + 4)
    let w = data.readUInt32BE(off + 36) >> 16
    let h = data.readUInt32BE(off + 44 - 4) >> 16
    if (w && h) {
      if (matrixA === 0 && matrixB !== 0) [w, h] = [h, w]
      width = w
      height = h
      break
    }
    pos += 4
  }
  pos = 0
  while (true) {
    pos = data.indexOf('stsd', pos)
    if (pos < 4 || pos + 20 > data.length) break
    const fourcc = data.subarray(pos + 16, pos + 20).toString('latin1')
    codec = CODEC_NAMES[fourcc]
    if (codec) break
    pos += 4
  }
  return { width, height, codec }
}
