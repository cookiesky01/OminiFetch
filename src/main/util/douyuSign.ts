import crypto from 'node:crypto'

/** 斗鱼返回的清晰度条目（multirates 数组元素） */
export interface DouyuRate {
  rate: number
  name: string
  bit?: number
}

export function md5Hex(input: string): string {
  return crypto.createHash('md5').update(input, 'utf8').digest('hex')
}

export interface DouyuSignInput {
  /** websec/getEncryption 返回的 rand_str */
  randStr: string
  /** websec/getEncryption 返回的 key */
  key: string
  /** websec/getEncryption 返回的 enc_time（迭代次数） */
  encTime: number
  /** 特殊房间（is_special=1）不拼接 rid+ts */
  isSpecial: boolean
  rid: string
  ts: number
}

/**
 * 斗鱼 web 端直播流签名。
 *
 * 官方播放器算法：以 rand_str 为种子，连续 `enc_time` 次 md5(seed + key)，
 * 最后再拼一次 key 与 `rid + ts`（特殊房间只拼 key），得到 32 位小写十六进制串。
 */
export function douyuStreamAuth(input: DouyuSignInput): string {
  const raw = Number(input.encTime)
  const times = Number.isFinite(raw) ? Math.min(5000, Math.max(0, Math.floor(raw))) : 0
  let seed = String(input.randStr ?? '')
  const key = String(input.key ?? '')
  for (let i = 0; i < times; i++) seed = md5Hex(seed + key)
  return md5Hex(seed + key + (input.isSpecial ? '' : String(input.rid) + String(input.ts)))
}

/** 从直播间链接 / 房间号里取斗鱼 rid（只认形如 douyu.com/9999 的房间页） */
export function parseDouyuRoomId(input: string): string {
  const value = String(input ?? '').trim()
  if (!value) return ''
  if (/^\d{1,12}$/.test(value)) return value
  const match = /^(?:https?:\/\/)?(?:[\w-]+\.)?douyu\.com\/(\d{1,12})(?:[/?#]|$)/i.exec(value)
  return match?.[1] ?? ''
}

/** 把 multirates 转成界面用的清晰度列表：码率高的在前，去重，忽略非法项 */
export function douyuQualities(rates: DouyuRate[] | undefined): Array<{ id: string; label: string }> {
  const seen = new Set<string>()
  const rows: DouyuRate[] = []
  for (const item of rates ?? []) {
    const rate = Number(item?.rate)
    if (!Number.isFinite(rate) || rate < 0) continue
    const id = String(rate)
    if (seen.has(id)) continue
    seen.add(id)
    rows.push({ rate, name: String(item?.name ?? ''), bit: Number(item?.bit) || 0 })
  }
  rows.sort((a, b) => (b.bit ?? 0) - (a.bit ?? 0) || a.rate - b.rate)
  return rows.map((item) => ({ id: String(item.rate), label: item.name || '线路 ' + item.rate }))
}
