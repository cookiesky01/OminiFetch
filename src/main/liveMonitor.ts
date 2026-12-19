import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { LiveQuality, LiveRoom } from '../shared/types'
import { userFile } from './paths'
import { requestBuffer } from './util/net'
import { sniffPage } from './sniff'
import { douyuRoomInfo, douyuStream } from './live/douyu'
import { douyuQualities } from './util/douyuSign'

let rooms: LiveRoom[] = []
let timer: NodeJS.Timeout | null = null
/** 当前开播检查间隔（毫秒）：设置页修改间隔后按新值重建定时器 */
let checkIntervalMs = 30000
let onLive: ((room: LiveRoom) => void) | null = null
let onLiveEnd: ((room: LiveRoom) => void) | null = null
let onUpdate: ((rooms: LiveRoom[]) => void) | null = null
/** 删除直播间时通知队列停止录制（由 index.ts 在创建队列后绑定） */
let onRoomRemoved: ((roomId: string) => void) | null = null
/** 刷新重入锁：30s 定时器 / 手动检查 / 添加房间可能并发，重入时复用同一轮结果 */
let refreshing: Promise<LiveRoom[]> | null = null
/** 本轮刷新中正在检查的房间，避免同一房间同时发两次请求 */
const inFlightRooms = new Set<string>()
/** 自动录制占位：从触发到真正建任务之间要解析数秒，期间拦住重复触发 */
const autoRecordClaims = new Set<string>()

export function setLiveRoomRemovedHandler(handler: ((roomId: string) => void) | null): void {
  onRoomRemoved = handler
}

/** 自动录制占位：返回 false 表示同一房间已有自动录制在解析/建任务中 */
export function tryClaimAutoRecord(roomId: string): boolean {
  if (autoRecordClaims.has(roomId)) return false
  autoRecordClaims.add(roomId)
  return true
}

export function releaseAutoRecord(roomId: string): void {
  autoRecordClaims.delete(roomId)
}

function file(): string {
  return userFile('live-rooms.json')
}

function save(): void {
  try {
    const target = file()
    const tmp = target + '.tmp'
    // 先写临时文件再原子 rename：强杀/崩溃时不会留下截断的 live-rooms.json
    fs.writeFileSync(tmp, JSON.stringify(rooms, null, 2), 'utf8')
    fs.renameSync(tmp, target)
  } catch {
    /* ignore */
  }
}

function load(): LiveRoom[] {
  const target = file()
  try {
    const data = JSON.parse(fs.readFileSync(target, 'utf8')) as LiveRoom[]
    if (!Array.isArray(data)) throw new Error('直播列表格式非法')
    return data
  } catch {
    // 文件损坏/截断：改名备份后从空列表继续，避免下次保存覆盖仅存数据
    try {
      if (fs.existsSync(target)) fs.renameSync(target, target + '.bak')
    } catch {
      /* ignore */
    }
    return []
  }
}

function detectPlatform(input: string): LiveRoom['platform'] | null {
  if (/bilibili\.com/i.test(input)) return 'bilibili'
  if (/douyin\.com|iesdouyin\.com/i.test(input)) return 'douyin'
  if (/douyu\.com/i.test(input)) return 'douyu'
  if (/xiaohongshu\.com|xhslink\.com/i.test(input)) return 'xiaohongshu'
  if (/kuaishou\.com/i.test(input)) return 'kuaishou'
  return null
}

function normalizeRoomId(platform: LiveRoom['platform'], input: string): string {
  const value = input.trim()
  try {
    const parsed = new URL(value)
    if (platform === 'bilibili') return /\/(\d+)/.exec(parsed.pathname)?.[1] || ''
    if (platform === 'douyin') return /\/(\d+)/.exec(parsed.pathname)?.[1] || ''
    if (platform === 'douyu') return /\/(\d+)/.exec(parsed.pathname)?.[1] || value.replace(/\D/g, '')
    const segment = parsed.pathname.split('/').filter(Boolean).pop() || ''
    return decodeURIComponent(segment)
  } catch {
    /* 不是链接，按房间号处理 */
  }
  if (platform === 'xiaohongshu' || platform === 'kuaishou') return value
  return value.replace(/\D/g, '')
}

