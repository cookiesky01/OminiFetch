import type { Kind, TaskStatus } from '../../shared/types'
import type { IconName } from './icons'

export function prettyVersion(version?: string): string {
  if (!version) return ''
  return version.replace(/-alpha\.?(\d*)/i, ' α$1').replace(/-beta\.?(\d*)/i, ' β$1').replace(/-rc\.?(\d*)/i, ' RC$1')
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '大小未知'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let n = bytes
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return (n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + units[i]
}

export function formatSpeed(bps?: number): string {
  if (!bps || bps <= 0) return '—'
  return formatBytes(bps) + '/s'
}

export function formatDuration(seconds?: number): string {
  if (!seconds || seconds <= 0) return ''
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const pad = (v: number) => String(v).padStart(2, '0')
  return h > 0 ? h + ':' + pad(m) + ':' + pad(sec) : m + ':' + pad(sec)
}

export function formatEta(seconds?: number): string {
  if (!seconds || seconds <= 0) return '—'
  if (seconds < 60) return Math.round(seconds) + ' 秒'
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分 ' + Math.round(seconds % 60) + ' 秒'
  return Math.floor(seconds / 3600) + ' 时 ' + Math.floor((seconds % 3600) / 60) + ' 分'
}

export function formatTime(ts?: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const pad = (v: number) => String(v).padStart(2, '0')
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}

export const KIND_LABEL: Record<Kind, string> = {
  video: '视频',
  audio: '音频',
  image: '图片',
  document: '文档',
  code: '代码',
  archive: '压缩包',
  netdisk: '网盘资源',
  subtitle: '字幕',
  other: '其他'
}

export const KIND_ORDER: Kind[] = ['video', 'audio', 'image', 'document', 'code', 'archive', 'netdisk', 'subtitle', 'other']

export function kindIcon(kind: Kind): IconName {
  const map: Record<Kind, IconName> = {
    video: 'film',
    audio: 'music',
    image: 'image',
    document: 'file',
    code: 'code',
    archive: 'archive',
    netdisk: 'cloud',
    subtitle: 'subtitle',
    other: 'box'
  }
  return map[kind]
}

export function kindBadge(kind: Kind): string {
  return 'badge badge-' + kind
}

export function statusLabel(status: TaskStatus): string {
  const map: Record<TaskStatus, string> = {
    queued: '排队中',
    downloading: '下载中',
    paused: '已暂停',
    merging: '合并中',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消'
  }
  return map[status] ?? status
}

export function statusClass(status: TaskStatus): string {
  return 'badge-status status-' + status
}

export function shortHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}
