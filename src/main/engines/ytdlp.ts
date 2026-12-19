import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ffmpegBin, runProcess } from '../ffmpeg'
import { resolveBin } from '../paths'
import { jsRuntimeArgs } from '../runtime'
import { EngineOutput, throwIfAborted } from './types'
import type { DownloadRuntime } from './types'

export function ytdlpBin(): string {
  // 在线更新的内核优先（放在 userData/core-update，避免写安装目录）
  try {
    const { resolveActiveCoreBin } = require('../coreUpdater') as typeof import('../coreUpdater')
    const active = resolveActiveCoreBin()
    if (active) return active
  } catch {
    /* 忽略：回退内置 */
  }
  return resolveBin(process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
}

export interface YtdlpFormat {
  format_id: string
  ext?: string
  vcodec?: string
  acodec?: string
  height?: number
  width?: number
  fps?: number
  filesize?: number
  filesize_approx?: number
  tbr?: number
  format_note?: string
  protocol?: string
}

export interface YtdlpSubtitle {
  ext?: string
  url?: string
  name?: string
}

export interface YtdlpInfo {
  id?: string
  title?: string
  duration?: number
  thumbnail?: string
  uploader?: string
  extractor?: string
  webpage_url?: string
  original_url?: string
  formats?: YtdlpFormat[]
  entries?: YtdlpInfo[]
  _type?: string
  is_live?: boolean
  live_status?: string
  /** 人工字幕 / 自动字幕：语言 → 各格式的直链 */
  subtitles?: Record<string, YtdlpSubtitle[]>
  automatic_captions?: Record<string, YtdlpSubtitle[]>
}

export const YTDLP_BASE_ARGS = [
  '--no-warnings',
  '--no-playlist',
  '--no-check-certificates',
  '--socket-timeout',
  '20',
  '--retries',
  '1',
  '--force-ipv4'
]

export async function ytdlpProbeDetailed(
  url: string,
  cookiesFile?: string,
  timeoutMs = 45000,
  signal?: AbortSignal,
  browser?: string
): Promise<{ info: YtdlpInfo | null; error: string }> {
  const bin = ytdlpBin()
  if (!bin) return { info: null, error: '未找到 yt-dlp' }
  const args = ['--dump-single-json', '--skip-download', ...YTDLP_BASE_ARGS, ...jsRuntimeArgs(), '--remote-components', 'ejs:github']
  if (browser) args.push('--cookies-from-browser', browser)
  else if (cookiesFile) args.push('--cookies', cookiesFile)
  args.push(url)
  const res = await runProcessWithTimeout(bin, args, timeoutMs, signal)
  if (res.code !== 0) {
    const error = (res.stderr || res.stdout || '').split(/\r?\n/).filter(Boolean).slice(-1)[0] || 'yt-dlp 解析失败'
    return { info: null, error }
  }
  try {
    return { info: JSON.parse(res.stdout) as YtdlpInfo, error: '' }
  } catch {
    return { info: null, error: 'yt-dlp 返回内容无法解析' }
  }
}

export async function ytdlpProbe(
  url: string,
  cookiesFile?: string,
  timeoutMs = 45000,
  signal?: AbortSignal,
  browser?: string
): Promise<YtdlpInfo | null> {
  return (await ytdlpProbeDetailed(url, cookiesFile, timeoutMs, signal, browser)).info
}

function runProcessWithTimeout(
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    let done = false
    const onAbort = () => {
      if (done) return
      done = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      resolve({ code: -1, stdout, stderr })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      done = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      resolve({ code: -1, stdout, stderr })
    }, timeoutMs)
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
      if (stderr.length > 200000) stderr = stderr.slice(-100000)
    })
    child.on('error', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr })
    })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })
}

export interface YtdlpDownloadOptions {
  url: string
  formatId?: string
  savePath: string
  tempDir: string
  cookiesFile?: string
  runtime: DownloadRuntime
  /** 并发分片数（HLS/DASH 源提速明显，直播保持串行） */
  connections?: number
  /** 全局限速（KB/s，0 表示不限）：外部分片由 yt-dlp 自己限速 */
  speedLimitKbps?: number
  /** 只下载指定片段（秒） */
  clip?: { start: number; end: number }
}