function roomUrl(platform: LiveRoom['platform'], roomId: string): string {
  if (platform === 'douyin') return 'https://live.douyin.com/' + roomId
  if (platform === 'bilibili') return 'https://live.bilibili.com/' + roomId
  if (platform === 'douyu') return 'https://www.douyu.com/' + roomId
  if (platform === 'kuaishou') return 'https://live.kuaishou.com/u/' + roomId
  return 'https://www.xiaohongshu.com/live/' + roomId
}

export function listLiveRooms(): LiveRoom[] {
  if (!rooms.length) rooms = load()
  return rooms.map((room) => ({ ...room }))
}

/** 导入备份时整体替换直播监控列表：校验字段、去重，并把状态重置为待检查 */
export function replaceLiveRooms(input: unknown): LiveRoom[] {
  const platforms: LiveRoom['platform'][] = ['douyin', 'bilibili', 'douyu', 'xiaohongshu', 'kuaishou']
  const replaced = rooms
  const oldByKey = new Map(replaced.map((room) => [room.platform + ':' + room.roomId, room]))
  const seen = new Set<string>()
  const usedIds = new Set<string>()
  const next: LiveRoom[] = []
  for (const raw of Array.isArray(input) ? input : []) {
    if (!raw || typeof raw !== 'object') continue
    const value = raw as Partial<LiveRoom>
    const platform = platforms.includes(value.platform as LiveRoom['platform']) ? (value.platform as LiveRoom['platform']) : null
    const roomId = typeof value.roomId === 'string' ? value.roomId.trim() : ''
    const url = typeof value.url === 'string' ? value.url.trim() : ''
    if (!platform || !roomId || !/^https?:\/\//i.test(url)) continue
    const key = platform + ':' + roomId
    if (seen.has(key)) continue
    seen.add(key)
    // 同平台同房间号沿用本机原有 id：备份来自另一台电脑时 id 可能不同，
    // 但正在录制的任务记的是本机旧 id，沿用后不会被当成“房间被删除”而误停。
    const existing = oldByKey.get(key)
    let id = existing?.id || (typeof value.id === 'string' && value.id ? value.id : randomUUID())
    if (usedIds.has(id)) id = randomUUID()
    usedIds.add(id)
    next.push({
      id,
      platform,
      roomId,
      url,
      title: typeof value.title === 'string' ? value.title : undefined,
      autoDownload: value.autoDownload !== false,
      format: typeof value.format === 'string' ? value.format : 'mp4',
      quality: typeof value.quality === 'string' ? value.quality : undefined,
      qualities: Array.isArray(value.qualities) ? value.qualities : undefined,
      live: false,
      lastChecked: undefined
    })
  }
  rooms = next
  save()
  // 被移除的直播间必须停掉正在进行的录制并清掉自动录制占位/在途状态
  const kept = new Set(next.map((room) => room.id))
  for (const room of replaced) {
    if (kept.has(room.id)) continue
    inFlightRooms.delete(room.id)
    autoRecordClaims.delete(room.id)
    try {
      onRoomRemoved?.(room.id)
    } catch {
      /* ignore */
    }
  }
  try {
    onUpdate?.(listLiveRooms())
  } catch {
    /* ignore */
  }
  return listLiveRooms()
}

export function addLiveRoom(platform: LiveRoom['platform'], input: string): LiveRoom[] {
  platform = detectPlatform(input) || platform
  const roomId = normalizeRoomId(platform, input)
  if (!roomId) throw new Error('请输入有效的直播间号或直播间链接')
  if (rooms.some((room) => room.platform === platform && room.roomId === roomId)) {
    throw new Error('这个直播间已经在监控列表中')
  }
  rooms.push({
    id: randomUUID(),
    platform,
    roomId,
    url: /^https?:\/\//i.test(input.trim()) ? input.trim() : roomUrl(platform, roomId),
    autoDownload: false,
    format: 'mp4',
    live: false
  })
  save()
  void refreshLiveRooms(true)
  return listLiveRooms()
}

export function removeLiveRoom(id: string): LiveRoom[] {
  const removed = rooms.find((room) => room.id === id)
  rooms = rooms.filter((room) => room.id !== id)
  autoRecordClaims.delete(id)
  save()
  // 删除直播间时先停掉它正在进行的录制，否则后台会继续占带宽/磁盘直到下播
  if (removed) {
    try {
      onRoomRemoved?.(removed.id)
    } catch {
      /* ignore */
    }
  }
  return listLiveRooms()
}

export function setLiveRoomQuality(id: string, quality: string): LiveRoom[] {
  const room = rooms.find((item) => item.id === id)
  if (room) {
    room.quality = quality
    save()
  }
  return listLiveRooms()
}

export function setLiveRoomFormat(id: string, format: string): LiveRoom[] {
  const room = rooms.find((item) => item.id === id)
  if (room) {
    room.format = format
    save()
  }
  return listLiveRooms()
}

export function toggleLiveRoomAuto(id: string, autoDownload: boolean): LiveRoom[] {
  const room = rooms.find((item) => item.id === id)
  if (room) {
    room.autoDownload = autoDownload
    save()
    // 房间此刻已经在播：打开开关就立刻补一次自动录制触发，不用等下一轮检查。
    // 防重交给 index.ts 回调里的 tryClaimAutoRecord 占位与 queue.hasLiveTask 拦截。
    if (autoDownload && room.live) {
      try {
        onLive?.({ ...room })
      } catch {
        /* ignore */
      }
    }
  }
  return listLiveRooms()
}

const BILI_LABEL: Record<string, string> = {
  '30000': '杜比',
  '20000': '4K',
  '15000': '原画',
  '10000': '原画',
  '400': '蓝光',
  '250': '超清',
  '150': '高清',
  '80': '流畅'
}

async function biliQualities(roomId: string): Promise<LiveQuality[]> {
  try {
    const response = await requestBuffer(
      'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?room_id=' + roomId +
        '&protocol=0,1&format=0,1,2&codec=0,1&qn=10000&platform=web&ptype=8',
      { timeoutMs: 15000, maxBytes: 4 * 1024 * 1024, headers: { Referer: 'https://live.bilibili.com/' } }
    )
    const payload = JSON.parse(response.body.toString('utf8')) as {
      data?: { playurl_info?: { playurl?: { stream?: Array<{ format?: Array<{ codec?: Array<{ accept_qn?: number[] }> }> }> } } }
    }
    const values = new Set<number>()
    for (const stream of payload?.data?.playurl_info?.playurl?.stream ?? []) {
      for (const format of stream.format ?? []) {
        for (const codec of format.codec ?? []) {
          for (const qn of codec.accept_qn ?? []) values.add(Number(qn))
        }
      }
    }
    const qualities = [...values]
      .filter((value) => Number.isFinite(value) && value > 0)
      .sort((a, b) => b - a)
      .map((value) => ({ id: String(value), label: BILI_LABEL[String(value)] || value + 'P' }))
    return qualities.length ? qualities : Object.entries(BILI_LABEL).map(([id, label]) => ({ id, label }))
  } catch {
    return Object.entries(BILI_LABEL).map(([id, label]) => ({ id, label }))
  }
}

async function checkBilibili(room: LiveRoom): Promise<{ live: boolean; title?: string; qualities?: LiveQuality[] }> {
  const response = await requestBuffer('https://api.live.bilibili.com/room/v1/Room/get_info?room_id=' + room.roomId, {
    timeoutMs: 15000,
    maxBytes: 1024 * 1024,
    headers: { Referer: 'https://live.bilibili.com/' }
  })
  const data = JSON.parse(response.body.toString('utf8')) as { data?: { live_status?: number; title?: string } }
  return { live: Number(data?.data?.live_status) === 1, title: data?.data?.title, qualities: await biliQualities(room.roomId) }
}

const DOUYIN_LABEL: Record<string, string> = {
  FULL_HD1: '原画',
  HD1: '高清',
  SD1: '标清',
  LD1: '流畅'
}

function package_author_living(payload: { data?: { author?: { living?: boolean } } }): boolean {
  return Boolean(payload?.data?.author?.living)
}

async function checkGeneric(room: LiveRoom): Promise<{ live: boolean; title?: string; qualities?: LiveQuality[] }> {
  if (/kuaishou\.com/i.test(room.url)) {
    const principal = /\/u\/([^/?#]+)/i.exec(room.url)?.[1]
    if (principal) {
      try {
        const response = await requestBuffer(
          'https://live.kuaishou.com/live_api/liveroom/livedetail?principalId=' + principal,
          { timeoutMs: 15000, maxBytes: 2 * 1024 * 1024, headers: { Referer: room.url } }
        )
        const payload = JSON.parse(response.body.toString('utf8')) as {
          data?: { author?: { living?: boolean; name?: string } }
        }
        if (package_author_living(payload)) {
          return { live: true, title: payload.data?.author?.name || '快手直播' }
        }
      } catch {
        /* 继续页面嗅探 */
      }
    }
  }
  if (/xiaohongshu\.com|kuaishou\.com/i.test(room.url)) {
    try {
      const sniff = await sniffPage(room.url, { waitMs: 4500, timeoutMs: 30000 })
      const hasStream = [...sniff.captures, ...sniff.domUrls.map((url) => ({ url, contentType: '' }))].some((entry) =>
        /m3u8|\.flv|\.mp4|mpegurl|video\//i.test(entry.url + ' ' + entry.contentType)
      )
      if (hasStream) return { live: true, title: sniff.pageTitle || room.title }
    } catch {
      /* 继续用静态页面检测 */
    }
  }
  const response = await requestBuffer(room.url, {
    timeoutMs: 20000,
    maxBytes: 8 * 1024 * 1024,
    headers: {
      Referer: room.url,
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
    }
  })
  const html = response.body.toString('utf8')
  const titleMatch = /<title>([^<]*)<\/title>/i.exec(html)
  const title = titleMatch?.[1]?.replace(/&amp;/g, '&')
  const live =
    /直播中|正在直播|"isLive"\s*:\s*true|"live_status"\s*:\s*1|"room_status"\s*:\s*"?1"?|"status"\s*:\s*"live"/i.test(
      html
    )
  return { live: live || Boolean(title && /直播/.test(title) && !/未开播|下播/.test(title)), title }
}

async function checkDouyin(room: LiveRoom): Promise<{ live: boolean; title?: string; qualities?: LiveQuality[] }> {
  const response = await requestBuffer('https://live.douyin.com/' + room.roomId, {
    timeoutMs: 20000,
    maxBytes: 12 * 1024 * 1024,
    headers: {
      Referer: 'https://live.douyin.com/',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    }
  })
  const html = response.body
    .toString('utf8')
    .replace(/\\u0026/g, '&')
    .replace(/\\"/g, '"')
    .replace(/\\\//g, '/')
  const titleMatch = /<title>([^<]*)<\/title>/i.exec(html)
  const hasStream = html.includes('stream_url') && /flv_pull_url|hls_pull_url/.test(html)
  const roomStatus = /"room_status"\s*:\s*(\d+)/.exec(html)?.[1]
  const live = hasStream && roomStatus !== '4'
  const qualities: LiveQuality[] = []
  for (const match of html.matchAll(/"([A-Z][A-Z0-9_]{1,15})"\s*:\s*"https?:[^"]*\.flv/gi)) {
    const id = match[1].toUpperCase()
    if (!/^(FULL_HD|HD|SD|LD|BD|ORIGIN)/.test(id)) continue
    if (!qualities.some((item) => item.id === id)) {
      qualities.push({ id, label: DOUYIN_LABEL[id] || id })
    }
  }
  return { live, title: titleMatch?.[1]?.replace(/&amp;/g, '&'), qualities }
}

async function checkDouyu(room: LiveRoom): Promise<{ live: boolean; title?: string; qualities?: LiveQuality[] }> {
  const info = await douyuRoomInfo(room.roomId)
  const title = [info.nickname, info.title].filter(Boolean).join(' · ')
  let qualities = douyuQualities(info.rates)
  // betard 的 multirates 只有名字没有 rate 数值，清晰度以播放接口为准（开播时才取）
  if (info.live && !qualities.length) {
    try {
      const stream = await douyuStream(room.roomId, room.quality)
      qualities = douyuQualities(stream.rates)
    } catch {
      /* 取流失败不影响开播状态 */
    }
  }
  return { live: info.live, title: title || room.title, qualities: qualities.length ? qualities : undefined }
}

/** 单轮实际刷新：并发检查（最多 4 个房间），同一房间本轮只查一次，结束统一保存并广播 */
async function runRefresh(force: boolean): Promise<LiveRoom[]> {
  const now = Date.now()
  const targets = rooms.filter((room) => {
    if (inFlightRooms.has(room.id)) return false
    if (!force && room.lastChecked && now - room.lastChecked < 25000) return false
    return true
  })
  let cursor = 0
  const checkOne = async (room: LiveRoom): Promise<void> => {
    inFlightRooms.add(room.id)
    const wasLive = room.live
    try {
      const result =
        room.platform === 'douyin'
          ? await checkDouyin(room)
          : room.platform === 'bilibili'
            ? await checkBilibili(room)
            : room.platform === 'douyu'
              ? await checkDouyu(room)
              : await checkGeneric(room)
      // 检查期间房间可能被删除或被导入配置整体替换：只有当前列表仍然是同一个对象才写回，
      // 否则结果写到已废弃对象上，新对象的 live/title/lastChecked 会一直不更新
      if (rooms.find((item) => item.id === room.id) !== room) return
      room.live = result.live
      if (result.title) room.title = result.title
      if (result.qualities?.length) {
        room.qualities = result.qualities
        if (!room.quality || !result.qualities.some((item) => item.id === room.quality)) {
          room.quality =
            (room.platform === 'douyin'
              ? result.qualities.find((item) => item.id === 'FULL_HD1')?.id
              : result.qualities[0].id) || result.qualities[0].id
        }
      }
      room.lastChecked = Date.now()
      room.lastError = undefined
      if (room.live && !wasLive && room.autoDownload) {
        try {
          onLive?.({ ...room })
        } catch {
          /* ignore */
        }
      } else if (wasLive && !room.live) {
        // 主播下播：让正在录制的任务停止并保存，避免继续对着失效的流重连
        try {
          onLiveEnd?.({ ...room })
        } catch {
          /* ignore */
        }
      }
    } catch (err) {
      room.lastError = (err as Error).message
      room.lastChecked = Date.now()
    } finally {
      inFlightRooms.delete(room.id)
    }
  }
  const worker = async (): Promise<void> => {
    while (cursor < targets.length) {
      const room = targets[cursor++]
      await checkOne(room)
    }
  }
  // 串行检查时一轮耗时随房间数线性增长，靠后的房间开播/下播会被延迟数分钟
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, () => worker()))
  save()
  onUpdate?.(listLiveRooms())
  return listLiveRooms()
}

function startRefresh(force: boolean): Promise<LiveRoom[]> {
  const run: Promise<LiveRoom[]> = runRefresh(force).catch((err) => {
    console.warn('[live] refresh failed', err)
    return listLiveRooms()
  })
  refreshing = run
  void run.then(
    () => {
      if (refreshing === run) refreshing = null
    },
    () => {
      if (refreshing === run) refreshing = null
    }
  )
  return run
}

export async function refreshLiveRooms(force = false): Promise<LiveRoom[]> {
  if (!rooms.length) return []
  // 重入锁：30s 定时器 / 手动检查 / 添加房间 / 自动录制回调可能并发，复用同一轮避免重复触发
  if (refreshing) {
    if (!force) return refreshing
    // 强制检查排在当前轮之后，保证“立即检查”真的重新请求一次
    return refreshing.then(() => (refreshing ? refreshing : startRefresh(true)))
  }
  return startRefresh(force)
}

export function startLiveMonitor(
  liveHandler: (room: LiveRoom) => void,
  updateHandler: (rooms: LiveRoom[]) => void,
  intervalMs = 30000,
  liveEndHandler?: (room: LiveRoom) => void
): void {
  onLive = liveHandler
  onLiveEnd = liveEndHandler ?? null
  onUpdate = updateHandler
  // 启动时把 live 强制重置为 false 并清空 lastChecked：上次退出时残留的 live=true
  // 会让 off→live 的自动录制判定失效，重置后第一次检查才能真实识别开播并触发录制。
  rooms = load().map((room) => ({ ...room, format: room.format || 'mp4', live: false, lastChecked: undefined }))
  // 先把「全部视为未开播」的初始状态推给界面，避免首屏显示上次退出时的旧状态
  try {
    onUpdate(listLiveRooms())
  } catch {
    /* ignore */
  }
  checkIntervalMs = intervalMs > 0 ? intervalMs : 30000
  if (timer) clearInterval(timer)
  timer = setInterval(() => void refreshLiveRooms(false), checkIntervalMs)
  // 首次检查往后挪，别和窗口首屏抢资源（安装完自动启动时更明显）
  setTimeout(() => void refreshLiveRooms(true), 3000)
}

/** 设置页修改「直播检查间隔」后调用：有定时器时按新间隔重建 */
export function setLiveCheckIntervalSec(sec: number): void {
  const value = Number.isFinite(sec) ? Math.min(300, Math.max(15, Math.round(sec))) : 30
  checkIntervalMs = value * 1000
  if (!timer) return
  clearInterval(timer)
  timer = setInterval(() => void refreshLiveRooms(false), checkIntervalMs)
}

export function checkLiveRoomNow(id: string): Promise<LiveRoom[]> {
  const room = rooms.find((item) => item.id === id)
  if (room) room.lastChecked = 0
  return refreshLiveRooms(true)
}
