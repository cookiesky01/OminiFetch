import { net } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { Pacer, getGlobalPacer } from '../util/pacer'
import { PARTITION } from '../util/constants'
import { defaultHeaders, header, requestBuffer } from '../util/net'
import { rmrf, statSize } from '../util/fsx'
import { EngineInput, EngineOutput, isAbortError, throwIfAborted } from './types'
import { nodeRangeStream, shouldFallbackNetworkError } from '../util/nodefetch'
import { mergeLiveSegments } from '../ffmpeg'
import {
  isRateLimitError,
  isRateLimitStatus,
  parseRetryAfter,
  rateLimitDelay,
  type HttpStatusError
} from '../util/retry'
import { noteSiteRateLimit, noteSiteSuccess, siteMaxConnections } from '../util/siteAdaptive'

/** 小于这个体积不值得开多连接（连接建立开销大于收益） */
const MULTI_MIN_BYTES = 1024 * 1024
/** 分片块大小上下限：按文件大小与连接数自适应，中等文件也能吃满连接 */
const PART_CHUNK_MIN = 256 * 1024
const PART_CHUNK_MAX = 8 * 1024 * 1024
const PART_MAX_CHUNKS = 4096
const PART_RETRY = 2
/** 被限流（429/503）时单个分片允许的重试次数：等得久一点，但别无限重试 */
const PART_RATE_LIMIT_RETRY = 6
const PROGRESS_INTERVAL = 250

/** 判断 .part 的分片进度：没有进度文件视为完整单流文件；有则按已写字节判断 */
function partProgressState(progressFile: string, total: number): 'missing' | 'complete' | 'incomplete' {
  try {
    const saved = JSON.parse(fs.readFileSync(progressFile, 'utf8')) as {
      total?: number
      parts?: Array<{ start: number; end?: number; written: number }>
    }
    if (saved.total !== total || !Array.isArray(saved.parts) || !saved.parts.length) return 'incomplete'
    let written = 0
    for (const part of saved.parts) {
      const end = Number.isFinite(part.end) ? Number(part.end) : Number(part.start) - 1
      const length = Math.max(0, end - Number(part.start) + 1)
      written += Math.min(length, Math.max(0, Number(part.written) || 0))
    }
    return written >= total ? 'complete' : 'incomplete'
  } catch {
    return 'missing'
  }
}

export interface ProbeResult {
  size: number
  ranges: boolean
  contentType: string
  fileName: string
}

export function fileNameFromDisposition(value: string): string {
  if (!value) return ''
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value)
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''))
    } catch {
      return star[1].trim()
    }
  }
  const m = /filename\s*=\s*"?([^";]+)"?/i.exec(value)
  return m ? m[1].trim() : ''
}

export async function probeUrl(url: string, headers?: Record<string, string>): Promise<ProbeResult> {
  // 下载只关心原始字节：禁用压缩，content-length 才和落盘大小一致
  const common = { ...defaultHeaders(headers), 'Accept-Encoding': 'identity' }
  try {
    const head = await requestBuffer(url, { method: 'HEAD', headers: common, timeoutMs: 15000, maxBytes: 1024 })
    const size = Number(header(head.headers, 'content-length')) || 0
    const ranges = /bytes/i.test(header(head.headers, 'accept-ranges'))
    const contentType = header(head.headers, 'content-type')
    const fileName = fileNameFromDisposition(header(head.headers, 'content-disposition'))
    if (size > 0 || ranges) return { size, ranges, contentType, fileName }
  } catch {
    /* HEAD 可能被拒绝，继续用 Range 探测 */
  }
  const res = await requestBuffer(url, {
    headers: { ...common, Range: 'bytes=0-0' },
    timeoutMs: 20000,
    maxBytes: 4096
  })
  const contentRange = header(res.headers, 'content-range')
  const m = /\/(\d+)$/.exec(contentRange)
  const size = m ? Number(m[1]) : Number(header(res.headers, 'content-length')) || 0
  const ranges = res.status === 206 || /bytes/i.test(header(res.headers, 'accept-ranges'))
  return {
    size,
    ranges,
    contentType: header(res.headers, 'content-type'),
    fileName: fileNameFromDisposition(header(res.headers, 'content-disposition'))
  }
}

interface RangePart {
  index: number
  start: number
  /** 原始结束位置（不变） */
  end: number
  /** 当前需要下到的位置：被其他连接「窃取」后半段时会变小 */
  stopAt: number
  /** 相对 start 已写字节 */
  written: number
  active: boolean
  done: boolean
}

/**
 * 分片策略：自适应块大小 + 动态分配 + 工作窃取（参考 Mister Download Manager）。
 * 1. 块大小按「文件总大小 / (连接数 × 6)」推算，并夹在 256KB–8MB：
 *    小文件也能切出足够多的块，让所有连接同时开工；大文件块更大，减少请求开销；
 * 2. 所有连接共享一个块队列，先下完的先领下一块；
 * 3. 当没有新块可领、但还有人的剩余量很大时，空闲连接把那段剩余劈一半接手，
 *    慢连接不会拖住整批任务。
 */
