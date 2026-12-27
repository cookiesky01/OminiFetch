import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { shell } from 'electron'
import { DownloadTask, ResourceItem, TaskLoginRequired, TaskStatus } from '../shared/types'
import { getSettings } from './settings'
import { runEngine } from './engines'
import { getGlobalPacer } from './util/pacer'
import { isAbortError } from './engines/types'
import { sanitizeFilename } from './util/classify'
import { userFile, tempRoot } from './paths'
import { ensureDir, rmrf, uniquePath } from './util/fsx'
import { exportCookiesFor } from './util/cookies'
import { convertMedia } from './convert'
import { convertJsonSubtitleToSrt } from './subtitle'
import { removeWatermark } from './watermark'
import { ffmpegArgs } from './ffmpeg'
import { writeDanmakuAss } from './engines/danmaku'
import { requestBuffer } from './util/net'
import { batchAllDone, notifyBatchComplete } from './notify'
import { detectLoginRequired } from './util/loginHint'

interface InternalTask extends DownloadTask {
  item: ResourceItem
  enginePath?: string
  controller?: AbortController
  pausedByUser?: boolean
  lastEmit?: number
  lastBytes?: number
  lastTick?: number
  /** 每次启动递增，旧一轮的 finally/catch 不得再改写新一轮的状态 */
  runId?: number
  /** 用户点「继续/立即开始」时的时间戳，用于优先调度 */
  prio?: number
  /** 已自动重试次数 */
  retries?: number
  /** 自动重试的退避时间点（到点前不参与调度） */
  retryAt?: number
  /** 本轮 startTask 结束（引擎真正退出/直播合并完成）后 resolve，供 stop() 等待 */
  settle?: Promise<void>
}

const HISTORY_FILE = 'tasks.json'
/** 自动重试次数上限（失败任务用户也可以手动「继续」） */
const AUTO_RETRY_MAX = 2

function abortError(): Error {
  return Object.assign(new Error('ABORTED'), { name: 'AbortError' })
}

/** 404/403 这类参数或权限问题重试也没用，白等 */
function isRetryableError(err: Error): boolean {
  const message = err?.message ?? ''
  // 429/503 是临时限流，等一下还能下；其余 4xx 是参数/权限问题，重试没意义
  if (/HTTP 4\d\d/.test(message) && !/HTTP (429|503)/.test(message)) return false
  if (/网页而不是文件|不支持断点续传|没有找到|没有可用|解析失败|不支持|路径/.test(message)) return false
  return true
}

function toPublic(task: InternalTask): DownloadTask {
  const { item, controller, pausedByUser, lastEmit, lastBytes, lastTick, runId, prio, retries, retryAt, settle, ...rest } = task
  void controller
  void pausedByUser
  void lastEmit
  void lastBytes
  void lastTick
  void runId
  void prio
  void retries
  void retryAt
  void settle
  return rest
}

