/** 片段下载起止时间解析（纯函数，供渲染层与单测共用） */
export interface ClipRange {
  start: number
  end: number
}

/**
 * 解析用户输入的片段范围：
 * - `1:23-2:30`（分:秒）或 `1:02:03-1:05:00`（时:分:秒）
 * - `83-150`（秒）
 * 返回 null 表示格式不合法或结束时间不晚于开始时间。
 */
export function parseClipRange(input: string): ClipRange | null {
  const text = String(input ?? '').trim()
  if (!text) return null
  const parts = text.split(/\s*[-~到]\s*/)
  if (parts.length !== 2) return null
  const parse = (value: string): number => {
    const bits = value.trim().split(':')
    if (!bits.length || bits.length > 3) return NaN
    let total = 0
    for (const bit of bits) {
      if (!/^\d+(?:\.\d+)?$/.test(bit.trim())) return NaN
      total = total * 60 + Number(bit)
    }
    return total
  }
  const start = parse(parts[0])
  const end = parse(parts[1])
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  return { start, end }
}

/** 秒数格式化为 HH:MM:SS（用于片段标题） */
export function formatClipHms(value: number): string {
  const total = Math.max(0, Math.floor(Number(value) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return [h, m, s].map((part) => String(part).padStart(2, '0')).join(':')
}
