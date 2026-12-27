import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { defaultHeaders, getText } from '../util/net'
import { getGlobalPacer } from '../util/pacer'
import { parseM3u8, type HlsSegment, type MediaPlaylist } from '../media/m3u8'
import { fetchBuffer, mapLimit, parseHexIv } from './netUtil'
import {
  concatBinary,
  concatWithList,
  ffmpegArgs,
  ffmpegBin,
  mergeLiveSegments,
  muxTracks,
  remuxSingle,
  safeUnlink
} from '../ffmpeg'
import { EngineInput, EngineOutput, isAbortError, throwIfAborted } from './types'
import { isRateLimitError, parseRetryAfter, rateLimitDelay, type HttpStatusError } from '../util/retry'
import { siteMaxConnections } from '../util/siteAdaptive'

function baseHeaders(input: EngineInput): Record<string, string> {
  return defaultHeaders({
    ...(input.pageUrl ? { Referer: input.pageUrl } : {}),
    ...(input.headers ?? {})
  })
}

export async function downloadHls(input: EngineInput): Promise<EngineOutput> {
  const headers = baseHeaders(input)
  const signal = input.runtime.signal
  // 直播清单没有 ENDLIST，是不断滚动的滑动窗口：走单独的持续录制逻辑
  if (input.live) return downloadHlsLive(input, headers)
  const dir = path.join(input.tempDir, 'hls')
  fs.mkdirSync(dir, { recursive: true })
  // 断点续传：上次中断留下的完整分片直接复用，恢复任务时只补缺的那几片
  const reusable = (file: string): boolean => {
    try {
      const stat = fs.statSync(file)
      return stat.isFile() && stat.size > 0
    } catch {
      return false
    }
  }

  let currentUrl = input.variantUrl || input.url
  let text = await fetchTextWithRetry(currentUrl, headers, signal)
  let parsed = parseM3u8(text, currentUrl)
  if (parsed.type === 'master') {
    const variant = parsed.variants[0]
    if (!variant) throw new Error('没有可用的清晰度')
    input.runtime.note?.('已选择清晰度: ' + (variant.height ? variant.height + 'p' : Math.round(variant.bandwidth / 1000) + 'kbps'))
    currentUrl = variant.url
    text = await fetchTextWithRetry(currentUrl, headers, signal)
    parsed = parseM3u8(text, currentUrl)
  }
  if (parsed.type !== 'media') throw new Error('播放列表解析失败')
  const media = parsed.media
  const segments = media.segments
  const total = segments.length
  if (!total) throw new Error('播放列表中没有分片')
  const fmp4 = !!media.map
  const ext = fmp4 ? '.m4s' : '.ts'
  const pacer = getGlobalPacer(input.speedLimitKbps)
  const keyCache = new Map<string, Buffer>()
  const files: string[] = new Array(total)
  let done = 0
  let bytes = 0

  const emit = () => {
    const fraction = total > 0 ? done / total : 0
    const estimate = fraction > 0.03 ? Math.round(bytes / fraction) : 0
    input.runtime.progress(bytes, estimate, '下载分片 ' + done + '/' + total)
  }
  emit()

  // 分片并发：上限 16；站点被限流时由 siteAdaptive 自动下调
  const concurrency = siteMaxConnections(
    segments[0]?.url || currentUrl,
    Math.min(16, Math.max(4, input.connections || 8))
  )
  // 服务器忽略 Range 时会把整份文件返回来：缓存一份，后续分片直接从内存截取，避免重复下载
  const fullCache = new Map<string, Buffer>()
  const takeRange = async (url: string, range: { offset?: number; length: number }): Promise<Buffer> => {
    const start = Math.max(0, range.offset ?? 0)
    const expected = range.length
    const cached = fullCache.get(url)
    if (cached && cached.length >= start + expected) return cached.subarray(start, start + expected)
    const data = await fetchBufferWithRetry(url, headers, signal, undefined, byteRangeHeader(range))
    if (data.length === expected) return data
    if (data.length >= start + expected) {
      if (data.length <= 256 * 1024 * 1024) fullCache.set(url, data)
      return data.subarray(start, start + expected)
    }
    throw new Error('服务器返回长度与 BYTERANGE 声明不符（可能不支持区间请求）')
  }

  await mapLimit(segments, concurrency, async (seg, index) => {
    if (signal.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
    const name = 'seg-' + String(index).padStart(6, '0') + ext
    const file = path.join(dir, name)
    if (reusable(file)) {
      files[index] = file
      const size = fs.statSync(file).size
      done++
      bytes += size
      emit()
      return
    }
    let data = seg.byteRange
      ? await takeRange(seg.url, seg.byteRange)
      : await fetchBufferWithRetry(seg.url, headers, signal)
    if (seg.key && seg.key.method.toUpperCase() === 'AES-128' && seg.key.uri) {
      let key = keyCache.get(seg.key.uri)
      if (!key) {
        key = await fetchBufferWithRetry(seg.key.uri, headers, signal, 1024 * 1024)
        keyCache.set(seg.key.uri, key)
      }
      data = decrypt(data, key, seg.key.iv, seg.seq)
    }
    // 先写 .tmp 再 rename：进程中途被杀也不会留下“半片”被下次当成已完成分片复用
    const tmp = file + '.tmp'
    await fs.promises.writeFile(tmp, data)
    await fs.promises.rename(tmp, file)
    files[index] = file
    done++
    bytes += data.length
    await pacer.consume(data.length)
    emit()
  })

  if (signal.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })

  const ffmpegAvailable = !!ffmpegBin()
  const finalPath = input.savePath
  const audioPlaylistUrl = (input.audioPlaylistUrl || '').trim()
  // 分离音轨（EXT-X-MEDIA）只有 ffmpeg 在的时候才能合并；否则先给无声视频
  const needsMux = !!audioPlaylistUrl && ffmpegAvailable
  const videoTarget = needsMux ? path.join(dir, 'video.mp4') : finalPath
  // 下面每个分支都会重新赋值；先给个确定的初值，避免 TS 判定「使用前未赋值」
  let videoFile = videoTarget

  if (fmp4) {
    const all: string[] = []
    const initFile = path.join(dir, 'init.mp4')
    if (media.map && !reusable(initFile)) {
      const init = media.map.byteRange
        ? await takeRange(media.map.url, media.map.byteRange)
        : await fetchBufferWithRetry(media.map.url, headers, signal)
      const initTmp = initFile + '.tmp'
      await fs.promises.writeFile(initTmp, init)
      await fs.promises.rename(initTmp, initFile)
    }
    if (reusable(initFile)) all.push(initFile)
    all.push(...files)
    const combined = path.join(dir, 'combined.m4s')
    await concatBinary(all, combined)
    if (ffmpegAvailable) {
      try {
        await remuxSingle(combined, videoTarget)
        videoFile = videoTarget
      } catch (err) {
        input.runtime.note?.('重封装失败，保留原始分片文件: ' + (err as Error).message)
        // 换个名字，避免和 finalPath 相同导致 copyFileSync 同源同目标报错
        const fallback = finalPath.replace(/\.[a-z0-9]{1,5}$/i, '') + '.raw.mp4'
        fs.copyFileSync(combined, fallback)
        input.runtime.progress(bytes, bytes, '完成')
        return { file: fallback, totalBytes: bytes }
      }
    } else {
      fs.copyFileSync(combined, videoTarget)
      videoFile = videoTarget
    }
  } else {
    const listFile = path.join(dir, 'concat.txt')
    fs.writeFileSync(listFile, files.map((f) => "file '" + f.replace(/\\/g, '/') + "'").join('\n'), 'utf8')
    let muxed = false
    if (ffmpegAvailable) {
      try {
        await concatWithList(listFile, videoTarget, dir)
        videoFile = videoTarget
        muxed = true
      } catch (err) {
        input.runtime.note?.('合并失败，回退为 TS 拼接: ' + (err as Error).message)
      }
    }
    if (!muxed) {
      const tsPath = finalPath.replace(/\.[a-z0-9]+$/i, '') + '.ts'
      await concatBinary(files, tsPath)
      videoFile = tsPath
    }
  }

  if (!needsMux) {
    input.runtime.progress(bytes, bytes, '完成')
    return { file: videoFile, totalBytes: bytes }
  }

  // 下载分离的音轨，再与视频合并（否则成品没有声音）
  try {
    input.runtime.note?.('下载分离音轨…')
    const audioDir = path.join(dir, 'audio')
    fs.mkdirSync(audioDir, { recursive: true })
    const audioText = await fetchTextWithRetry(audioPlaylistUrl, headers, signal)
    let audioParsed = parseM3u8(audioText, audioPlaylistUrl)
    let audioBase = audioPlaylistUrl
    if (audioParsed.type === 'master') {
      const first = audioParsed.variants[0]
      if (!first) throw new Error('音轨清单里没有可用轨道')
      audioBase = first.url
      audioParsed = parseM3u8(await fetchTextWithRetry(audioBase, headers, signal), audioBase)
    }
    if (audioParsed.type !== 'media') throw new Error('音轨清单解析失败')
    const audioMedia = audioParsed.media
    const audioTotal = audioMedia.segments.length
    if (!audioTotal) throw new Error('音轨清单里没有分片')
    const audioFiles: string[] = new Array(audioTotal)
    const audioLimit = siteMaxConnections(
      audioMedia.segments[0]?.url || audioPlaylistUrl,
      Math.min(12, Math.max(4, input.connections || 8))
    )
    let audioDone = 0
    let audioBytes = 0
    await mapLimit(audioMedia.segments, audioLimit, async (seg, index) => {
      if (signal.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' })
      // 统一用 .bin：音轨可能是 ADTS / TS / fMP4，扩展名交给 ffmpeg 探测内容去判断
      const file = path.join(audioDir, 'seg-' + String(index).padStart(6, '0') + '.bin')
      if (reusable(file)) {
        audioFiles[index] = file
        const size = fs.statSync(file).size
        audioDone++
        audioBytes += size
        const estimate = Math.round((audioBytes / audioDone) * audioTotal)
        input.runtime.progress(bytes + audioBytes, bytes + estimate, '下载音轨 ' + audioDone + '/' + audioTotal)
        return
      }
      let data = seg.byteRange
        ? await takeRange(seg.url, seg.byteRange)
        : await fetchBufferWithRetry(seg.url, headers, signal)
      if (seg.key && seg.key.method.toUpperCase() === 'AES-128' && seg.key.uri) {
        let key = keyCache.get(seg.key.uri)
        if (!key) {
          key = await fetchBufferWithRetry(seg.key.uri, headers, signal, 1024 * 1024)
          keyCache.set(seg.key.uri, key)
        }
        data = decrypt(data, key, seg.key.iv, seg.seq)
      }
      const tmp = file + '.tmp'
      await fs.promises.writeFile(tmp, data)
      await fs.promises.rename(tmp, file)
      audioFiles[index] = file
      audioDone++
      audioBytes += data.length
      await pacer.consume(data.length)
      // 进度接着视频的字节数往上加，界面不会在换轨时跳回 0
      const estimate = audioDone > 0 ? Math.round((audioBytes / audioDone) * audioTotal) : 0
      input.runtime.progress(bytes + audioBytes, bytes + estimate, '下载音轨 ' + audioDone + '/' + audioTotal)
    })

    const audioParts: string[] = []
    if (audioMedia.map) {
      const initFile = path.join(audioDir, 'init.mp4')
      if (!reusable(initFile)) {
        const init = audioMedia.map.byteRange
          ? await takeRange(audioMedia.map.url, audioMedia.map.byteRange)
          : await fetchBufferWithRetry(audioMedia.map.url, headers, signal)
        const initTmp = initFile + '.tmp'
        await fs.promises.writeFile(initTmp, init)
        await fs.promises.rename(initTmp, initFile)
      }
      audioParts.push(initFile)
    }
    audioParts.push(...audioFiles)
    // 按字节拼接（ADTS / TS / fMP4 都成立），再重封装成 m4a；
    // 比 concat demuxer 稳：不依赖扩展名，也不会因为分片格式不一致而失败
    const audioCombined = path.join(dir, 'audio-combined.bin')
    await concatBinary(audioParts, audioCombined)
    const audioPath = path.join(dir, 'audio.m4a')
    try {
      await remuxSingle(audioCombined, audioPath)
    } catch {
      await ffmpegArgs(['-i', audioCombined, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', audioPath])
    }
    input.runtime.note?.('合并音视频…')
    await muxTracks(videoFile, audioPath, finalPath)
    const size = fs.statSync(finalPath).size
    input.runtime.progress(size, size, '完成')
    return { file: finalPath, totalBytes: size }
  } catch (err) {
    if (signal.aborted || isAbortError(err)) throw err
    input.runtime.note?.('分离音轨合并失败，已保留无声视频：' + (err as Error).message)
    try {
      if (path.resolve(videoFile) !== path.resolve(finalPath)) fs.copyFileSync(videoFile, finalPath)
    } catch {
      return { file: videoFile, totalBytes: statSizeOr0(videoFile) }
    }
    const size = statSizeOr0(finalPath)
    input.runtime.progress(size, size, '完成')
    return { file: finalPath, totalBytes: size }
  }
}

/**
 * HLS 直播录制。
 * 直播清单没有 ENDLIST，而是不断滚动的「滑动窗口」：每隔目标时长就会滚出新分片、
 * 老分片消失。这里持续轮询媒体清单、按 EXT-X-MEDIA-SEQUENCE 递增下载新分片，
 * 停止 / 暂停时把已录分片写成一份本地 m3u8 交给 ffmpeg 合成，再与之前几次
 * 暂停合并出的文件拼接，保证「停止即得到完整录像」。
 * 分片落在 %TEMP%\omnifetch\tasks\<id>\hls-live 下，暂停后续录可以从断点接上。
 */
async function downloadHlsLive(input: EngineInput, headers: Record<string, string>): Promise<EngineOutput> {
  const signal = input.runtime.signal
  const dir = path.join(input.tempDir, 'hls-live')
  fs.mkdirSync(dir, { recursive: true })
  const pacer = getGlobalPacer(input.speedLimitKbps)
  const keyCache = new Map<string, Buffer>()
  /** 每片时长：写本地 m3u8 时要用，重新解析清单拿不到已下分片的 EXTINF */
  const durations = new Map<number, number>()
  const statSize = (file: string): number => {
    try {
      return fs.statSync(file).size
    } catch {
      return 0
    }
  }

  // 主清单 → 媒体清单（清晰度选最高的一路，和点播逻辑一致）
  let playlistUrl = input.variantUrl || input.url
  // 分离音轨（EXT-X-MEDIA TYPE=AUDIO）：视频流本身没有声音时，必须单独录一条音轨再合并
  let audioPlaylistUrl = (input.audioPlaylistUrl || '').trim()
  let parsed = parseM3u8(await fetchTextWithRetry(playlistUrl, headers, signal), playlistUrl)
  if (parsed.type === 'master') {
    const variant = parsed.variants[0]
    if (!variant) throw new Error('主播放列表中没有可用清晰度')
    input.runtime.note?.(
      '直播清晰度: ' + (variant.height ? variant.height + 'p' : Math.round(variant.bandwidth / 1000) + 'kbps')
    )
    if (!audioPlaylistUrl && variant.audioGroup) {
      const group = parsed.renditions.filter(
        (rendition) => rendition.type === 'AUDIO' && rendition.groupId === variant.audioGroup && !!rendition.uri
      )
      const rendition = group.find((item) => item.isDefault) || group[0]
      const codecs = (variant.codecs || '').toLowerCase()
      // CODECS 里没有音频编码，说明声音在独立音轨组里
      const hasAudioCodec = /(mp4a|aac|ac-3|ec-3|opus|flac|mp3|dtsc|alac)/.test(codecs)
      // CODECS 缺省时按 HLS 常规处理：声明了独立音轨组就当作视频流不含声音
      if (rendition?.uri && (!codecs || !hasAudioCodec)) {
        audioPlaylistUrl = rendition.uri
        input.runtime.note?.('检测到分离音轨，将同时录制音频')
      }
    }
    playlistUrl = variant.url
    parsed = parseM3u8(await fetchTextWithRetry(playlistUrl, headers, signal), playlistUrl)
  }
  if (parsed.type !== 'media') throw new Error('播放列表解析失败')
  let media: MediaPlaylist = parsed.media
  const fmp4 = !!media.map
  const ext = fmp4 ? '.m4s' : '.ts'
  const segName = (seq: number): string => 'seg-' + String(seq).padStart(8, '0') + ext
  const initFile = path.join(dir, 'init.mp4')

  // 音轨清单：和视频一样可能是「清单套清单」，先解析成媒体清单
  let audioMedia: MediaPlaylist | undefined
  let audioPlaylist = audioPlaylistUrl
  if (audioPlaylistUrl) {
    try {
      let audioParsed = parseM3u8(await fetchTextWithRetry(audioPlaylistUrl, headers, signal), audioPlaylistUrl)
      if (audioParsed.type === 'master') {
        const first = audioParsed.variants[0]
        if (!first) throw new Error('音轨清单里没有可用轨道')
        audioPlaylist = first.url
        audioParsed = parseM3u8(await fetchTextWithRetry(audioPlaylist, headers, signal), audioPlaylist)
      }
      if (audioParsed.type !== 'media') throw new Error('音轨清单解析失败')
      audioMedia = audioParsed.media
    } catch (err) {
      if (signal.aborted || isAbortError(err)) throw err
      input.runtime.note?.('音轨清单加载失败，先录无声视频：' + (err as Error).message)
      audioMedia = undefined
      audioPlaylist = ''
    }
  }

  // 暂停 / 崩溃恢复：临时目录里的完整分片按序号接续
  const onDisk = new Set<number>()
  let received = 0
  let maxDiskSeq = Number.NEGATIVE_INFINITY
  for (const name of fs.readdirSync(dir)) {
    const m = /^seg-(\d+)\.(ts|m4s)$/.exec(name)
    if (!m || !name.endsWith(ext)) continue
    const seq = Number(m[1])
    const size = statSize(path.join(dir, name))
    if (size <= 0) continue
    onDisk.add(seq)
    received += size
    if (seq > maxDiskSeq) maxDiskSeq = seq
  }
  // 之前几次暂停已经合并进 savePath 的内容：续录时接着往上叠
  const baseBytes = statSize(input.savePath)
  const windowLast = media.segments[media.segments.length - 1]?.seq ?? media.mediaSequence - 1
  // 全新开始只录「现在起」的内容：从窗口尾部往前取 2 片做衔接，不把整段回看缓存重下一遍
  let nextSeq = onDisk.size > 0 ? maxDiskSeq + 1 : Math.max(media.mediaSequence, windowLast - 2)

  // 分离音轨的落盘状态：独立目录、独立序号，暂停续录时同样按序号接续
  const audioDir = path.join(dir, 'audio')
  const audioFmp4 = !!audioMedia?.map
  const audioExt = audioFmp4 ? '.m4s' : '.ts'
  const audioSegName = (seq: number): string => 'a-' + String(seq).padStart(8, '0') + audioExt
  const audioInitFile = path.join(audioDir, 'init.mp4')
  const audioDurations = new Map<number, number>()
  const audioOnDisk = new Set<number>()
  let audioReceived = 0
  let audioNextSeq = 0
  let audioWindowLast = 0
  if (audioMedia) {
    fs.mkdirSync(audioDir, { recursive: true })
    let audioMaxDiskSeq = Number.NEGATIVE_INFINITY
    for (const name of fs.readdirSync(audioDir)) {
      const m = /^a-(\d+)\.(ts|m4s)$/.exec(name)
      if (!m || !name.endsWith(audioExt)) continue
      const seq = Number(m[1])
      const size = statSize(path.join(audioDir, name))
      if (size <= 0) continue
      audioOnDisk.add(seq)
      audioReceived += size
      if (seq > audioMaxDiskSeq) audioMaxDiskSeq = seq
    }
    audioWindowLast = audioMedia.segments[audioMedia.segments.length - 1]?.seq ?? audioMedia.mediaSequence - 1
    audioNextSeq =
      audioOnDisk.size > 0 ? audioMaxDiskSeq + 1 : Math.max(audioMedia.mediaSequence, audioWindowLast - 2)
  }
  const emitLiveProgress = (): void => {
    const total = baseBytes + received + audioReceived
    input.runtime.progress(total, 0, '录制中 · 已录 ' + (total / 1024 / 1024).toFixed(1) + ' MB')
  }
  if (baseBytes + received + audioReceived > 0) emitLiveProgress()

  const fetchRangeLive = async (url: string, range: { offset?: number; length: number }): Promise<Buffer> => {
    const start = Math.max(0, range.offset ?? 0)
    try {
      const data = await fetchBufferWithRetry(url, headers, signal, undefined, byteRangeHeader(range))
      if (data.length >= range.length) return data.subarray(0, range.length)
    } catch (err) {
      if (signal.aborted) throw err
    }
    const full = await fetchBufferWithRetry(url, headers, signal)
    if (full.length < start + range.length) throw new Error('服务器返回长度与 BYTERANGE 声明不符（可能不支持区间请求）')
    return full.subarray(start, start + range.length)
  }

  const downloadSegment = async (seg: HlsSegment): Promise<void> => {
    let data = seg.byteRange
      ? await fetchRangeLive(seg.url, seg.byteRange)
      : await fetchBufferWithRetry(seg.url, headers, signal)
    if (seg.key && seg.key.method.toUpperCase() === 'AES-128' && seg.key.uri) {
      let key = keyCache.get(seg.key.uri)
      if (!key) {
        key = await fetchBufferWithRetry(seg.key.uri, headers, signal, 1024 * 1024)
        keyCache.set(seg.key.uri, key)
      }
      data = decrypt(data, key, seg.key.iv, seg.seq)
    }
    // 先写 .tmp 再 rename：进程被杀也不会留下半片被下次当成完整分片复用
    const file = path.join(dir, segName(seg.seq))
    const tmp = file + '.tmp'
    await fs.promises.writeFile(tmp, data)
    await fs.promises.rename(tmp, file)
    durations.set(seg.seq, seg.duration || media.targetDuration || 2)
    onDisk.add(seg.seq)
    received += data.length
    await pacer.consume(data.length)
    emitLiveProgress()
  }

  /** 下载一片独立音轨（与视频分片同样的续传 / AES 解密 / 限速） */
  const downloadAudioSegment = async (seg: HlsSegment): Promise<void> => {
    if (!audioMedia) return
    let data = seg.byteRange
      ? await fetchRangeLive(seg.url, seg.byteRange)
      : await fetchBufferWithRetry(seg.url, headers, signal)
    if (seg.key && seg.key.method.toUpperCase() === 'AES-128' && seg.key.uri) {
      let key = keyCache.get(seg.key.uri)
      if (!key) {
        key = await fetchBufferWithRetry(seg.key.uri, headers, signal, 1024 * 1024)
        keyCache.set(seg.key.uri, key)
      }
      data = decrypt(data, key, seg.key.iv, seg.seq)
    }
    const file = path.join(audioDir, audioSegName(seg.seq))
    const tmp = file + '.tmp'
    await fs.promises.writeFile(tmp, data)
    await fs.promises.rename(tmp, file)
    audioDurations.set(seg.seq, seg.duration || audioMedia.targetDuration || 2)
    audioOnDisk.add(seg.seq)
    audioReceived += data.length
    await pacer.consume(data.length)
    emitLiveProgress()
  }

  const ensureInit = async (): Promise<void> => {
    if (!media.map || statSize(initFile) > 0) return
    const init = media.map.byteRange
      ? await fetchRangeLive(media.map.url, media.map.byteRange)
      : await fetchBufferWithRetry(media.map.url, headers, signal)
    if (!init.length) return
    const tmp = initFile + '.tmp'
    await fs.promises.writeFile(tmp, init)
    await fs.promises.rename(tmp, initFile)
  }
  const ensureAudioInit = async (): Promise<void> => {
    if (!audioMedia?.map || statSize(audioInitFile) > 0) return
    const init = audioMedia.map.byteRange
      ? await fetchRangeLive(audioMedia.map.url, audioMedia.map.byteRange)
      : await fetchBufferWithRetry(audioMedia.map.url, headers, signal)
    if (!init.length) return
    const tmp = audioInitFile + '.tmp'
    await fs.promises.writeFile(tmp, init)
    await fs.promises.rename(tmp, audioInitFile)
  }
  await ensureInit()
  await ensureAudioInit()

  /** 把当前临时目录里的分片（含历史会话的 savePath）合并成最终文件，返回 savePath */
  const mergeRecorded = async (): Promise<EngineOutput> => {
    const listSegments = (
      folder: string,
      prefix: string,
      extName: string
    ): { name: string; seq: number }[] =>
      fs
        .readdirSync(folder)
        .map((name) => {
          const m = new RegExp('^' + prefix + '(\\d+)\\.(ts|m4s)$').exec(name)
          return m && name.endsWith(extName) ? { name, seq: Number(m[1]) } : undefined
        })
        .filter((item): item is { name: string; seq: number } => !!item)
        .sort((a, b) => a.seq - b.seq)
    const names = listSegments(dir, 'seg-', ext)
    const audioNames = fs.existsSync(audioDir) ? listSegments(audioDir, 'a-', audioExt) : []
    const base = statSize(input.savePath)
    if (!names.length) {
      if (base > 0) return { file: input.savePath, totalBytes: base }
      throw new Error('未录制到内容')
    }
    input.runtime.note?.('正在合并直播录像…')
    // 本地 m3u8 交给 ffmpeg 统一处理 TS / fMP4；比手工拼接字节可靠
    const writePlaylist = (
      folder: string,
      items: { name: string; seq: number }[],
      targetDuration: number,
      withInit: boolean,
      fileName: string,
      durationOf: Map<number, number>,
      fallbackDuration: number
    ): string => {
      const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:' + Math.max(1, Math.ceil(targetDuration || 4)),
        '#EXT-X-MEDIA-SEQUENCE:0'
      ]
      if (withInit) lines.push('#EXT-X-MAP:URI="init.mp4"')
      for (const item of items) {
        const duration = durationOf.get(item.seq) ?? fallbackDuration
        lines.push('#EXTINF:' + duration.toFixed(3) + ',')
        lines.push(item.name)
      }
      lines.push('#EXT-X-ENDLIST')
      const file = path.join(folder, fileName)
      fs.writeFileSync(file, lines.join('\n'), 'utf8')
      return file
    }
    const localList = writePlaylist(dir, names, media.targetDuration, fmp4 && statSize(initFile) > 0, 'local.m3u8', durations, media.targetDuration || 2)
    const mergedFile = path.join(dir, 'merged.mp4')
    safeUnlink(mergedFile)
    try {
      // TS 分片里的音频是 ADTS，进 MP4 前要过 aac_adtstoasc；fMP4 分片则不需要
      await ffmpegArgs(['-i', localList, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', mergedFile])
    } catch {
      try {
        await ffmpegArgs(['-i', localList, '-c', 'copy', '-movflags', '+faststart', mergedFile])
      } catch (err) {
        console.warn('[hls-live] m3u8 合并失败，退回分段合并：' + (err as Error).message)
        await mergeLiveSegments(
          names.map((item) => path.join(dir, item.name)),
          mergedFile
        )
      }
    }
    let output = mergedFile
    // 分离音轨：合并成一条音轨后与视频合流；失败则保留无声视频，录制不能因此中断
    let localAudioList = ''
    let audioMerged = ''
    let muxedFile = ''
    if (audioNames.length > 0 && ffmpegBin()) {
      try {
        localAudioList = writePlaylist(
          audioDir,
          audioNames,
          audioMedia?.targetDuration || 4,
          audioFmp4 && statSize(audioInitFile) > 0,
          'local-audio.m3u8',
          audioDurations,
          audioMedia?.targetDuration || 2
        )
        audioMerged = path.join(dir, 'audio-merged.m4a')
        safeUnlink(audioMerged)
        try {
          await ffmpegArgs(['-i', localAudioList, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', audioMerged])
        } catch {
          await ffmpegArgs(['-i', localAudioList, '-c', 'copy', '-movflags', '+faststart', audioMerged])
        }
        input.runtime.note?.('合并音视频…')
        muxedFile = path.join(dir, 'muxed.mp4')
        safeUnlink(muxedFile)
        // 显式指定视频取第一条视频轨、音频取音轨文件：即使视频流本身也带声音，也不会出现两条音轨
        await ffmpegArgs([
          '-i',
          mergedFile,
          '-i',
          audioMerged,
          '-c',
          'copy',
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-movflags',
          '+faststart',
          muxedFile
        ])
        output = muxedFile
      } catch (err) {
        console.warn('[hls-live] 音轨合并失败，保留无声视频：' + (err as Error).message)
        input.runtime.note?.('音轨合并失败，已保存无声视频：' + (err as Error).message)
      }
    }
    if (base > 0) {
      input.runtime.note?.('与之前的录制内容合并…')
      const combined = path.join(dir, 'combined.mp4')
      await mergeLiveSegments([input.savePath, output], combined)
      output = combined
    }
    // 覆盖 savePath：先写同目录临时文件再改名，避免中途失败把已有录像弄丢
    const tmpTarget = input.savePath + '.live-tmp'
    try {
      fs.copyFileSync(output, tmpTarget)
      fs.renameSync(tmpTarget, input.savePath)
    } catch (err) {
      console.warn('[hls-live] 写入最终文件失败，直接覆盖：' + (err as Error).message)
      fs.copyFileSync(output, input.savePath)
    }
    // 已并入 savePath 的分片才能删：合并失败时保留，下次继续还能接着用
    for (const item of names) safeUnlink(path.join(dir, item.name))
    for (const item of audioNames) safeUnlink(path.join(audioDir, item.name))
    safeUnlink(localList)
    safeUnlink(localAudioList)
    safeUnlink(mergedFile)
    safeUnlink(audioMerged)
    safeUnlink(muxedFile)
    safeUnlink(path.join(dir, 'combined.mp4'))
    safeUnlink(initFile)
    safeUnlink(audioInitFile)
    const total = statSize(input.savePath)
    input.runtime.progress(total, 0, '录制中')
    return { file: input.savePath, totalBytes: base + received }
  }

  let failure: Error | undefined
  let lastError: Error | undefined
  let emptyRounds = 0
  let audioEmptyRounds = 0
  try {
    for (;;) {
      throwIfAborted(signal)
      let fresh = 0
      try {
        for (const seg of media.segments) {
          throwIfAborted(signal)
          if (seg.seq < nextSeq) continue
          if (onDisk.has(seg.seq)) {
            nextSeq = seg.seq + 1
            continue
          }
          try {
            await downloadSegment(seg)
            fresh++
          } catch (err) {
            if (signal.aborted || isAbortError(err)) throw err
            const status = (err as HttpStatusError).httpStatus
            // 滑动窗口里过旧的分片可能已被 CDN 删除：跳过，不要因此中断整场录制
            if (status === 404 || status === 410) {
              input.runtime.note?.('跳过已过期的直播分片 #' + seg.seq)
              nextSeq = seg.seq + 1
              continue
            }
            throw err
          }
          nextSeq = seg.seq + 1
        }
        lastError = undefined
        emptyRounds = 0
      } catch (err) {
        if (signal.aborted || isAbortError(err)) throw err
        lastError = err as Error
        if (fresh > 0) emptyRounds = 0
        emptyRounds++
        if (emptyRounds >= 4) {
          failure = new Error('直播流拉取失败：' + (lastError.message || '未知错误'))
          break
        }
      }
      // 独立音轨：失败不打断视频录制；连续失败就放弃音轨，改为无声录制
      if (audioMedia) {
        try {
          for (const seg of audioMedia.segments) {
            throwIfAborted(signal)
            if (seg.seq < audioNextSeq) continue
            if (audioOnDisk.has(seg.seq)) {
              audioNextSeq = seg.seq + 1
              continue
            }
            try {
              await downloadAudioSegment(seg)
            } catch (err) {
              if (signal.aborted || isAbortError(err)) throw err
              const status = (err as HttpStatusError).httpStatus
              if (status === 404 || status === 410) {
                input.runtime.note?.('跳过已过期的直播音频分片 #' + seg.seq)
                audioNextSeq = seg.seq + 1
                continue
              }
              throw err
            }
            audioNextSeq = seg.seq + 1
          }
          audioEmptyRounds = 0
        } catch (err) {
          if (signal.aborted || isAbortError(err)) throw err
          audioEmptyRounds++
          if (audioEmptyRounds >= 4) {
            input.runtime.note?.('音频轨连续拉取失败，已切换为无声录制：' + ((err as Error).message || '未知错误'))
            audioMedia = undefined
          }
        }
      }
      if (media.endList) break
      // 按目标时长一半刷新；最长 6 秒，避免清单里一个分片都没有时空转
      await waitAbort(signal, Math.min(6000, Math.max(1200, Math.round((media.targetDuration || 4) * 500))))
      throwIfAborted(signal)
      try {
        const nextText = await fetchTextWithRetry(playlistUrl, headers, signal)
        const nextParsed = parseM3u8(nextText, playlistUrl)
        if (nextParsed.type === 'media') media = nextParsed.media
      } catch (err) {
        if (signal.aborted || isAbortError(err)) throw err
        lastError = err as Error
        emptyRounds++
        if (emptyRounds >= 4 && received === 0) {
          failure = new Error('直播播放列表刷新失败：' + (lastError.message || '未知错误'))
          break
        }
      }
      // 音轨清单同样持续刷新；失败就留着旧窗口，下轮再试
      if (audioMedia && audioPlaylist) {
        try {
          const nextAudioText = await fetchTextWithRetry(audioPlaylist, headers, signal)
          const nextAudioParsed = parseM3u8(nextAudioText, audioPlaylist)
          if (nextAudioParsed.type === 'media') audioMedia = nextAudioParsed.media
        } catch (err) {
          if (signal.aborted || isAbortError(err)) throw err
        }
      }
    }
  } catch (err) {
    if (!signal.aborted && !isAbortError(err)) failure = err as Error
  }

  // 不管是暂停、停止、流结束还是出错，先把手上的分片合并落盘（用户点了停止就必须有文件）
  let merged: EngineOutput | undefined
  let mergeError: Error | undefined
  try {
    merged = await mergeRecorded()
  } catch (err) {
    mergeError = err as Error
  }
  throwIfAborted(signal)
  if (failure) throw failure
  if (mergeError) throw mergeError
  return merged as EngineOutput
}

/** 可被 abort 打断的 sleep：暂停/停止时不用等满一个刷新周期 */
function waitAbort(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    let timer: NodeJS.Timeout | undefined
    const onAbort = (): void => {
      if (timer) clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function statSizeOr0(file: string): number {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

function abortError(): Error {
  return Object.assign(new Error('ABORTED'), { name: 'AbortError' })
}

async function fetchTextWithRetry(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<string> {
  let lastErr: Error | null = null
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      // 必须把 signal 传到网络层：否则暂停/取消要等最长的 30 秒超时 + 重试才生效
      const res = await getText(url, { headers, timeoutMs: 30000, signal })
      if (res.status >= 400 || !res.text.includes('#EXTM3U')) {
        // 429/503：刷新播放列表也可能被限流，按 Retry-After 稍等再试（最多 10 秒，避免直播刷新卡太久）
        if ((res.status === 429 || res.status === 503) && attempt < 4) {
          const delay = Math.min(10_000, rateLimitDelay(parseRetryAfter(res.headers['retry-after']), attempt))
          await waitAbort(signal, delay)
          if (signal.aborted) throw abortError()
          continue
        }
        throw new Error('播放列表 HTTP ' + res.status)
      }
      return res.text
    } catch (err) {
      lastErr = err as Error
      if (signal.aborted) throw abortError()
      if (attempt >= 4) break
      await waitAbort(signal, 400 * attempt)
      if (signal.aborted) throw abortError()
    }
  }
  throw lastErr ?? new Error('播放列表获取失败')
}

async function fetchBufferWithRetry(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxBytes?: number,
  range?: string
): Promise<Buffer> {
  let lastErr: Error | null = null
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      return await fetchBuffer(url, headers, signal, maxBytes, undefined, range)
    } catch (err) {
      if (signal.aborted) throw abortError()
      lastErr = err as Error
      // 分片被限流：按 Retry-After / 指数退避多试几次，别让一个 429 打断整场合并
      if (isRateLimitError(err) && attempt < 6) {
        await waitAbort(signal, rateLimitDelay((err as HttpStatusError).retryAfterMs ?? 0, attempt))
        if (signal.aborted) throw abortError()
        continue
      }
      if (attempt >= 3) break
      await waitAbort(signal, 300 * attempt)
      if (signal.aborted) throw abortError()
    }
  }
  throw lastErr ?? new Error('分片下载失败')
}

/**
 * #EXT-X-BYTERANGE：多个「分片」其实是同一个文件的不同区间。
 * 不带 Range 会把整个文件下 N 遍并拼接到一起，文件必然损坏，所以必须显式请求区间。
 */
function byteRangeHeader(range: { offset?: number; length: number } | undefined): string | undefined {
  if (!range || !range.length) return undefined
  const start = Math.max(0, range.offset ?? 0)
  return 'bytes=' + start + '-' + (start + range.length - 1)
}

function decrypt(data: Buffer, key: Buffer, ivHex: string | undefined, seq: number): Buffer {
  const iv = parseHexIv(ivHex, seq)
  try {
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv)
    return Buffer.concat([decipher.update(data), decipher.final()])
  } catch {
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv)
    decipher.setAutoPadding(false)
    return Buffer.concat([decipher.update(data), decipher.final()])
  }
}