export async function downloadYtdlp(opts: YtdlpDownloadOptions): Promise<EngineOutput> {
  const bin = ytdlpBin()
  if (!bin) throw new Error('未找到 yt-dlp')
  fs.mkdirSync(opts.tempDir, { recursive: true })
  // 清理上次运行残留的 media.*：暂停/取消后 tempDir 会保留旧产物，混进来会被误当成新结果
  try {
    for (const name of fs.readdirSync(opts.tempDir)) {
      if (!/^media[.-]/.test(name)) continue
      try {
        fs.rmSync(path.join(opts.tempDir, name), { force: true, recursive: true })
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  // 本次运行使用唯一前缀：即使存在残留/并发，也只认本次生成的文件（含 .part 与分片）
  const runTag = randomUUID().slice(0, 8)
  const outputPrefix = 'media-' + runTag + '.'
  const outputTemplate = path.join(opts.tempDir, 'media-' + runTag + '.%(ext)s')
  // 直播 / FLV 流必须串行录制，并发分片会打乱时间轴
  const liveLike = /live\.|\.flv(\?|$)|live-bvc|pull-[a-z0-9-]+\.douyincdn/i.test(opts.url)
  const concurrency = liveLike ? 1 : Math.max(1, Math.min(16, opts.connections ?? 8))
  const args = [
    opts.url,
    '--no-playlist',
    '--newline',
    '--no-warnings',
    ...jsRuntimeArgs(),
    '--remote-components',
    'ejs:github',
    '--no-check-certificates',
    '--socket-timeout',
    '30',
    '--retries',
    '3',
    '--fragment-retries',
    '5',
    '--concurrent-fragments',
    String(concurrency),
    '--allow-unplayable-formats',
    '--progress-template',
    'PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s',
    '-o',
    outputTemplate
  ]
  const ffmpeg = ffmpegBin()
  if (ffmpeg) args.push('--ffmpeg-location', path.dirname(ffmpeg))
  if (opts.formatId) args.push('-f', opts.formatId)
  else args.push('-f', 'bv*+ba/b')
  if (opts.cookiesFile) args.push('--cookies', opts.cookiesFile)
  // yt-dlp 在独立进程里下载，主进程的 Pacer 管不到它，因此把限速同时交给 yt-dlp
  if (opts.speedLimitKbps && opts.speedLimitKbps > 0) {
    args.push('--limit-rate', String(Math.max(1, Math.round(opts.speedLimitKbps))) + 'K')
  }
  if (opts.clip && opts.clip.end > opts.clip.start) {
    const hms = (value: number) => {
      const total = Math.max(0, Math.floor(value))
      const h = Math.floor(total / 3600)
      const m = Math.floor((total % 3600) / 60)
      const s = total % 60
      return [h, m, s].map((part) => String(part).padStart(2, '0')).join(':')
    }
    args.push('--download-sections', '*' + hms(opts.clip.start) + '-' + hms(opts.clip.end), '--force-keyframes-at-cuts')
  }

  let lastEmit = 0
  let received = 0
  let total = 0

  await new Promise<void>((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true })
    let stderrTail = ''
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      reject(Object.assign(new Error('ABORTED'), { name: 'AbortError' }))
    }
    opts.runtime.signal.addEventListener('abort', onAbort, { once: true })

    const parseLine = (line: string) => {
      if (!line.startsWith('PROG|')) return
      const parts = line.split('|')
      const downloaded = Number(parts[1])
      const knownTotal = Number(parts[2]) || Number(parts[3])
      if (Number.isFinite(downloaded)) received = downloaded
      if (Number.isFinite(knownTotal) && knownTotal > 0) total = knownTotal
      const now = Date.now()
      if (now - lastEmit > 250) {
        lastEmit = now
        opts.runtime.progress(received, total, '下载中')
      }
    }

    let buffer = ''
    child.stdout.on('data', (d: Buffer) => {
      buffer += d.toString('utf8')
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) parseLine(line.trim())
    })
    child.stderr.on('data', (d: Buffer) => {
      stderrTail += d.toString('utf8')
      if (stderrTail.length > 20000) stderrTail = stderrTail.slice(-10000)
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      opts.runtime.signal.removeEventListener('abort', onAbort)
      if (code === 0) resolve()
      else reject(new Error('yt-dlp 退出码 ' + code + (stderrTail ? '：' + stderrTail.split(/\r?\n/).slice(-3).join(' ') : '')))
    })
  })

  throwIfAborted(opts.runtime.signal)
  const files = fs
    .readdirSync(opts.tempDir)
    .filter(
      (f) => f.startsWith(outputPrefix) && !f.includes('.part') && !f.includes('Frag') && !f.endsWith('.ytdl')
    )
  if (!files.length) throw new Error('yt-dlp 未产生输出文件')
  // 优先成品（合并后的文件），排除 media-xxxx.f137.mp4 这类分片；再按体积取最大
  const merged = files.filter((f) => !/\.f\d+\.[a-z0-9]+$/i.test(f))
  const candidates = merged.length ? merged : files
  let picked = candidates[0]
  let best = -1
  for (const f of candidates) {
    const size = fs.statSync(path.join(opts.tempDir, f)).size
    if (size > best) {
      best = size
      picked = f
    }
  }
  const src = path.join(opts.tempDir, picked)
  const ext = path.extname(picked).replace('.', '') || 'mp4'
  const target = opts.savePath.replace(/\.[a-z0-9]{1,5}$/i, '') + '.' + ext
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    fs.renameSync(src, target)
  } catch {
    fs.copyFileSync(src, target)
  }
  opts.runtime.progress(best, best, '完成')
  return { file: target, totalBytes: best }
}