function buildParts(total: number, connections: number): RangePart[] {
  const workers = Math.max(1, Math.min(32, connections || 1))
  const target = Math.ceil(total / (workers * 6))
  const chunkSize = Math.min(PART_CHUNK_MAX, Math.max(PART_CHUNK_MIN, target))
  const count = Math.max(1, Math.min(PART_MAX_CHUNKS, Math.ceil(total / chunkSize)))
  const size = Math.ceil(total / count)
  const parts: RangePart[] = []
  for (let i = 0; i < count; i++) {
    const start = i * size
    const end = Math.min(total - 1, start + size - 1)
    if (start > end) break
    parts.push({
      index: i,
      start,
      end,
      stopAt: end,
      written: 0,
      active: false,
      done: false
    })
  }
  return parts
}

async function rankCandidateUrls(
  urls: string[],
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<string[]> {
  const unique = [...new Set(urls.filter((url) => typeof url === 'string' && /^https?:/i.test(url)))]
  if (unique.length <= 1) return unique
  const probes = await Promise.all(
    unique.map(async (url) => {
      if (signal?.aborted) return { url, score: -1 }
      const t0 = Date.now()
      try {
        const res = await requestBuffer(url, {
          headers: { ...headers, Range: 'bytes=0-1048575' },
          timeoutMs: 4500,
          maxBytes: 1024 * 1024,
          signal
        })
        return { url, score: res.status < 400 ? res.body.length / Math.max(Date.now() - t0, 1) : -1 }
      } catch {
        return { url, score: -1 }
      }
    })
  )
  return probes.sort((a, b) => b.score - a.score).map((item) => item.url)
}

/** 多连接分片下载（直链与普通下载共用） */
async function downloadWithParts(
  input: EngineInput,
  total: number,
  headers: Record<string, string>,
  pacer: Pacer,
  urls: string[] = [input.url]
): Promise<EngineOutput> {
  const { runtime } = input
  let parts = buildParts(total, input.connections)
  // 工作窃取阈值：不小于最小块的一半，且不超过 8MB
  const stealMin = Math.max(PART_CHUNK_MIN >> 1, Math.min(PART_CHUNK_MAX, Math.floor(total / Math.max(1, input.connections * 8))))
  // 断点续传记录：所有分片（含工作窃取产生的新段）的 start/end/written
  const progressFile = path.join(input.tempDir, 'progress.json')
  try {
    const saved = JSON.parse(fs.readFileSync(progressFile, 'utf8')) as {
      total?: number
      parts?: Array<{ start: number; end?: number; written: number }>
    }
    if (saved.total === total && Array.isArray(saved.parts) && saved.parts.length) {
      const hasRanges = saved.parts.every((item) => Number.isFinite(item.start) && Number.isFinite(item.end))
      if (hasRanges) {
        const restored: RangePart[] = []
        for (const item of saved.parts) {
          const start = Math.max(0, Number(item.start))
          const end = Math.min(total - 1, Number(item.end))
          if (start > end) continue
          const length = end - start + 1
          const written = Math.min(length, Math.max(0, Number(item.written) || 0))
          restored.push({ index: 0, start, end, stopAt: end, written, active: false, done: written >= length })
        }
        restored.sort((a, b) => a.start - b.start)
        // 旧记录可能漏掉被拆走的区间：把没覆盖到的空档补成新分片，保证文件完整
        const filled: RangePart[] = []
        let cursor = 0
        for (const part of restored) {
          if (part.start > cursor) {
            const end = part.start - 1
            filled.push({ index: 0, start: cursor, end, stopAt: end, written: 0, active: false, done: false })
          }
          filled.push(part)
          cursor = Math.max(cursor, part.end + 1)
        }
        if (cursor < total) {
          filled.push({ index: 0, start: cursor, end: total - 1, stopAt: total - 1, written: 0, active: false, done: false })
        }
        parts = filled.map((part, index) => ({ ...part, index }))
      } else {
        for (const part of parts) {
          const hit = saved.parts.find((item) => item.start === part.start)
          if (hit) part.written = Math.min(part.end - part.start + 1, Math.max(0, Number(hit.written) || 0))
        }
      }
    }
  } catch {
    /* 首次下载 */
  }

  // 目标文件预分配好，所有连接直接按偏移写入 —— 不再生成分片文件、不再合并
  const outTmp = input.savePath + '.part'
  const reusable = fs.existsSync(outTmp) && statSize(outTmp) === total
  const fd = fs.openSync(outTmp, reusable ? 'r+' : 'w')
  if (!reusable) {
    fs.ftruncateSync(fd, total)
    // 尺寸对不上说明是旧的残留/换了文件，之前的进度作废
    try {
      fs.rmSync(progressFile, { force: true })
    } catch {
      /* ignore */
    }
    for (const part of parts) part.written = 0
  }

  let lastPersist = 0
  const persistProgress = (force = false) => {
    const now = Date.now()
    if (!force && now - lastPersist < 2000) return
    lastPersist = now
    try {
      const data = parts.map((part) => ({ start: part.start, end: part.stopAt, written: part.written }))
      fs.writeFileSync(progressFile, JSON.stringify({ total, parts: data }), 'utf8')
    } catch {
      /* ignore */
    }
  }

  // 预分配后立刻落一份进度：即使下载第一块前崩溃，也能识别出“大小完整但内容未下”的空壳
  persistProgress(true)

  let lastEmitAt = 0
  const emit = (force = false) => {
    const now = Date.now()
    if (!force && now - lastEmitAt < 200) return
    lastEmitAt = now
    let received = 0
    for (const part of parts) received += part.written
    runtime.progress(received, total, '下载中')
    persistProgress()
  }

  /** 领取任务：优先没开始的块，否则从剩余最多的进行中块里「偷」一半 */
  const takePart = (): RangePart | undefined => {
    for (const part of parts) {
      if (part.active || part.done) continue
      part.active = true
      return part
    }
    let victim: RangePart | undefined
    let bestRemain = stealMin
    for (const part of parts) {
      if (!part.active || part.done) continue
      const remain = part.stopAt - (part.start + part.written) + 1
      if (remain > bestRemain) {
        bestRemain = remain
        victim = part
      }
    }
    if (!victim) return undefined
    const remainStart = victim.start + victim.written
    const half = Math.floor(bestRemain / 2)
    const newEnd = victim.stopAt
    victim.stopAt = remainStart + half - 1
    const stolen: RangePart = {
      index: parts.length,
      start: remainStart + half,
      end: newEnd,
      stopAt: newEnd,
      written: 0,
      active: true,
      done: false
    }
    parts.push(stolen)
    return stolen
  }

  // 服务器限流（429/503）时同一任务的所有连接共享冷却时间，
  // 避免一个连接刚被限流、其他连接继续猛冲，把整批请求都打进限流。
  let cooldownUntil = 0
  let lastRateNote = 0
  const waitCooldown = async (): Promise<void> => {
    const remain = cooldownUntil - Date.now()
    if (remain <= 0) return
    await sleep(Math.min(remain, 60_000), runtime.signal)
  }
  const applyRateLimit = (err: unknown, attempt: number): void => {
    const status = (err as HttpStatusError).httpStatus ?? 0
    const retryAfterMs = (err as HttpStatusError).retryAfterMs ?? 0
    const delay = rateLimitDelay(retryAfterMs, attempt)
    cooldownUntil = Math.max(cooldownUntil, Date.now() + delay)
    // 记住这个站点被限流了：本题后续和之后的任务都会用更少的连接
    const siteLimit = noteSiteRateLimit(input.url, retryAfterMs)
    const now = Date.now()
    if (now - lastRateNote > 2000) {
      lastRateNote = now
      runtime.note?.(
        '服务器限流（HTTP ' +
          status +
          '），等待 ' +
          Math.ceil(delay / 1000) +
          ' 秒后继续（该站点连接数已降到 ' +
          siteLimit +
          '）…'
      )
    }
  }

  // 任一 worker 失败后先置位并等全部 worker 退出，再关闭 fd。
  // 否则 Promise.all 失败会立即 closeSync，其他 worker 仍持有同一个 fd 号，
  // 后续回退/重试重新 open 时可能复用该编号，被旧 worker 按旧偏移写坏文件。
  let stopAll = false
  let firstError: unknown = null

  const runPart = async (part: RangePart): Promise<void> => {
    const need = () => part.stopAt - part.start + 1
    if (stopAll) throw firstError ?? makeAbort()
    if (part.written >= need()) {
      part.done = true
      emit(true)
      return
    }
    let attempt = 0
    for (;;) {
      if (stopAll) throw firstError ?? makeAbort()
      if (runtime.signal.aborted) throw makeAbort()
      await waitCooldown()
      if (stopAll) throw firstError ?? makeAbort()
      const url = urls[attempt % urls.length] || input.url
      try {
        await fetchRangeWithFallback(
          url,
          headers,
          part.start + part.written,
          part.stopAt,
          fd,
          (n) => {
            part.written += n
            emit()
            return pacer
          },
          runtime,
          pacer,
          () => part.stopAt,
          urls.length > 1
        )
        noteSiteSuccess(url)
      } catch (err) {
        if (runtime.signal.aborted || isAbortError(err)) throw err
        // 单个分片失败只重试它自己，已写字节保留（同一偏移继续写）
        attempt++
        // 被限流时按 Retry-After / 指数退避再试，次数上限比普通错误多一些
        if (isRateLimitError(err)) {
          if (attempt > PART_RATE_LIMIT_RETRY) throw err
          applyRateLimit(err, attempt)
          continue
        }
        if (attempt > PART_RETRY) throw err
        runtime.note?.('分片重试 ' + attempt + '/' + PART_RETRY + '…')
        await sleep(400 * attempt, runtime.signal)
        continue
      }
      if (part.written >= need()) {
        part.done = true
        emit()
        return
      }
      // 服务器提前断开：从当前偏移继续补齐
      attempt++
      if (attempt > PART_RETRY) throw new Error('分片写入不完整')
      await sleep(300 * attempt, runtime.signal)
    }
  }

  // 当前真正在跑的分片数：站点被限流后据此临时降低并发
  let running = 0
  const worker = async (): Promise<void> => {
    try {
      for (;;) {
        // 自适应并发：限流后连接数会被下调，多出来的 worker 先等着，
        // 等正在跑的分片结束、并发降到新上限以内再继续领片
        for (;;) {
          if (stopAll) return
          const cap = siteMaxConnections(input.url, input.connections || 1)
          if (running < cap) break
          if (runtime.signal.aborted) return
          await sleep(250, runtime.signal)
          if (runtime.signal.aborted) return
        }
        const part = takePart()
        if (!part) return
        running++
        try {
          await runPart(part)
        } finally {
          running--
        }
      }
    } catch (err) {
      // 只记录第一个错误；其余 worker 看到 stopAll 后自行退出
      if (!stopAll) {
        stopAll = true
        firstError = err
      }
    }
  }

  // connections 缺失时不能变成 NaN，否则一个 worker 都不会启动
  const workers = Math.max(
    1,
    Math.min(input.connections || 1, parts.length, siteMaxConnections(input.url, input.connections || 1))
  )
  try {
    // 不用 Promise.all：一个分片失败时不能立刻关闭 fd 并把其他 worker 抛在身后
    await Promise.all(Array.from({ length: workers }, () => worker()))
    if (firstError) throw firstError
    throwIfAborted(runtime.signal)
  } finally {
    persistProgress(true)
    try {
      fs.closeSync(fd)
    } catch {
      /* ignore */
    }
  }

  const incomplete = parts.filter((part) => part.written < part.stopAt - part.start + 1)
  if (incomplete.length) {
    throw new Error('有 ' + incomplete.length + ' 个分片未下载完整，请重试')
  }
  const finalSize = statSize(outTmp)
  if (total > 0 && finalSize !== total) {
    runtime.note?.('文件大小与服务器声明不一致：' + finalSize + ' / ' + total)
  }
  fs.renameSync(outTmp, input.savePath)
  await rmrf(input.tempDir)
  runtime.progress(finalSize, finalSize, '完成')
  return { file: input.savePath, totalBytes: finalSize }
}

export async function downloadHttp(input: EngineInput): Promise<EngineOutput> {
  const { runtime } = input
  const headers = defaultHeaders(input.headers)
  // 禁用压缩：Chromium 自动解压后 content-length 仍是压缩后大小，会把完整文件误判成“下载不完整”
  if (!Object.keys(headers).some((key) => key.toLowerCase() === 'accept-encoding')) {
    headers['Accept-Encoding'] = 'identity'
  }
  const pacer = getGlobalPacer(input.speedLimitKbps)
  fs.mkdirSync(input.tempDir, { recursive: true })

  let totalReported = 0
  let lastReport = 0
  const report = (received: number, total: number, force = false) => {
    const now = Date.now()
    if (!force && now - lastReport < PROGRESS_INTERVAL) return
    lastReport = now
    runtime.progress(received, total, '下载中')
  }

  if (input.direct) {
    const tmp = input.savePath + '.part'
    const existing = statSize(tmp)
    const urls = input.candidateUrls?.length
      ? await rankCandidateUrls([input.url, ...input.candidateUrls], headers, runtime.signal)
      : [input.url]
    const primaryUrl = urls[0] || input.url
    if (urls.length > 1) runtime.note?.('已测试 ' + urls.length + ' 条下载线路，使用最快的一条')
    let total = 0
    let ranges = false
    let useParts = false
    try {
      const head = await requestBuffer(primaryUrl, { method: 'HEAD', headers, timeoutMs: 20000, maxBytes: 4096 })
      total = Number(header(head.headers, 'content-length')) || 0
      ranges = /bytes/i.test(header(head.headers, 'accept-ranges'))
    } catch {
      /* HEAD 被拒时用 Range 探测补齐信息 */
    }
    if (!total || !ranges) {
      try {
        const probe = await probeUrl(primaryUrl, headers)
        total = total || probe.size
        ranges = ranges || probe.ranges
      } catch {
        /* 按普通 GET 处理 */
      }
    }
    // 上次已经下满整个文件、只是没来得及改名：直接收尾，别再重下一遍。
    // 多连接会预分配 .part 到完整大小，所以必须结合 progress.json 判断，不能只看文件大小。
    if (total > 0 && existing === total && partProgressState(path.join(input.tempDir, 'progress.json'), total) !== 'incomplete') {
      try {
        fs.renameSync(tmp, input.savePath)
        runtime.progress(total, total, '完成')
        return { file: input.savePath, totalBytes: total }
      } catch {
        /* 改名失败则继续走正常流程 */
      }
    }
    // 支持 Range 且体积够大时走多连接：直链是最常见的下载场景，单连接会明显慢
    useParts = ranges && total >= MULTI_MIN_BYTES
    if (useParts) {
      try {
        return await downloadWithParts(input, total, headers, pacer, urls)
      } catch (err) {
        // 有些 CDN 先声明支持 Range，真发 Range 请求时却返回整份 200：
        // 分片偏移永远对不上，重试分片没有意义，直接丢掉残片改用单连接整份重下。
        if (runtime.signal.aborted || isAbortError(err) || !isRangeRejected(err)) throw err
        runtime.note?.('服务器不支持多连接，已切换单连接重新下载…')
        discardPartials(input)
      }
    }
    return downloadSingleStream(
      input,
      primaryUrl,
      headers,
      pacer,
      total,
      ranges,
      (received) => report(received, total),
      urls
    )
  }

  const isLiveStream =
    /.flv(\?|$)/i.test(input.url) || /live-bvc|bilivideo\.com\/live|live\.douyin|pull-[a-z0-9-]+\.douyincdn/i.test(input.url)
  if (isLiveStream) {
    // 直播录制：断流重连、暂停续录都写「新的独立分段」，绝不把新流追加到旧文件
    // （追加会导致多个 FLV 头、时间戳归零，文件无法播放）。结束后用 ffmpeg 无损合并。
    const liveDir = path.join(input.tempDir, 'live')
    fs.mkdirSync(liveDir, { recursive: true })

    // 上次暂停留下的分段（同一任务续录），一起参与最终合并
    const parts: string[] = []
    try {
      for (const name of fs.readdirSync(liveDir).sort()) {
        if (/^part-\d+\.flv$/i.test(name)) parts.push(path.join(liveDir, name))
      }
    } catch {
      /* ignore */
    }
    let baseBytes = 0
    if (fs.existsSync(input.savePath)) baseBytes += statSize(input.savePath)
    for (const part of parts) baseBytes += statSize(part)
    let index = parts.length
    let liveBytes = 0

    const mergeAndReturn = async (): Promise<EngineOutput> => {
      const existing = fs.existsSync(input.savePath) ? input.savePath : ''
      const all = [...(existing ? [existing] : []), ...parts]
      if (!all.length) throw new Error('未录制到内容')
      const merged = path.join(input.tempDir, 'live-merged.flv')
      await mergeLiveSegments(all, merged)
      // 临时目录与下载目录可能不在同一个盘，rename 失败时退回复制
      try {
        fs.renameSync(merged, input.savePath)
      } catch {
        fs.copyFileSync(merged, input.savePath)
        try {
          fs.unlinkSync(merged)
        } catch {
          /* ignore */
        }
      }
      // 已经合进最终文件的分段可以删掉
      for (const part of parts) {
        try {
          fs.unlinkSync(part)
        } catch {
          /* ignore */
        }
      }
      const size = statSize(input.savePath)
      runtime.progress(size, size, '录制完成')
      return { file: input.savePath, totalBytes: size }
    }

    let merged: EngineOutput | undefined
    let mergeError: Error | null = null
    // 记录一次连接失败原因，用于「连续空分段」时给出可读错误，而不是无限重连
    let lastError: Error | undefined
    let emptyFailures = 0
    let failure: Error | undefined
    // 直播直链带签名/过期参数（斗鱼只有 5 分钟），断流重连前先换一条新地址
    let liveUrl = input.url
    let attempts = 0
    try {
      while (!runtime.signal.aborted) {
        attempts++
        if (attempts > 1 && input.refreshLiveUrl) {
          try {
            const fresh = await input.refreshLiveUrl()
            if (fresh) liveUrl = fresh
          } catch {
            /* 重新解析失败不致命：继续用旧地址重试 */
          }
        }
        const part = path.join(liveDir, 'part-' + String(++index).padStart(4, '0') + '.flv')
        parts.push(part)
        let reconnectDelay = 2000
        const fd = fs.openSync(part, 'w')
        try {
          await fetchRangeWithFallback(
            liveUrl,
            headers,
            0,
            -1,
            fd,
            (n) => {
              liveBytes += n
              totalReported += n
              report(baseBytes + liveBytes, 0)
              return pacer
            },
            runtime,
            pacer
          )
        } catch (err) {
          if (runtime.signal.aborted || isAbortError(err)) throw err
          lastError = err as Error
          // 直播被限流时多等一会，普通断流仍按 2 秒快速重连
          if (isRateLimitError(err)) {
            reconnectDelay = rateLimitDelay((err as HttpStatusError).retryAfterMs ?? 0, 1)
            runtime.note?.(
              '服务器限流，' + Math.ceil(reconnectDelay / 1000) + ' 秒后自动重连…'
            )
          } else {
            reconnectDelay = 2000
            runtime.note?.('直播连接中断，2 秒后自动重连…')
          }
        } finally {
          try {
            fs.closeSync(fd)
          } catch {
            /* ignore */
          }
        }
        // 空分段（连接即断）直接丢弃
        const partSize = statSize(part)
        if (partSize === 0) {
          try {
            fs.unlinkSync(part)
          } catch {
            /* ignore */
          }
          parts.pop()
          emptyFailures++
        } else {
          emptyFailures = 0
        }
        if (runtime.signal.aborted) break
        // 一个字节都没录到且连续失败，说明流地址已失效或主播已下播，
        // 继续静默重连只会让用户以为「正在录制」，这里直接给出明确错误。
        if (liveBytes === 0 && emptyFailures >= 3) {
          throw new Error(
            '直播流连续 3 次连接失败，请确认主播是否已开播或稍后重试' +
              (lastError ? '：' + lastError.message : '')
          )
        }
        await sleep(reconnectDelay, runtime.signal)
      }
    } catch (err) {
      if (runtime.signal.aborted || isAbortError(err)) throw err
      failure = err as Error
    } finally {
      // 无论暂停/停止/异常，都先把已有分段合并成可播放文件
      try {
        merged = await mergeAndReturn()
      } catch (err) {
        if (!runtime.signal.aborted) throw failure ?? err
        // 停止时合并失败不能吞掉：否则上层会把“有分段但没成品”误判成未录制并删掉分段
        mergeError = err as Error
      }
    }

    if (mergeError) {
      // 真的什么都没录到：仍按“未录制到内容”处理，由队列清理空临时目录
      if (mergeError.message === '未录制到内容') throwIfAborted(runtime.signal)
      ;(mergeError as Error & { liveMergeFailed?: boolean }).liveMergeFailed = true
      throw mergeError
    }
    throwIfAborted(runtime.signal)
    if (failure) throw failure
    if (!merged) merged = await mergeAndReturn()
    return merged
  }

  const urls = input.candidateUrls?.length
    ? await rankCandidateUrls([input.url, ...input.candidateUrls], headers, runtime.signal)
    : [input.url]
  const primaryUrl = urls[0] || input.url
  if (urls.length > 1) runtime.note?.('已测试 ' + urls.length + ' 条下载线路，使用最快的一条')
  let probe: ProbeResult
  try {
    probe = await probeUrl(primaryUrl, input.headers)
  } catch (err) {
    throw new Error('无法连接资源: ' + (err as Error).message)
  }
  throwIfAborted(runtime.signal)

  if (/text\/html/i.test(probe.contentType)) {
    const pathExt = (() => {
      try {
        return /\.([a-z0-9]{2,5})$/i.exec(new URL(input.url).pathname)?.[1]?.toLowerCase() || ''
      } catch {
        return ''
      }
    })()
    const binary = [
      'exe','msi','zip','7z','rar','tar','gz','iso','dmg','apk','pdf',
      'mp4','mkv','webm','mov','avi','flv','mp3','m4a','flac','wav',
      'jpg','jpeg','png','gif','webp'
    ].includes(pathExt)
    if (!binary) throw new Error('该链接返回的是网页而不是文件，请使用“网页解析”')
  }

  const total = probe.size
  const useParts = probe.ranges && total >= MULTI_MIN_BYTES

  if (useParts) {
    try {
      return await downloadWithParts(input, total, headers, pacer, urls)
    } catch (err) {
      if (runtime.signal.aborted || isAbortError(err) || !isRangeRejected(err)) throw err
      runtime.note?.('服务器不支持多连接，已切换单连接重新下载…')
      discardPartials(input)
    }
  }

  return downloadSingleStream(
    input,
    primaryUrl,
    headers,
    pacer,
    total,
    probe.ranges,
    (received) => report(received, total),
    urls
  )
}


/** 多连接失败是否因为服务器根本没按 Range 返回：此时分片重试没有意义，必须整份重下 */
function isRangeRejected(err: unknown): boolean {
  const msg = (err as Error)?.message || ''
  // 只有“服务器明确不支持 Range/返回 200 整份”才值得丢弃分片整份重下；
  // 网络抖动导致的“分片未写完”应保留已下进度重试。
  return /不支持断点续传/.test(msg)
}

/** 丢掉多连接留下的预分配残留与进度记录，避免单连接续传读到错位偏移 */
function discardPartials(input: EngineInput): void {
  for (const target of [input.savePath + '.part', path.join(input.tempDir, 'progress.json')]) {
    try {
      fs.rmSync(target, { force: true })
    } catch {
      /* ignore */
    }
  }
}

/**
 * 单连接下载（直链与普通下载共用）：支持 Range 时从 .part 已有字节续传。
 * 多连接被服务器拒绝时会回退到这里，所以绝对不能假设分片文件可用。
 */
async function downloadSingleStream(
  input: EngineInput,
  url: string,
  headers: Record<string, string>,
  pacer: Pacer,
  total: number,
  ranges: boolean,
  onProgress: (received: number, total: number) => void,
  urls: string[] = [url]
): Promise<EngineOutput> {
  const { runtime } = input
  const tmp = input.savePath + '.part'
  const progressFile = path.join(input.tempDir, 'progress.json')
  let existing = statSize(tmp)
  // 已经下满（崩溃前没来得及改名）就直接收尾；分片预分配但未下完的不能当完成
  if (total > 0 && existing === total && partProgressState(progressFile, total) !== 'incomplete') {
    try {
      fs.renameSync(tmp, input.savePath)
      runtime.progress(total, total, '完成')
      return { file: input.savePath, totalBytes: total }
    } catch {
      /* 改名失败则继续走正常流程 */
    }
  }
  if (total > 0 && existing === total) {
    // 预分配的空壳：清掉后从头按单连接下载，避免把空洞文件当成功
    try {
      fs.rmSync(tmp, { force: true })
      fs.rmSync(progressFile, { force: true })
    } catch {
      /* ignore */
    }
    existing = 0
  }
  const startAt = ranges && existing > 0 && (total <= 0 || existing < total) ? existing : 0
  if (!startAt && existing > 0) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
  }
  const fd = fs.openSync(tmp, startAt > 0 ? 'a' : 'w')
  let received = startAt
  let rateRetries = 0
  let attempt = 0
  try {
    for (;;) {
      if (runtime.signal.aborted) throw makeAbort()
      const currentUrl = urls[attempt % urls.length] || url
      try {
        await fetchRangeWithFallback(
          currentUrl,
          headers,
          // 从当前已落盘的位置续传：限流重试不会把已经下好的部分整份重来
          received,
          total > 0 ? total - 1 : -1,
          fd,
          (n) => {
            received += n
            onProgress(received, total)
            return pacer
          },
          runtime,
          pacer,
          undefined,
          urls.length > 1
        )
        break
      } catch (err) {
        if (runtime.signal.aborted || isAbortError(err)) throw err
        attempt++
        // 单连接被限流：按 Retry-After / 指数退避后从已写位置继续
        if (isRateLimitError(err) && rateRetries < 3) {
          rateRetries++
          const status = (err as HttpStatusError).httpStatus ?? 0
          const delay = rateLimitDelay((err as HttpStatusError).retryAfterMs ?? 0, rateRetries)
          runtime.note?.(
            '服务器限流（HTTP ' + status + '），等待 ' + Math.ceil(delay / 1000) + ' 秒后继续…'
          )
          await sleep(delay, runtime.signal)
          continue
        }
        const status = (err as HttpStatusError).httpStatus ?? 0
        if (urls.length > 1 && status < 400 && attempt <= 2) {
          runtime.note?.('当前线路较慢或中断，正在切换线路重试…')
          await sleep(300 * attempt, runtime.signal)
          continue
        }
        throw err
      }
    }
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      /* ignore */
    }
  }
  throwIfAborted(runtime.signal)
  const size = statSize(tmp)
  if (total > 0 && size !== total) {
    // 长度对不上说明连接被提前结束：绝不能改名后当作成功，交给队列自动重试续传
    throw new Error('下载不完整：收到 ' + size + ' / ' + total + ' 字节')
  }
  fs.renameSync(tmp, input.savePath)
  runtime.progress(size, size || total, '完成')
  return { file: input.savePath, totalBytes: size }
}

