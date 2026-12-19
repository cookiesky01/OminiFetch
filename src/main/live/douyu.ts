import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { userFile } from '../paths'
import { requestBuffer } from '../util/net'
import { douyuQualities, douyuStreamAuth, type DouyuRate } from '../util/douyuSign'

const REFERER = 'https://www.douyu.com/'
const MOBILE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

export interface DouyuRoomInfo {
  live: boolean
  title?: string
  nickname?: string
  rates: DouyuRate[]
}

export interface DouyuStreamInfo {
  url: string
  rate: number
  rates: DouyuRate[]
}

let cachedDeviceId = ''

/** 斗鱼设备号：登录/签名都用它，持久化一次免得每次拉流都换设备 */
export function douyuDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId
  const target = userFile('douyu-did')
  try {
    const saved = fs.readFileSync(target, 'utf8').trim()
    if (/^[0-9a-f]{16,64}$/i.test(saved)) {
      cachedDeviceId = saved
      return saved
    }
  } catch {
    /* 首次运行没有这个文件 */
  }
  cachedDeviceId = randomBytes(16).toString('hex')
  try {
    fs.writeFileSync(target, cachedDeviceId, 'utf8')
  } catch {
    /* 写不进去也能用，只是下次启动会换一个设备号 */
  }
  return cachedDeviceId
}

function douyuErrorText(code: unknown, message?: string): string {
  const text = String(message || '').trim()
  switch (Number(code)) {
    case -5:
      return '主播当前未开播'
    case -9:
      return '斗鱼接口拒绝了请求（时间戳/签名校验失败）'
    case -13:
      return '斗鱼直播间不存在'
    default:
      return text || ('斗鱼接口错误 ' + String(code ?? '未知'))
  }
}

/** 斗鱼在房间不存在 / 被封禁 / 触发风控时会直接返回 HTML，统一转成可读错误 */
function parseJson<T>(text: string, fallback: string): T {
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(fallback)
  }
}

interface SecKey {
  key: string
  rand_str: string
  enc_time: number
  enc_data?: string
  is_special?: number
}

async function secKey(rid: string): Promise<SecKey> {
  const response = await requestBuffer(
    'https://www.douyu.com/wgapi/livenc/liveweb/websec/getEncryption?did=' + encodeURIComponent(douyuDeviceId()),
    {
      timeoutMs: 15000,
      maxBytes: 1024 * 1024,
      headers: { Referer: REFERER + rid, 'User-Agent': MOBILE_UA }
    }
  )
  const payload = parseJson<{ error?: number; msg?: string; data?: SecKey }>(
    response.body.toString('utf8'),
    '斗鱼签名接口返回异常（可能触发了风控）'
  )
  if (Number(payload.error)) throw new Error(douyuErrorText(payload.error, payload.msg))
  const data = payload.data
  if (!data?.key || !data?.rand_str) throw new Error('斗鱼签名接口没有返回密钥')
  return data
}

/** 房间状态（betard 接口同时给出房间名、主播名与清晰度列表，比解析页面 HTML 更稳） */
export async function douyuRoomInfo(rid: string): Promise<DouyuRoomInfo> {
  const response = await requestBuffer('https://www.douyu.com/betard/' + encodeURIComponent(rid), {
    timeoutMs: 20000,
    maxBytes: 8 * 1024 * 1024,
    headers: { Referer: REFERER + rid, 'User-Agent': MOBILE_UA }
  })
  if (response.status >= 400) throw new Error('斗鱼房间信息接口 HTTP ' + response.status)
  const payload = parseJson<{
    room?: { show_status?: number | string; room_name?: string; nickname?: string; multirates?: DouyuRate[] }
    error?: number
    msg?: string
  }>(response.body.toString('utf8'), '斗鱼直播间不存在或已封禁')
  const room = payload.room
  if (!room) throw new Error(douyuErrorText(payload.error, payload.msg || '斗鱼直播间不存在或已关闭'))
  return {
    live: String(room.show_status) === '1',
    title: room.room_name || '',
    nickname: room.nickname || '',
    rates: Array.isArray(room.multirates) ? room.multirates : []
  }
}

/** 取直播流地址（带签名、每次调用都是新的过期参数，录制断流后可以随时换新地址） */
export async function douyuStream(rid: string, quality?: string): Promise<DouyuStreamInfo> {
  const key = await secKey(rid)
  const ts = Math.floor(Date.now() / 1000)
  const auth = douyuStreamAuth({
    randStr: key.rand_str,
    key: key.key,
    encTime: Number(key.enc_time) || 0,
    isSpecial: Number(key.is_special) === 1,
    rid,
    ts
  })
  const form = new URLSearchParams({
    enc_data: key.enc_data ?? '',
    tt: String(ts),
    did: douyuDeviceId(),
    auth
  })
  const requested = Number(quality)
  const rate = Number.isFinite(requested) && requested >= 0 ? requested : -1
  const body =
    form.toString() + '&cdn=&ver=Douyu_new&rate=' + rate + '&hevc=0&fa=0&ive=0'
  const response = await requestBuffer('https://www.douyu.com/lapi/live/getH5PlayV1/' + encodeURIComponent(rid), {
    method: 'POST',
    body,
    timeoutMs: 20000,
    maxBytes: 2 * 1024 * 1024,
    headers: {
      Referer: REFERER + rid,
      Origin: 'https://www.douyu.com',
      'User-Agent': MOBILE_UA,
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  })
  const payload = parseJson<{
    error?: number
    msg?: string
    data?: { rtmp_url?: string; rtmp_live?: string; rate?: number; multirates?: DouyuRate[] }
  }>(response.body.toString('utf8'), '斗鱼播放接口返回异常（可能触发了风控）')
  if (Number(payload.error)) throw new Error(douyuErrorText(payload.error, payload.msg))
  const data = payload.data ?? {}
  const base = String(data.rtmp_url ?? '').replace(/\/+$/, '')
  const live = String(data.rtmp_live ?? '')
  if (!/^https?:\/\//i.test(base) || !live) throw new Error('斗鱼没有返回直播流地址（主播可能已下播）')
  return {
    url: base + '/' + live,
    rate: Number(data.rate ?? -1),
    rates: Array.isArray(data.multirates) ? data.multirates : []
  }
}

/** 房间清晰度（给监控列表的「分辨率」下拉用，未开播时返回空数组） */
export async function douyuRoomQualities(rid: string): Promise<Array<{ id: string; label: string }>> {
  const info = await douyuRoomInfo(rid)
  return douyuQualities(info.rates)
}