function normalizeExt(ext: string, engine: string): string {
  const clean = (ext || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  if (clean) return clean
  if (engine === 'hls' || engine === 'dash' || engine === 'ytdlp') return 'mp4'
  return 'bin'
}

/** 自动分文件夹时的平台名（按站点 / 网盘 / 直播平台） */
function platformFolderOf(item: ResourceItem): string {
  if (item.netdisk) {
    return { baidu: '百度网盘', quark: '夸克网盘', pan123: '123云盘', mega: 'Mega' }[item.netdisk.provider] || '网盘'
  }
  const host = (() => {
    try {
      return new URL(item.pageUrl || item.url).hostname.toLowerCase()
    } catch {
      return ''
    }
  })()
  const text = (item.site || '') + ' ' + host + ' ' + (item.pageUrl || '')
  if (/bilibili/i.test(text)) return 'B站'
  if (/douyin|iesdouyin/i.test(text)) return '抖音'
  if (/kuaishou/i.test(text)) return '快手'
  if (/xiaohongshu|xhslink/i.test(text)) return '小红书'
  if (/weibo/i.test(text)) return '微博'
  if (/tiktok/i.test(text)) return 'TikTok'
  if (/twitter|x\.com/i.test(text)) return 'X'
  if (/instagram/i.test(text)) return 'Instagram'
  if (/youtube|youtu\.be/i.test(text)) return 'YouTube'
  if (/douyu/i.test(text)) return '斗鱼'
  if (/huya/i.test(text)) return '虎牙'
  if (host) return host.replace(/^www\./i, '')
  return '其他'
}

function taskDirFor(base: string, item: ResourceItem, mode: string): string {
  if (mode !== 'platform' && mode !== 'author') return base
  const parts = [platformFolderOf(item)]
  if (mode === 'author' && item.author) parts.push(item.author)
  const dir = path.join(base, ...parts.map((part) => sanitizeFilename(part)))
  ensureDir(dir)
  return dir
}

export class DownloadQueue {
  private tasks = new Map<string, InternalTask>()
  private active = 0
  private persistTimer: NodeJS.Timeout | null = null
  private batchNotified = true
  private runSeq = 0
  /** 任务列表落盘的串行队列：以前用 writeFileSync，任务多时会卡住整个主进程 */
  private writeChain: Promise<void> = Promise.resolve()
  /** 落盘代次：persistNow 同步落盘后，排队中的旧异步写入自动作废，避免旧数据覆盖新数据 */
  private writeSeq = 0
  /** 「打开文件夹」1 秒防抖：批量下载完成时不要连续弹出多个资源管理器窗口 */
  private folderOpenTimer: NodeJS.Timeout | null = null
  private folderOpenDirs = new Set<string>()
  /** 直播断流时重新解析直链（由 index.ts 绑定 analyze，避免 queue 反向依赖解析层） */
  private liveSourceResolver?: (pageUrl: string) => Promise<string | null>
  /** 正在被本轮任务占用的输出路径：同名任务并发转码时避免两轮写同一个目标文件 */
  private reservedOutputs = new Set<string>()

  setLiveSourceResolver(resolver: (pageUrl: string) => Promise<string | null>): void {
    this.liveSourceResolver = resolver
  }

  constructor(
    private onUpdate: (task: DownloadTask) => void,
    private onRemoved?: (id: string) => void,
    private onLoginRequired?: (payload: TaskLoginRequired) => void
  ) {
    this.load()
    // 启动时立即接手上次残留的排队任务
    setTimeout(() => this.pump(), 0)
    // 防止异常/取消竞争导致 active 计数泄漏、排队任务永远不启动
    setInterval(() => this.pump(), 2500)
  }

  /** 任务是否仍在队列中（被删除后，遗留的异步回调不得再推送/改写） */
  private alive(task: InternalTask): boolean {
    return this.tasks.get(task.id) === task
  }

  private countActive(): number {
    return [...this.tasks.values()].filter(
      (task) => task.status === 'downloading' || task.status === 'merging'
    ).length
  }

  private isTerminal(status: TaskStatus): boolean {
    return status === 'completed' || status === 'failed' || status === 'cancelled'
  }

  private outputKey(file: string): string {
    return path.resolve(file).toLowerCase()
  }

  /** 为异步转码预留目标名：uniquePath 只看磁盘，两个同名任务会同时选中同一个尚未生成的文件 */
  private reserveOutput(desired: string): string {
    let target = desired
    if (this.reservedOutputs.has(this.outputKey(target)) || fs.existsSync(target)) {
      const dir = path.dirname(target)
      const ext = path.extname(target)
      const base = path.basename(target, ext)
      for (let i = 1; i < 10000; i++) {
        const candidate = path.join(dir, base + ' (' + i + ')' + ext)
        if (!this.reservedOutputs.has(this.outputKey(candidate)) && !fs.existsSync(candidate)) {
          target = candidate
          break
        }
      }
    }
    this.reservedOutputs.add(this.outputKey(target))
    return target
  }

  private releaseOutput(file: string): void {
    this.reservedOutputs.delete(this.outputKey(file))
  }

  list(): DownloadTask[] {
    return [...this.tasks.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => toPublic(t))
  }

  get(id: string): DownloadTask | undefined {
    const task = this.tasks.get(id)
    return task ? toPublic(task) : undefined
  }

  /** 主播下播 / 删除直播间：停止该直播间所有正在录制/排队的任务并保存 */
  stopByRoom(liveRoomId: string): void {
    // 同一房间可能因历史 bug 存在多个任务，必须全部停掉，不能只用 find 停第一个
    const targets = [...this.tasks.values()].filter(
      (t) => t.liveRoomId === liveRoomId && ['downloading', 'paused', 'queued'].includes(t.status)
    )
    for (const task of targets) {
      if (task.status === 'queued') this.cancel(task.id)
      else this.stop(task.id)
    }
  }

  /** 该直播间是否已有未结束的录制任务（自动录制去重） */
  hasLiveTask(liveRoomId: string): boolean {
    return [...this.tasks.values()].some(
      (task) =>
        task.liveRoomId === liveRoomId &&
        ['queued', 'downloading', 'paused', 'merging'].includes(task.status)
    )
  }

  addItems(items: ResourceItem[], targetDir?: string): DownloadTask[] {
    const settings = getSettings()
    const baseDir = targetDir || settings.downloadDir
    ensureDir(baseDir)
    const created: DownloadTask[] = []
    for (const item of items) {
      const dir = taskDirFor(baseDir, item, settings.autoFolder)
      // 同一条目重复添加（连续点击 / 自动录制重复触发）：已存在未结束的同 URL 同类型任务时跳过。
      // 直播不能按 URL 去重（每次解析的流地址带新 expire/sign 参数），改为按直播间 ID 去重：
      // 同一房间同时只允许一个未结束的录制任务，避免手动与自动录制并发建出两个任务；
      // 停止/失败/完成后旧任务已是终态，重新录制不受影响。
      const duplicated =
        item.live && item.liveRoomId
          ? [...this.tasks.values()].some(
              (t) => t.live && t.liveRoomId === item.liveRoomId && !this.isTerminal(t.status)
            )
          : !item.live &&
            [...this.tasks.values()].some(
              (t) => t.url === item.url && t.kind === item.kind && !this.isTerminal(t.status)
            )
      if (duplicated) continue
      const variant = item.variants?.find((v) => v.id === item.selectedVariantId) ?? item.variants?.[0]
      const chosen = item.format && item.format !== 'original' ? item.format.toLowerCase() : ''
      const nativeExt =
        item.engine === 'http'
          ? normalizeExt(variant?.ext || item.ext, item.engine)
          : item.engine === 'page'
            ? 'html'
            : item.engine === 'baidu' || item.engine === 'netdisk'
              ? normalizeExt(item.ext, item.engine)
              : item.engine === 'danmaku'
                ? 'ass'
                : item.engine === 'torrent'
                  ? normalizeExt(item.ext, 'torrent')
                  : 'mp4'
      // 直播先按原始 FLV 录制，停止时再转成用户选择的格式
      const ext = item.live ? (item.engine === 'http' ? 'flv' : nativeExt) : chosen || nativeExt
      // 网盘条目的标题形如「目录/文件名.exe」（目录不一定是根），落盘只取文件名；
      // 文件名本身已带目标扩展名时不再重复拼接，否则会得到 `xxx.exe.exe`
      let title = sanitizeFilename(path.basename((item.title || 'download').replace(/[\\/]+/g, '/')))
      if (ext && title.toLowerCase().endsWith('.' + ext)) title = title.slice(0, -(ext.length + 1)).replace(/[. ]+$/, '')
      if (!title) title = 'download'
      const savePath = uniquePath(path.join(dir, title + '.' + ext))
      const enginePath = item.live ? savePath : path.join(dir, '.omnifetch-' + crypto.randomUUID() + '.' + nativeExt)
      const task: InternalTask = {
        id: crypto.randomUUID(),
        itemId: item.id,
        url: item.url,
        kind: item.kind,
        title,
        ext,
        savePath,
        engine: item.engine,
        status: 'queued',
        totalBytes: item.size ?? 0,
        receivedBytes: 0,
        speed: 0,
        eta: 0,
        progress: 0,
        stage: '等待中',
        createdAt: Date.now(),
        source: item.source,
        site: item.site,
        live: item.live,
        liveRoomId: item.liveRoomId,
        enginePath,
        item: { ...item, selectedVariantId: variant?.id ?? item.selectedVariantId }
      }
      this.tasks.set(task.id, task)
      created.push(toPublic(task))
      this.emit(task)
    }
    this.pump()
    this.persistSoon()
    return created
  }

  /** 暂停：进行中直接暂停；排队中则移出队列。返回操作后的任务，失败返回 undefined */
  pause(id: string): DownloadTask | undefined {
    const task = this.tasks.get(id)
    if (!task || !this.alive(task)) return undefined
    if (task.status === 'queued') {
      task.status = 'paused'
      task.stage = '已暂停'
      task.speed = 0
      task.eta = 0
      task.pausedByUser = false
      task.prio = undefined
      this.emit(task)
      this.persistSoon()
      return toPublic(task)
    }
    // merging 正在停止保存，不允许再暂停
    if (task.status !== 'downloading') return undefined
    task.pausedByUser = true
    try {
      task.controller?.abort()
    } catch {
      /* ignore */
    }
    task.status = 'paused'
    task.stage = task.live ? '已暂停 · 可继续录制' : '已暂停'
    task.speed = 0
    task.eta = 0
    this.emit(task)
    this.persistSoon()
    return toPublic(task)
  }

  /** 继续 / 立即开始。排队中的任务会被提到队首优先调度 */
  resume(id: string): DownloadTask | undefined {
    const task = this.tasks.get(id)
    if (!task || !this.alive(task)) return undefined
    if (task.status === 'queued') {
      task.prio = Date.now()
      this.pump()
      return toPublic(task)
    }
    if (task.status !== 'paused' && task.status !== 'failed' && task.status !== 'cancelled') return undefined
    // 直播暂停后继续录制仍写同一个文件，最终合并为一个视频
    if (task.live) {
      task.enginePath = task.savePath
    }
    task.pausedByUser = false
    task.status = 'queued'
    task.stage = '等待中'
    task.error = undefined
    task.retries = 0
    task.retryAt = undefined
    task.speed = 0
    task.eta = 0
    task.finishedAt = undefined
    task.prio = Date.now()
    this.emit(task)
    this.pump()
    this.persistSoon()
    return toPublic(task)
  }

  /**
   * 直播继续录制前刷新流地址：直播直链带 expire/sign 参数，暂停久了或重启后会失效。
   * 只更新源地址，不动 savePath / tempDir / 已录分段，续录的分段仍会合并进同一个文件。
   */
  refreshLiveSource(id: string, url: string, headers?: Record<string, string>): boolean {
    const task = this.tasks.get(id)
    if (!task || !task.live || !url) return false
    task.url = url
    task.item = { ...task.item, url, ...(headers ? { headers } : {}) }
    this.persistSoon()
    return true
  }

  /** 直播：停止录制并保存为最终文件（不删除已录制内容） */
  stop(id: string): DownloadTask | undefined {
    const task = this.tasks.get(id)
    if (!task || !task.live || !this.alive(task)) return undefined
    if (task.status !== 'downloading' && task.status !== 'paused') return undefined
    task.pausedByUser = true
    try {
      task.controller?.abort()
    } catch {
      /* ignore */
    }
    task.status = 'merging'
    task.stage = '正在停止并保存…'
    task.speed = 0
    task.eta = 0
    this.emit(task)
    this.persistSoon()
    void this.finishLive(task)
    return toPublic(task)
  }

  /**
   * 停止直播录制：等引擎真正退出（abort 后 http 引擎仍会用 ffmpeg 合并已录分段）再判定结果。
   * 以前的 3 秒轮询会在合并未完成时把长录像误判成「未录制到内容」并删掉分片。
   */
  private async finishLive(task: InternalTask): Promise<void> {
    const settle = task.settle
    if (settle) {
      // 等待上限留到 10 分钟，只用于防死锁（正常合并远小于此）
      let timer: NodeJS.Timeout | null = null
      try {
        await Promise.race([
          settle,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 10 * 60 * 1000)
          })
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    if (!this.alive(task) || task.status !== 'merging') return
    // 超时后引擎仍未退出：不删任何文件（可能正在写合并结果），标记失败，避免数据丢失
    if (task.controller) {
      task.pausedByUser = false
      task.status = 'failed'
      task.error = '停止录制超时，请稍后重试'
      task.stage = '保存超时'
      task.finishedAt = Date.now()
      this.emit(task)
      this.persistSoon()
      this.pump()
      return
    }
    try {
      const file = task.savePath
      const hasContent = fs.existsSync(file) && fs.statSync(file).size > 0
      if (!hasContent) {
        // 合并失败但分段还在：宁可标记失败并保留文件，也不能把整场录像删掉
        const livePartsDir = path.join(tempRoot(), 'tasks', task.id, 'live')
        let keptParts = false
        try {
          keptParts = fs.readdirSync(livePartsDir).some((name) => {
            if (!/^part-\d+\.flv$/i.test(name)) return false
            try {
              return fs.statSync(path.join(livePartsDir, name)).size > 0
            } catch {
              return false
            }
          })
        } catch {
          keptParts = false
        }
        if (keptParts) {
          try {
            if (fs.existsSync(file)) fs.unlinkSync(file)
          } catch {
            /* ignore */
          }
          task.pausedByUser = false
          task.status = 'failed'
          task.error = '停止时录制分段合并失败，分段已保留在：' + livePartsDir
          task.stage = '合并失败 · 分段已保留'
          task.speed = 0
          task.eta = 0
          task.finishedAt = Date.now()
          this.emit(task)
          this.persistSoon()
          this.pump()
          return
        }
        // 引擎确实已退出且没有任何产出，才可以清理临时分片
        try {
          if (fs.existsSync(file)) fs.unlinkSync(file)
        } catch {
          /* ignore */
        }
        task.pausedByUser = false
        task.status = 'cancelled'
        task.stage = '未录制到内容'
        task.progress = 0
        task.receivedBytes = 0
        task.totalBytes = 0
        task.speed = 0
        task.eta = 0
        task.finishedAt = Date.now()
        this.emit(task)
        await this.cleanupTemp(task)
        this.persistSoon()
        this.pump()
        return
      }
      const final = await this.finalizeFile(task, file)
      if (!this.alive(task) || task.status !== 'merging') return
      task.savePath = final
      task.ext = path.extname(final).replace('.', '') || task.ext
      const size = fs.statSync(final).size
      task.receivedBytes = size
      task.totalBytes = size
      task.pausedByUser = false
      task.status = 'completed'
      task.stage = '已停止 · 已保存'
      task.progress = 1
      task.speed = 0
      task.eta = 0
      task.finishedAt = Date.now()
    } catch (err) {
      if (!this.alive(task)) return
      task.status = 'failed'
      task.error = (err as Error).message || '保存录制文件失败'
      task.stage = '保存失败'
      task.finishedAt = Date.now()
    }
    this.emit(task)
    await this.cleanupTemp(task)
    this.persistSoon()
    this.pump()
  }

  /** 取消：仅对未结束的任务有效；直播任务取消即「停止并保存」 */
  cancel(id: string): DownloadTask | undefined {
    const task = this.tasks.get(id)
    if (!task || !this.alive(task)) return undefined
    if (task.live && (task.status === 'downloading' || task.status === 'paused')) {
      return this.stop(id)
    }
    // 已完成/失败/已取消的记录不允许再被改成“已取消”
    if (this.isTerminal(task.status)) return undefined
    task.pausedByUser = false
    if (task.status === 'downloading') {
      try {
        task.controller?.abort()
      } catch {
        /* ignore */
      }
    }
    task.status = 'cancelled'
    task.stage = '已取消'
    task.speed = 0
    task.eta = 0
    task.prio = undefined
    this.emit(task)
    this.persistSoon()
    // 下载目录里的隐藏产物（.omnifetch-* 及其 .part）取消后必须删除，否则会永久残留；
    // %TEMP% 下的临时目录仍保留，刚取消马上点继续时 HLS 分片仍可复用。
    this.cleanupEnginePath(task)
    return toPublic(task)
  }

  remove(id: string): void {
    const task = this.tasks.get(id)
    if (!task) return
    // 先移出队列再中止，遗留回调会因 alive 检查而不再推送，避免前端“复活”
    this.tasks.delete(id)
    if (task.status === 'downloading' || task.status === 'merging') {
      task.pausedByUser = false
      try {
        task.controller?.abort()
      } catch {
        /* ignore */
      }
    }
    this.onRemoved?.(id)
    void this.cleanupTemp(task)
    this.persistSoon()
    this.pump()
  }

  clearFinished(): void {
    for (const [id, task] of this.tasks) {
      if (this.isTerminal(task.status)) {
        this.tasks.delete(id)
        this.onRemoved?.(id)
        void this.cleanupTemp(task)
      }
    }
    this.persistSoon()
  }

  /** 批量下载时同一目录只弹一次资源管理器：1 秒防抖，任务完成间隔很短就合并成一次 */
  private openFolderSoon(dir: string): void {
    this.folderOpenDirs.add(dir)
    if (this.folderOpenTimer) clearTimeout(this.folderOpenTimer)
    this.folderOpenTimer = setTimeout(() => {
      this.folderOpenTimer = null
      const dirs = [...this.folderOpenDirs]
      this.folderOpenDirs.clear()
      for (const target of dirs) {
        void shell.openPath(target).catch(() => undefined)
      }
    }, 1000)
  }

  /** 导出可迁移的下载历史（只含已结束任务，不含运行态） */
  exportHistory(): DownloadTask[] {
    return this.list().filter((task) => this.isTerminal(task.status))
  }

  /** 导入下载历史：只恢复记录，不启动下载；旧电脑上的文件路径在本机不存在时清空 */
  importHistory(input: unknown): number {
    const kinds = new Set(['video', 'audio', 'image', 'document', 'code', 'archive', 'netdisk', 'subtitle', 'other'])
    const engines = new Set(['http', 'hls', 'dash', 'ytdlp', 'page', 'baidu', 'netdisk', 'merge', 'danmaku', 'torrent'])
    let count = 0
    for (const raw of Array.isArray(input) ? input : []) {
      if (!raw || typeof raw !== 'object') continue
      const record = raw as Partial<DownloadTask>
      const status = record.status
      if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') continue
      const title = String(record.title || '').trim().slice(0, 300)
      const url = String(record.url || '').trim()
      if (!title || !url) continue
      if ([...this.tasks.values()].some((task) => task.url === url && task.title === title && this.isTerminal(task.status))) {
        continue
      }
      const kind = kinds.has(String(record.kind)) ? (record.kind as ResourceItem['kind']) : 'other'
      const engine = engines.has(String(record.engine)) ? (record.engine as ResourceItem['engine']) : 'http'
      const ext = String(record.ext || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin'
      const totalBytes = Math.max(0, Number(record.totalBytes) || 0)
      const completed = status === 'completed'
      const savePath = typeof record.savePath === 'string' && record.savePath && fs.existsSync(record.savePath) ? record.savePath : ''
      const itemId = String(record.itemId || '')
      const item: ResourceItem = {
        id: itemId || crypto.randomUUID(),
        url,
        kind,
        title,
        ext,
        site: String(record.site || ''),
        engine,
        source: 'page',
        downloadable: false
      }
      const task: InternalTask = {
        id: crypto.randomUUID(),
        itemId: item.id,
        url,
        kind,
        title,
        ext,
        savePath,
        engine,
        status,
        totalBytes,
        receivedBytes: completed ? totalBytes : 0,
        speed: 0,
        eta: 0,
        progress: completed ? 1 : 0,
        stage: completed ? '已完成' : status === 'failed' ? '失败' : '已取消',
        error: typeof record.error === 'string' ? record.error : undefined,
        createdAt: Number(record.createdAt) || Date.now(),
        finishedAt: Number(record.finishedAt) || Date.now(),
        source: record.source,
        site: record.site,
        live: false,
        item
      }
      this.tasks.set(task.id, task)
      count++
    }
    if (count) {
      this.persistSoon()
    }
    return count
  }

  stats() {
    const all = [...this.tasks.values()]
    return {
      total: all.length,
      active: this.countActive(),
      queued: all.filter((t) => t.status === 'queued').length,
      completed: all.filter((t) => t.status === 'completed').length,
      failed: all.filter((t) => t.status === 'failed').length
    }
  }

  private pump(): void {
    const settings = getSettings()
    const max = Math.max(1, settings.maxConcurrent)
    // 以任务真实状态校正计数，避免取消/中止竞态把 active 永久卡住
    this.active = this.countActive()
    while (this.active < max) {
      const next = [...this.tasks.values()]
        // 自动重试的退避时间未到，先不调度
        .filter((t) => t.status === 'queued' && !t.settle && (!t.retryAt || t.retryAt <= Date.now()))
        // 用户点「立即开始/继续」的任务（prio 更大）优先，其余按创建时间先来先下
        .sort((a, b) => (b.prio ?? 0) - (a.prio ?? 0) || a.createdAt - b.createdAt)[0]
      if (!next) break
      this.batchNotified = false
      const before = this.active
      // startTask 的同步段会立刻把状态改为 downloading，避免同一任务被重复选中；
      // 启动阶段的同步异常（建目录失败等）必须有兜底，否则任务卡在 downloading 永久占并发槽
      void this.startTask(next).catch((err) => {
        console.warn('[queue] startTask failed', err)
        if (this.alive(next)) {
          next.controller = undefined
          next.runId = undefined
          next.settle = undefined
          next.status = 'failed'
          next.error = (err as Error)?.message || '下载启动失败'
          next.stage = '失败'
          next.speed = 0
          next.eta = 0
          next.finishedAt = Date.now()
          this.emit(next)
          this.persistSoon()
        }
        this.active = this.countActive()
        this.pump()
      })
      this.active = this.countActive()
      // 防御：极端情况下 startTask 未能启动该任务，避免 while 死循环
      if (this.active === before && next.status === 'queued') break
    }
  }

  /** 设置变化后立即生效：并发数、限速、保存目录等不需要等 2.5s 的兜底定时器 */
  refreshSettings(): void {
    const settings = getSettings()
    getGlobalPacer(settings.speedLimitKbps)
    this.pump()
    this.persistSoon()
  }

  private async startTask(task: InternalTask): Promise<void> {
    if (task.status !== 'queued' || !this.alive(task)) return
    if (task.controller && !task.controller.signal.aborted) {
      try {
        task.controller.abort()
      } catch {
        /* ignore */
      }
    }
    // 本轮令牌：旧一轮的 catch/finally 发现令牌变了就什么都不做
    const runId = ++this.runSeq
    task.runId = runId
    task.prio = undefined
    task.retryAt = undefined
    // 本轮真正结束（引擎退出 / 直播合并完成）后 resolve：stop() 等它而不是轮询 controller
    let settleResolve: () => void = () => undefined
    const settle = new Promise<void>((resolve) => {
      settleResolve = resolve
    })
    task.settle = settle
    const settings = getSettings()
    const controller = new AbortController()
    task.controller = controller
    task.status = 'downloading'
    task.error = undefined
    task.stage = task.engine === 'ytdlp' ? '解析中' : '连接中'
    task.receivedBytes = 0
    task.speed = 0
    task.eta = 0
    task.lastBytes = 0
    task.lastTick = Date.now()
    this.emit(task)

    // 每次 await 之后、进行任何后处理前都要确认本轮仍然有效：
    // 取消（aborted + status=cancelled）、暂停（status=paused）、直播停止合并（merging）
    // 以及被新一轮接管都不允许继续落盘或标记完成。
    const assertRunning = (): void => {
      if (task.runId !== runId || !this.alive(task) || controller.signal.aborted || task.status !== 'downloading') {
        throw abortError()
      }
    }

    const tempDir = path.join(tempRoot(), 'tasks', task.id)
    const variant = task.item.variants?.find((v) => v.id === task.item.selectedVariantId) ?? task.item.variants?.[0]

    const runtime = {
      signal: controller.signal,
      progress: (received: number, total: number, stage?: string) => this.handleProgress(task, received, total, stage),
      note: (message: string) => {
        task.stage = message
        this.emit(task)
      }
    }

    try {
      // 目录创建也可能抛错（磁盘满 / 权限不足 / TEMP 被清理）：放在 try 内，失败才会走 finally 释放并发槽
      ensureDir(tempDir)
      let cookiesFile: string | undefined
      if (task.engine === 'ytdlp' || task.item.engine === 'ytdlp') {
        cookiesFile = (await exportCookiesFor(task.item.pageUrl || task.url)) ?? undefined
      }
      // 社交平台视频的 variant 直接指向不同清晰度的媒体直链（engine=http）：下载时用选中 variant 的直链
      const socialVariantUrl = task.engine === 'http' && variant?.url ? variant.url : undefined
      const output = await runEngine(task.engine, {
        taskId: task.id,
        url: socialVariantUrl || task.url,
        candidateUrls: variant?.candidateUrls,
        headers: task.item.headers,
        savePath: task.enginePath || task.savePath,
        tempDir,
        connections: settings.connections,
        speedLimitKbps: settings.speedLimitKbps,
        runtime,
        variantUrl: task.engine === 'hls' ? variant?.url : undefined,
        // HLS 主清单的分离音轨（EXT-X-MEDIA）跟着所选清晰度走
        audioPlaylistUrl: task.engine === 'hls' ? variant?.audioUrl : undefined,
        clip: task.item.clip,
        // 嗅探自动配对出来的「视频+音轨」条目
        audioUrl: task.engine === 'merge' ? variant?.audioUrl || task.item.audioUrl : undefined,
        formatHint: variant?.formatId,
        pageUrl: task.item.pageUrl,
        cookiesFile,
        baidu: task.item.baidu,
        netdisk: task.item.netdisk,
        torrent: task.item.torrent,
        direct: task.item.source === 'direct',
        live: task.live,
        refreshLiveUrl:
          task.live && task.item.pageUrl && this.liveSourceResolver
            ? () => this.liveSourceResolver!(task.item.pageUrl!)
            : undefined
      })
      assertRunning()
      let final = await this.finalizeFile(task, output.file, controller.signal)
      assertRunning()
      if (task.item.watermark && (task.item.kind === 'image' || task.item.kind === 'video')) {
        task.stage = '去除水印…'
        this.emit(task)
        try {
          const parsed = path.parse(final)
          // 注意：不能用 slice(0, -ext.length)，无扩展名时 -0 会得到空字符串导致目标路径变成 ".wm"
          const target = path.join(parsed.dir, parsed.name + '.wm' + parsed.ext)
          await removeWatermark(final, task.item.watermark, target, controller.signal)
          assertRunning()
          // 原子替换：先把原文件改名成备份，再让新文件顶替，最后删备份；
          // 避免 unlink 后 rename 前崩溃导致原文件丢失、只剩 .wm 残留
          const backup = target + '.bak'
          try {
            fs.renameSync(final, backup)
          } catch {
            /* 原文件改名失败：保留原文件，放弃去水印结果 */
            throw new Error('原文件被占用，无法替换')
          }
          try {
            fs.renameSync(target, final)
          } catch (err) {
            try {
              fs.renameSync(backup, final)
            } catch {
              /* ignore */
            }
            throw err
          }
          try {
            fs.unlinkSync(backup)
          } catch {
            /* ignore */
          }
        } catch (err) {
          if (isAbortError(err as Error) || controller.signal.aborted) throw err
          task.stage = '去水印失败，已保留原文件：' + (err as Error).message
        }
        assertRunning()
      }
      if (
        task.item.burnDanmaku &&
        task.item.bilibili &&
        task.item.kind === 'video' &&
        !task.item.live &&
        /\.(mp4|mkv|mov)$/i.test(final)
      ) {
        task.stage = '生成弹幕版…'
        this.emit(task)
        try {
          const assFile = path.join(tempRoot(), 'tasks', task.id, 'danmaku.ass')
          ensureDir(path.dirname(assFile))
          await writeDanmakuAss(
            'https://api.bilibili.com/x/v1/dm/list.so?oid=' + encodeURIComponent(task.item.bilibili.cid),
            {
              Referer: task.item.bilibili.url,
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
            },
            assFile,
            controller.signal
          )
          const parsed = path.parse(final)
          const out = path.join(parsed.dir, parsed.name + '.burn-tmp' + parsed.ext)
          const filterPath = assFile.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
          await ffmpegArgs(
            [
              '-y',
              '-i',
              final,
              '-vf',
              "ass='" + filterPath + "'",
              '-c:v',
              'libx264',
              '-preset',
              'veryfast',
              '-crf',
              '22',
              '-c:a',
              'aac',
              '-b:a',
              '192k',
              out
            ],
            60 * 60 * 1000,
            controller.signal
          )
          const backup = final + '.burn-bak'
          try {
            fs.renameSync(final, backup)
          } catch {
            fs.rmSync(out, { force: true })
            throw new Error('原视频被占用，无法替换')
          }
          try {
            fs.renameSync(out, final)
            fs.rmSync(backup, { force: true })
          } catch {
            try {
              fs.renameSync(backup, final)
            } catch {
              fs.copyFileSync(backup, final)
            }
            fs.rmSync(out, { force: true })
            throw new Error('弹幕版替换失败，已还原原视频')
          }
          output.totalBytes = fs.statSync(final).size
        } catch (err) {
          if (isAbortError(err as Error) || controller.signal.aborted) throw err
          task.stage = '弹幕版生成失败，已保留原视频：' + (err as Error).message
        }
        assertRunning()
      }
      if (
        settings.writeCover &&
        task.item.kind === 'video' &&
        task.item.thumbnail &&
        /\.(mp4|m4v|mov)$/i.test(final)
      ) {
        task.stage = '写入封面…'
        this.emit(task)
        try {
          const parsed = path.parse(final)
          const coverFile = path.join(tempRoot(), 'tasks', task.id, 'cover' + (path.extname(new URL(task.item.thumbnail).pathname) || '.jpg'))
          ensureDir(path.dirname(coverFile))
          const cover = await requestBuffer(task.item.thumbnail, {
            headers: task.item.headers,
            timeoutMs: 15000,
            maxBytes: 12 * 1024 * 1024,
            signal: controller.signal
          })
          fs.writeFileSync(coverFile, cover.body)
          const out = path.join(parsed.dir, parsed.name + '.cover-tmp' + parsed.ext)
          try {
            fs.rmSync(out, { force: true })
          } catch {
            /* ignore */
          }
          await ffmpegArgs(
            ['-y', '-i', final, '-i', coverFile, '-map', '0', '-map', '1', '-c', 'copy', '-disposition:v:1', 'attached_pic', out],
            60 * 60 * 1000,
            controller.signal
          )
          assertRunning()
          const backup = final + '.cover-bak'
          try {
            fs.renameSync(final, backup)
          } catch {
            fs.rmSync(out, { force: true })
            throw new Error('原视频被占用，无法替换')
          }
          try {
            fs.renameSync(out, final)
            fs.rmSync(backup, { force: true })
          } catch {
            // 新文件替换失败：先把原视频放回去，绝不留下“最终文件不存在”的状态
            try {
              fs.renameSync(backup, final)
            } catch {
              fs.copyFileSync(backup, final)
            }
            fs.rmSync(out, { force: true })
            throw new Error('封面版替换失败，已还原原视频')
          }
          output.totalBytes = fs.statSync(final).size
        } catch (err) {
          if (isAbortError(err as Error) || controller.signal.aborted) throw err
          task.stage = '封面写入失败，已保留原视频：' + (err as Error).message
        }
        assertRunning()
      }
      assertRunning()
      task.status = 'completed'
      task.stage = '已完成'
      task.savePath = final
      task.ext = path.extname(final).replace('.', '') || task.ext
      task.totalBytes = output.totalBytes
      task.receivedBytes = output.totalBytes
      task.progress = 1
      task.speed = 0
      task.eta = 0
      task.finishedAt = Date.now()
      this.emit(task)
      await this.cleanupTemp(task)
      if (settings.openFolderAfter) this.openFolderSoon(path.dirname(final))
    } catch (err) {
      // 已被新一轮接管（继续/重启）或任务已删除：这一轮的异常不再改状态
      if (task.runId !== runId || !this.alive(task)) return
      let loginRequired: TaskLoginRequired | null = null
      if ((err as Error & { liveMergeFailed?: boolean }).liveMergeFailed && (task.status as TaskStatus) === 'merging') {
        // 停止录制时 ffmpeg 合并失败：保留分段并明确报错，不能当成功也不能当“未录制到内容”
        task.error = '停止时录制分段合并失败，原始分段已保留在：' + path.join(tempRoot(), 'tasks', task.id, 'live')
        task.stage = '合并失败 · 分段已保留'
        task.status = 'failed'
        task.finishedAt = Date.now()
      } else if (isAbortError(err) || controller.signal.aborted) {
        // pause/cancel/remove 已经写好目标状态；这里只处理“下载中途被中断但没人改过状态”的情况
        if (task.status === 'downloading') {
          if (task.pausedByUser) {
            task.status = 'paused'
            task.stage = '已暂停'
          } else {
            task.status = 'cancelled'
            task.stage = '已取消'
          }
        }
      } else {
        const message = (err as Error).message || '下载失败'
        task.error = message
        const retries = task.retries ?? 0
        // 登录失效重试没有意义，直接失败并弹登录窗，避免等 3s+8s 重试后才提示
        const hint = detectLoginRequired(message, {
          url: task.url,
          pageUrl: task.item.pageUrl,
          site: task.site,
          netdisk: task.item.netdisk
        })
        // 网络抖动 / 服务器临时抽风：自动退避重试；直播不重试（会下出重复片段）
        if (!hint && !task.live && retries < AUTO_RETRY_MAX && isRetryableError(err as Error)) {
          const delay = retries === 0 ? 3000 : 8000
          task.retries = retries + 1
          task.retryAt = Date.now() + delay
          task.status = 'queued'
          task.stage = '出错，' + Math.round(delay / 1000) + ' 秒后自动重试（' + task.retries + '/' + AUTO_RETRY_MAX + '）：' + message
          this.emit(task)
          this.persistSoon()
          setTimeout(() => {
            if (this.alive(task) && task.status === 'queued') {
              task.prio = Date.now()
              this.pump()
            }
          }, delay + 50)
        } else {
          task.status = 'failed'
          task.stage = '失败'
          task.finishedAt = Date.now()
          if (hint) {
            loginRequired = {
              taskId: task.id,
              title: task.title,
              label: hint.label,
              reason: hint.reason,
              provider: hint.provider,
              loginUrl: hint.loginUrl
            }
          }
        }
      }
      task.speed = 0
      task.eta = 0
      this.emit(task)
      if (loginRequired) {
        try {
          this.onLoginRequired?.(loginRequired)
        } catch {
          /* ignore */
        }
      }
    } finally {
      // 只有仍是本轮运行时才清空 controller，避免旧 finally 清掉新一轮的 controller
      if (task.runId === runId) {
        task.controller = undefined
        task.runId = undefined
      }
      // 引擎此时已真正退出（直播的 ffmpeg 合并也已完成），通知等待停止的任务
      settleResolve()
      if (task.settle === settle) task.settle = undefined
      this.active = this.countActive()
      this.pump()
      // 已删除的任务不再持久化 / 弹通知
      if (this.alive(task)) {
        // 失败/取消的普通任务：清掉下载目录里的隐藏临时文件，避免 .omnifetch-* 残留
        if (task.status === 'failed' || task.status === 'cancelled') this.cleanupEnginePath(task)
        this.persistSoon()
        // 一批任务全部结束时，弹通知 / 提示音（只触发一次）
        if (!this.batchNotified && this.active === 0 && batchAllDone([...this.tasks.values()])) {
          this.batchNotified = true
          const all = [...this.tasks.values()]
          notifyBatchComplete(
            all.filter((t) => t.status === 'completed').length,
            all.filter((t) => t.status === 'failed').length
          )
        }
      } else {
        // 任务已被删除：引擎退出后补一次清理（remove 时的清理可能撞上引擎占用文件）
        this.cleanupEnginePath(task)
        void this.cleanupTemp(task)
      }
    }
  }

  /** 将引擎产物重命名 / 转码为用户选择的目标格式 */
  private async finalizeFile(task: InternalTask, produced: string, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw abortError()
    if (!fs.existsSync(produced)) return produced
    const producedExt = path.extname(produced).replace('.', '').toLowerCase()
    // 字幕类（B 站 / YouTube）拿到的是 JSON，落盘时顺手转成 SRT；转不动就保留原始文件
    if (task.item.kind === 'subtitle' && producedExt === 'json') {
      const base = path.basename(produced, path.extname(produced))
      const srt = this.reserveOutput(path.join(path.dirname(produced), base + '.srt'))
      try {
        const converted = await convertJsonSubtitleToSrt(produced, srt)
        if (signal?.aborted) throw abortError()
        if (converted) {
          try {
            fs.unlinkSync(produced)
          } catch {
            /* ignore */
          }
          task.stage = '字幕已转成 SRT'
          return srt
        }
      } finally {
        this.releaseOutput(srt)
      }
    }
    const rawExt = producedExt
    const actualExt = rawExt === 'fmp4' ? 'mp4' : rawExt
    const chosen = task.item.format && task.item.format !== 'original' ? task.item.format.toLowerCase() : ''
    const desired = chosen || actualExt || task.ext
    const base = sanitizeFilename(task.title || 'download')
    // 直播录制（HLS→mp4）引擎直接写的就是最终路径：此时 produced 自己就在目标文件名上，
    // 再走 uniquePath 会把它当成「已存在同名文件」而改名出 (1)，所以先按原名判等
    const desiredPath = path.join(path.dirname(produced), base + '.' + desired)
    const needsConvert = actualExt !== desired
    let target = path.resolve(produced) === path.resolve(desiredPath) ? produced : uniquePath(desiredPath)
    // 转码是异步的，uniquePath 检查时目标文件还没生成：先占住名字，避免同名任务同时写一个文件
    if (needsConvert) target = this.reserveOutput(target)
    if (path.resolve(produced) === path.resolve(target)) {
      if (needsConvert) this.releaseOutput(target)
      return produced
    }
    if (!needsConvert) {
      try {
        fs.renameSync(produced, target)
        return target
      } catch {
        return produced
      }
    }
    task.stage = '转换格式 ' + desired.toUpperCase() + '…'
    this.emit(task)
    try {
      const converted = await convertMedia(produced, desired, target, signal)
      try {
        fs.unlinkSync(produced)
      } catch {
        /* ignore */
      }
      return converted
    } catch (err) {
      try {
        if (fs.existsSync(target) && fs.statSync(target).size === 0) fs.unlinkSync(target)
      } catch {
        /* ignore */
      }
      // 取消 / 暂停导致的转换中止不是格式转换失败：向上抛出，让队列保持暂停/取消状态
      if (isAbortError(err as Error) || signal?.aborted) throw err
      task.stage = '格式转换失败，已保留原始文件'
      // 引擎中间文件是隐藏名（.omnifetch-*），转换失败后必须改回可读文件名，
      // 否则任务显示完成、用户在下载目录里却看不到文件
      if (path.basename(produced).startsWith('.omnifetch-')) {
        try {
          const fallback = uniquePath(path.join(path.dirname(produced), base + '.' + (actualExt || task.ext || 'bin')))
          fs.renameSync(produced, fallback)
          return fallback
        } catch {
          /* 改名失败就保留隐藏文件，至少数据还在 */
        }
      }
      return produced
    } finally {
      this.releaseOutput(target)
    }
  }

  private handleProgress(task: InternalTask, received: number, total: number, stage?: string): void {
    task.receivedBytes = Math.max(0, received)
    if (total > 0) task.totalBytes = Math.max(total, task.receivedBytes)
    task.progress = task.totalBytes > 0 ? Math.min(1, task.receivedBytes / task.totalBytes) : 0
    if (stage) task.stage = stage

    const now = Date.now()
    const last = task.lastTick ?? now
    const deltaMs = now - last
    if (deltaMs >= 500) {
      const delta = task.receivedBytes - (task.lastBytes ?? 0)
      const speed = delta > 0 ? (delta * 1000) / deltaMs : 0
      task.speed = task.speed ? task.speed * 0.6 + speed * 0.4 : speed
      task.eta = task.speed > 0 && task.totalBytes > 0 ? Math.max(0, Math.round((task.totalBytes - task.receivedBytes) / task.speed)) : 0
      task.lastTick = now
      task.lastBytes = task.receivedBytes
    }
    if (now - (task.lastEmit ?? 0) >= 250) {
      task.lastEmit = now
      this.emit(task)
    }
  }

  private emit(task: InternalTask): void {
    // 已删除的任务不再推送，避免前端把刚删掉的记录“复活”
    if (!this.alive(task)) return
    this.onUpdate(toPublic(task))
  }

  private async cleanupTemp(task: InternalTask): Promise<void> {
    // 下载目录里的隐藏产物（.omnifetch-* / .part）也一起清掉，避免 GB 级残留
    this.cleanupEnginePath(task)
    try {
      await rmrf(path.join(tempRoot(), 'tasks', task.id))
    } catch {
      /* ignore */
    }
  }

  /** 删除下载目录中本任务的隐藏临时文件；直播任务的 enginePath 就是最终文件，绝不能删 */
  private cleanupEnginePath(task: InternalTask): void {
    if (task.live || !task.enginePath || task.enginePath === task.savePath) return
    // 只清理本队列生成的隐藏文件，避免误删用户的已完成文件
    if (!path.basename(task.enginePath).startsWith('.omnifetch-')) return
    for (const target of [task.enginePath, task.enginePath + '.part']) {
      try {
        fs.rmSync(target, { force: true })
      } catch {
        /* 文件正被引擎占用时删不掉，等引擎退出后的 finally 再清 */
      }
    }
  }

  private persistSoon(): void {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persist()
    }, 1200)
  }

  /** 序列化任务历史（按创建时间倒序保留最新 500 条，避免任务多时反而把新任务截掉） */
  private serialize(): string {
    const data = [...this.tasks.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 500)
      // enginePath 也要持久化：重启后继续下载要靠它找到临时文件做断点续传
      .map((t) => ({ ...toPublic(t), enginePath: t.enginePath, item: t.item }))
    return JSON.stringify({ version: 1, tasks: data })
  }

  private persist(): void {
    const seq = ++this.writeSeq
    try {
      const payload = this.serialize()
      const file = userFile(HISTORY_FILE)
      // 异步串行写：不阻塞主进程；上一条还没写完时排队，避免旧数据覆盖新数据
      this.writeChain = this.writeChain
        .then(async () => {
          // 已有更新的落盘请求（或已同步 flush）：直接跳过，别用旧数据覆盖新数据
          if (seq !== this.writeSeq) return
          const tmp = file + '.tmp'
          await fs.promises.writeFile(tmp, payload, 'utf8')
          if (seq !== this.writeSeq) {
            try {
              fs.rmSync(tmp, { force: true })
            } catch {
              /* ignore */
            }
            return
          }
          // 先写临时文件再原子 rename：进程被杀也不会留下截断的 tasks.json
          await fs.promises.rename(tmp, file)
        })
        .catch((err) => console.warn('[queue] persist failed', err))
    } catch (err) {
      console.warn('[queue] persist failed', err)
    }
  }

  /** 退出前同步落盘：下载中强杀也不会把 tasks.json 写成截断的空文件 */
  persistNow(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    // 让排队中的旧异步写入作废
    this.writeSeq++
    try {
      const file = userFile(HISTORY_FILE)
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, this.serialize(), 'utf8')
      fs.renameSync(tmp, file)
    } catch (err) {
      console.warn('[queue] persistNow failed', err)
    }
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(userFile(HISTORY_FILE), 'utf8')
      const parsed = JSON.parse(raw) as { tasks?: Array<DownloadTask & { item: ResourceItem }> }
      for (const entry of parsed.tasks ?? []) {
        if (!entry?.id || !entry.item) continue
        const status: TaskStatus = ['queued', 'downloading', 'merging'].includes(entry.status)
          ? 'paused'
          : (entry.status as TaskStatus)
        const task: InternalTask = {
          ...entry,
          status,
          speed: 0,
          eta: 0,
          item: entry.item,
          controller: undefined,
          runId: undefined,
          prio: undefined
        }
        if (status === 'paused' && ['queued', 'downloading', 'merging'].includes(entry.status)) {
          task.stage = '上次退出时中断，可继续下载'
        }
        this.tasks.set(task.id, task)
      }
    } catch {
      // 历史文件截断/非法 JSON：先改名备份，避免下一次落盘把仅剩的数据覆盖掉
      try {
        const file = userFile(HISTORY_FILE)
        if (fs.existsSync(file)) fs.renameSync(file, file + '.bak')
      } catch {
        /* ignore */
      }
    }
  }
}