async function fetchRangeWithFallback(
  url: string,
  headers: Record<string, string>,
  start: number,
  end: number,
  fd: number,
  onBytes: OnBytes,
  runtime: EngineInput['runtime'],
  pacer: Pacer,
  /** 动态结束位置：分片被别人接手后会变小，读到那里就停 */
  limitEnd?: () => number,
  /** 多候选线路时启用慢连接检测，太慢就换线 */
  slowAbort = false
): Promise<void> {
  try {
    await fetchRange(url, headers, start, end, fd, onBytes, runtime, pacer, limitEnd, slowAbort)
  } catch (err) {
    const written = (err as Error & { bytesWritten?: number }).bytesWritten ?? 0
    if (!shouldFallbackNetworkError(err) || written > 0) throw err
    runtime.note?.('Chromium 已拦截该请求，改用 Node 网络栈重试')
    let fallbackWritten = 0
    await nodeRangeStream(url, headers, start, limitEnd ? limitEnd() : end, (chunk) => {
      const limit = limitEnd ? limitEnd() : end
      // end < 0 表示「不限长度」（直播录制 / 未知长度的单流下载），必须整块写入。
      // 之前直接按 end 算 remain，直播时 remain 恒为 0，所有数据被丢弃，
      // 表现为录制永远 0 字节、停止时提示「未录制到内容」。
      let slice = chunk
      if (limit >= 0) {
        const remain = limit - (start + fallbackWritten) + 1
        if (remain <= 0) return
        if (remain < slice.length) slice = slice.subarray(0, remain)
      }
      fs.writeSync(fd, slice, 0, slice.length, start + fallbackWritten)
      fallbackWritten += slice.length
      onBytes(slice.length)
      // 回退路径同样要服从全局限速，否则一旦 Chromium 拦截限速就失效了
      return pacer.enabled ? pacer.consume(slice.length) : undefined
    }, runtime.signal)
  }
}

