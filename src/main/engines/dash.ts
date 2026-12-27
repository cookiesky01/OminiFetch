import fs from 'node:fs'
import path from 'node:path'
import { defaultHeaders, getText } from '../util/net'
import { getGlobalPacer } from '../util/pacer'
import { parseMpd, DashRepresentation } from '../media/mpd'
import { concatBinary, ffmpegBin, muxTracks, remuxSingle } from '../ffmpeg'
import { fetchBuffer, mapLimit, sleep } from './netUtil'
import { EngineInput, EngineOutput } from './types'
import { isRateLimitError, rateLimitDelay, type HttpStatusError } from '../util/retry'
import { siteMaxConnections } from '../util/siteAdaptive'

export async function downloadDash(input: EngineInput): Promise<EngineOutput> {
  const headers = defaultHeaders({
    ...(input.pageUrl ? { Referer: input.pageUrl } : {}),
    ...(input.headers ?? {})
  })
  const signal = input.runtime.signal
  const dir = path.join(input.tempDir, 'dash')
  fs.mkdirSync(dir, { recursive: true })
  input.runtime.progress(0, 0, '读取清单')

  const res = await getText(input.url, { headers, timeoutMs: 30000, signal })
  if (res.status >= 400) throw new Error('MPD 请求失败 HTTP ' + res.status)
  const manifest = parseMpd(res.text, input.url)
  for (const w of manifest.warnings) input.runtime.note?.(w)

  let videoIndex = 0
  let audioIndex = 0
  if (input.formatHint && /^dash:/.test(input.formatHint)) {
    const m = /^dash:(\d+):(\d+)$/.exec(input.formatHint)
    if (m) {
      videoIndex = Number(m[1])
      audioIndex = Number(m[2])
    }
  }
  const videoRep = manifest.video[videoIndex] ?? manifest.video[0]
  const audioRep = manifest.audio[audioIndex] ?? manifest.audio[0]
  if (!videoRep && !audioRep) throw new Error('清单中没有可用轨道')

  const pacer = getGlobalPacer(input.speedLimitKbps)
  let downloaded = 0
  let estimatedTotal = 0
  let doneSeg = 0
  const totalSegments = (videoRep?.segments.length ?? 0) + (audioRep?.segments.length ?? 0)

  const emit = (stage = '下载分片') => input.runtime.progress(downloaded, estimatedTotal, stage)

  // 断点续传：上次中断留下的分片直接复用，恢复任务时只补缺的片段
  const reusable = (file: string): boolean => {
    try {
      const stat = fs.statSync(file)
      return stat.isFile() && stat.size > 0
    } catch {
      return false
    }
  }

  const downloadRep = async (rep: DashRepresentation, tag: string): Promise<string> => {
    const files: string[] = []
    if (rep.init) {
      const initFile = path.join(dir, tag + '-init.mp4')
      if (!reusable(initFile)) {
        const initData = await fetchWithRetry(rep.init, headers, signal)
        const initTmp = initFile + '.tmp'
        await fs.promises.writeFile(initTmp, initData)
        await fs.promises.rename(initTmp, initFile)
      }
      files.push(initFile)
      downloaded += fs.statSync(initFile).size
      emit()
    }
    const segFiles: string[] = new Array(rep.segments.length)
    // 音视频双轨并行后，每条轨道都能吃满分片并发；站点被限流时自动下调
    const concurrency = siteMaxConnections(
      rep.segments[0] || input.url,
      Math.min(16, Math.max(4, input.connections || 8))
    )
    await mapLimit(rep.segments, concurrency, async (url, index) => {
      if (signal.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
      const file = path.join(dir, tag + '-' + String(index).padStart(6, '0') + '.m4s')
      if (reusable(file)) {
        segFiles[index] = file
        downloaded += fs.statSync(file).size
        doneSeg++
        emit()
        return
      }
      const data = await fetchWithRetry(url, headers, signal)
      const tmp = file + '.tmp'
      await fs.promises.writeFile(tmp, data)
      await fs.promises.rename(tmp, file)
      segFiles[index] = file
      downloaded += data.length
      doneSeg++
      await pacer.consume(data.length)
      if (doneSeg >= 2 && totalSegments > 0) {
        // 用已完成分片的平均字节数估算总体积，进度条不会一直停在 0
        estimatedTotal = Math.max(estimatedTotal, Math.round((downloaded / doneSeg) * totalSegments))
      }
      emit()
    })
    for (const f of segFiles) if (f) files.push(f)
    const combined = path.join(dir, tag + '.mp4')
    await concatBinary(files, combined)
    return combined
  }

  // 音视频双轨并行拉取：DASH 源通常就是两条独立轨道，串行会白等一轮往返
  const [videoFile, audioFile] = await Promise.all([
    videoRep ? downloadRep(videoRep, 'video') : Promise.resolve(undefined),
    audioRep ? downloadRep(audioRep, 'audio') : Promise.resolve(undefined)
  ])
  if (signal.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })

  input.runtime.progress(downloaded, downloaded, '合并音视频')
  if (ffmpegBin()) {
    if (videoFile) {
      await muxTracks(videoFile, audioFile, input.savePath)
    } else if (audioFile) {
      await remuxSingle(audioFile, input.savePath)
    } else {
      throw new Error('没有可合并的轨道')
    }
  } else {
    const fallback = videoFile ?? audioFile
    if (!fallback) throw new Error('没有可合并的轨道')
    fs.copyFileSync(fallback, input.savePath)
  }
  const size = fs.statSync(input.savePath).size
  input.runtime.progress(size, size, '完成')
  return { file: input.savePath, totalBytes: size }
}

async function fetchWithRetry(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Buffer> {
  let lastErr: Error | null = null
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      return await fetchBuffer(url, headers, signal)
    } catch (err) {
      if (signal.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
      lastErr = err as Error
      // 限流（429/503）按 Retry-After / 指数退避重试；普通错误只在 3 次内快速重试
      if (isRateLimitError(err) && attempt < 6) {
        await sleep(rateLimitDelay((err as HttpStatusError).retryAfterMs ?? 0, attempt), signal)
        if (signal.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
        continue
      }
      if (attempt >= 3) break
      await sleep(300 * attempt, signal)
      if (signal.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
    }
  }
  throw lastErr ?? new Error('分片下载失败')
}