type OnBytes = (n: number) => Pacer

function fetchRange(
  url: string,
  headers: Record<string, string>,
  start: number,
  end: number,
  fd: number,
  onBytes: OnBytes,
  runtime: EngineInput['runtime'],
  pacer: Pacer,
  limitEnd?: () => number,
  slowAbort = false
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (runtime.signal.aborted) {
      reject(makeAbort())
      return
    }
    const req = net.request({ url, method: 'GET', partition: PARTITION, useSessionCookies: true, redirect: 'follow' })
    for (const [k, v] of Object.entries(headers)) req.setHeader(k, v)
    if (start > 0 || end >= 0) req.setHeader('Range', 'bytes=' + start + '-' + (end >= 0 ? end : ''))
    let settled = false
    let received = 0

    // 异步写盘 + 队列：原来是每条数据同步 fs.writeSync，多条连接全挤在主线程，
    // 磁盘一慢就卡住整个事件循环，这是多连接跑不满的主因。
    const pending: Array<{ buffer: Buffer; position: number }> = []
    let pendingBytes = 0
    let writing = false
    let streamEnded = false
    let pacerPaused = false
    let backpressured = false
    const HIGH_WATER = 8 * 1024 * 1024
    const LOW_WATER = 2 * 1024 * 1024

    let watchdog: ReturnType<typeof setInterval> | undefined

    const done = (err?: Error) => {
      if (settled) return
      settled = true
      if (watchdog) {
        clearInterval(watchdog)
        watchdog = undefined
      }
      // 关键：每个分片请求都会往同一个 signal 上挂 abort 监听，
      // 不摘掉的话大文件（几千个分片）会累积上千个监听器，内存泄漏 + 暂停变慢
      runtime.signal.removeEventListener('abort', onAbort)
      // 暂停/取消时立刻丢掉还在排队的缓存，不等它慢慢写完
      pending.length = 0
      pendingBytes = 0
      try {
        req.abort()
      } catch {
        /* ignore */
      }
      if (err) {
        ;(err as Error & { bytesWritten?: number }).bytesWritten = received
        reject(err)
      } else resolve()
    }

    const onAbort = () => done(makeAbort())
    runtime.signal.addEventListener('abort', onAbort, { once: true })

    // 静默连接看门狗：网络/服务器卡住时连接不会报错也不会结束，整个分片永远挂着。
    // 30 秒既没有新数据也没有写盘动作就主动断开，交给上层的分片重试重新连。
    const STALL_MS = 30_000
    let lastActivity = Date.now()
    // 多候选线路时：8 秒内平均低于 150KB/s 就判定这条线路太慢，让上层换下一个节点
    let windowStart = Date.now()
    let windowBytes = 0
    let slowStrikes = 0
    watchdog = setInterval(() => {
      if (settled) return
      const now = Date.now()
      if (slowAbort && !pacer.enabled && now - windowStart >= 8000) {
        const speed = (received - windowBytes) / Math.max(now - windowStart, 1) * 1000
        windowStart = now
        windowBytes = received
        if (speed < 64 * 1024 && !writing && !backpressured) slowStrikes += 1
        else slowStrikes = 0
        // 连续两个窗口都低于 64KB/s 才换线，避免跨境/小站偶发慢速被误杀
        if (slowStrikes >= 2) {
          done(new Error('当前线路过慢，已切换线路'))
          return
        }
      }
      // 限速暂停、背压、正在写盘都属于“正常忙碌”，不算停滞
      if (pacerPaused || backpressured || writing || pending.length) {
        lastActivity = now
        return
      }
      if (now - lastActivity > STALL_MS) {
        done(new Error('连接停滞超过 30 秒，已自动重连'))
      }
    }, 2000)

    const writeAll = (buffer: Buffer, position: number, callback: (err?: Error) => void) => {
      let offset = 0
      const step = () => {
        fs.write(fd, buffer, offset, buffer.length - offset, position + offset, (err, written) => {
          if (err) {
            callback(err)
            return
          }
          offset += written
          if (offset < buffer.length) step()
          else callback()
        })
      }
      step()
    }

    let flush: () => void = () => undefined
    const attach = (stream: { pause: () => void; resume: () => void }) => {
      const maybeResume = () => {
        if (!pacerPaused && !backpressured) stream.resume()
      }
      flush = () => {
        // 限速等待期间不能继续写已积压的 pending 块，否则 8MB 缓冲会一次性绕过限速
        if (writing || settled || pacerPaused) return
        const item = pending.shift()
        if (!item) {
          if (streamEnded) done()
          return
        }
        writing = true
        pendingBytes -= item.buffer.length
        writeAll(item.buffer, item.position, (err) => {
          writing = false
          lastActivity = Date.now()
          if (err) {
            done(err)
            return
          }
          // 只有真正落盘后才计入进度：暂停/中断时不会把未写完的字节算进去
          const p = onBytes(item.buffer.length)
          if (p.enabled && !pacerPaused) {
            pacerPaused = true
            stream.pause()
            p.consume(item.buffer.length).then(() => {
              pacerPaused = false
              maybeResume()
              // 限速时间片到点后，再继续消费积压的写盘队列
              flush()
            })
          }
          if (backpressured && pendingBytes < LOW_WATER) {
            backpressured = false
          }
          maybeResume()
          if (!pacerPaused) flush()
        })
      }
    }

    req.on('response', (res) => {
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        const err = new Error('HTTP ' + res.statusCode) as HttpStatusError
        err.httpStatus = res.statusCode
        if (isRateLimitStatus(res.statusCode)) {
          const raw = res.headers['retry-after']
          err.retryAfterMs = parseRetryAfter(Array.isArray(raw) ? raw[0] : raw)
        }
        done(err)
        return
      }
      if (res.statusCode === 200 && start > 0) {
        done(new Error('服务器不支持断点续传'))
        return
      }
      // 续传/分片请求必须核对服务器返回的起点：文件在服务器上被替换过时，
      // 盲信任 Range 会把新旧内容拼成一个坏文件（校验和全错、播放花屏）
      if (res.statusCode === 206 && start > 0) {
        const rawRange = res.headers['content-range']
        const rangeText = Array.isArray(rawRange) ? rawRange[0] : rawRange
        const matched = typeof rangeText === 'string' ? /^bytes\s+(\d+)-/i.exec(rangeText.trim()) : null
        if (matched && Number(matched[1]) !== start) {
          done(new Error('服务器返回的分片起点与请求不一致，文件可能已更新'))
          return
        }
      }
      const stream = res as unknown as { pause: () => void; resume: () => void }
      attach(stream)
      res.on('data', (chunk: Buffer) => {
        if (settled) return
        lastActivity = Date.now()
        if (runtime.signal.aborted) {
          done(makeAbort())
          return
        }
        // 动态结束位置：被别的连接接手后，只写到新结束点并提前收尾
        const limit = limitEnd ? limitEnd() : end
        const remain = limit >= 0 ? limit - (start + received) + 1 : chunk.length
        if (remain <= 0) {
          streamEnded = true
          if (!writing) done()
          return
        }
        const slice = remain < chunk.length ? chunk.subarray(0, remain) : chunk
        // 关键：写到文件里的绝对偏移（start 为本次请求起点），多连接互不覆盖
        pending.push({ buffer: slice, position: start + received })
        pendingBytes += slice.length
        received += slice.length
        flush()
        if (pendingBytes > HIGH_WATER && !backpressured) {
          backpressured = true
          stream.pause()
        }
        if (limitEnd && received >= limit - start + 1) {
          streamEnded = true
          if (!writing && !pending.length) done()
        }
      })
      res.on('end', () => {
        streamEnded = true
        if (!writing && !pending.length) done()
      })
      res.on('error', (err: Error) => done(err))
      res.on('aborted', () => done(new Error('连接被中止')))
    })
    req.on('error', (err: Error) => done(err))
    req.end()
    void received
  })
}

function makeAbort(): Error {
  const err = new Error('ABORTED')
  err.name = 'AbortError'
  return err
}

/** 可被 AbortSignal 打断的等待：取消/暂停后立即返回，让上层循环按 signal 退出 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let timer: NodeJS.Timeout | undefined
    const onAbort = (): void => {
      if (timer) clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
