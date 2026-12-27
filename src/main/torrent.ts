import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { tempRoot } from './paths'
import { requestBuffer } from './util/net'

export interface TorrentFileInfo {
  index: number
  name: string
  path: string
  length: number
}

export interface TorrentInfo {
  name: string
  infoHash: string
  files: TorrentFileInfo[]
}

let client: any = null
let clientPromise: Promise<any> | null = null
/** 同一种子同时只允许一个下载任务使用，避免 webtorrent 判重复种子 */
const sourceLocks = new Map<string, Promise<void>>()

function abortError(): Error {
  return Object.assign(new Error('ABORTED'), { name: 'AbortError' })
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

/** 等待 promise，但 AbortSignal 触发时立即以 AbortError 退出（避免已取消任务卡在长等待） */
function waitAbortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal)
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

async function newClient(): Promise<any> {
  // webtorrent v3 是 ESM，动态导入避免影响主进程启动
  const mod = (await import('webtorrent')) as unknown as { default: new (opts?: unknown) => any }
  const WebTorrent = mod.default
  const instance = new WebTorrent({ utp: false, maxConns: 55 })
  instance.on('error', (err: Error) => console.warn('[torrent] client error', err.message))
  return instance
}

async function getClient(): Promise<any> {
  if (!clientPromise) {
    clientPromise = (async () => {
      client = await newClient()
      return client
    })()
  }
  return clientPromise
}

async function acquireSource(source: string, signal?: AbortSignal): Promise<() => void> {
  throwIfAborted(signal)
  const previous = sourceLocks.get(source) || Promise.resolve()
  let releaseCurrent!: () => void
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve
  })
  sourceLocks.set(source, previous.then(() => current))
  let released = false
  const release = () => {
    if (released) return
    released = true
    releaseCurrent()
  }
  try {
    await waitAbortable(previous, signal)
    throwIfAborted(signal)
  } catch (err) {
    // 在排队等待期间被取消：立刻放掉自己的占位，后面的等待者仍按 previous 的顺序继续
    release()
    throw err
  }
  return release
}

export async function destroyTorrentClient(): Promise<void> {
  const instance = client
  client = null
  clientPromise = null
  if (!instance) return
  await new Promise<void>((resolve) => {
    try {
      instance.destroy(() => resolve())
    } catch {
      resolve()
    }
  })
}

export function isTorrentInput(input: string): boolean {
  return /^magnet:\?/i.test(input) || /\.torrent(?:[?#]|$)/i.test(input)
}

async function toTorrentId(
  input: string,
  signal?: AbortSignal
): Promise<{ id: string | Buffer; cleanup: () => void }> {
  throwIfAborted(signal)
  if (/^magnet:\?/i.test(input)) return { id: input, cleanup: () => undefined }
  if (/^file:\/\//i.test(input)) {
    const file = decodeURIComponent(new URL(input).pathname.replace(/^\//, ''))
    return { id: fs.readFileSync(file), cleanup: () => undefined }
  }
  const response = await requestBuffer(input, {
    timeoutMs: 30000,
    maxBytes: 10 * 1024 * 1024,
    signal
  })
  throwIfAborted(signal)
  if (response.status >= 400) throw new Error('种子文件下载失败（HTTP ' + response.status + '）')
  return { id: response.body, cleanup: () => undefined }
}

function waitReady(torrent: any, signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
  // 必须在挂监听前检查：已经 aborted 的 signal 不会再触发 abort 事件
  if (signal?.aborted) return Promise.reject(abortError())
  if (torrent.ready) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | null = null
    let settled = false
    const done = (err?: Error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      torrent.removeListener('ready', onReady)
      torrent.removeListener('error', onError)
      err ? reject(err) : resolve()
    }
    const onReady = () => done()
    const onError = (err: Error) => done(err)
    const onAbort = () => done(Object.assign(new Error('ABORTED'), { name: 'AbortError' }))
    torrent.once('ready', onReady)
    torrent.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => done(new Error('获取种子信息超时（冷门资源可能需要更久）')), timeoutMs)
  })
}

async function removeTorrent(instance: any, torrent: any, destroyStore = true): Promise<void> {
  try {
    // 按实例移除，避免按 infoHash 误伤另一个客户端里的同一种子
    await instance.remove(torrent, { destroyStore })
  } catch {
    try {
      torrent.destroy({ destroyStore })
    } catch {
      /* ignore */
    }
  }
}

/** 种子里的 path 不能逃出下载临时目录（防恶意种子 path traversal） */
function safeTorrentPath(base: string, relative: string): string {
  const root = path.resolve(base)
  const target = path.resolve(root, relative)
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error('种子包含非法文件路径，已拒绝下载：' + relative)
  }
  return target
}

/** 读取磁力 / 种子里的文件列表（只拉元数据，不下载文件内容） */
export async function probeTorrent(
  input: string,
  signal?: AbortSignal,
  timeoutMs = 180000
): Promise<TorrentInfo> {
  // 探测用独立客户端：即使同一种子正在下载，也不会被判重复种子
  let instance: any = null
  let torrent: any = null
  let probeDir = ''
  try {
    instance = await newClient()
    probeDir = path.join(tempRoot(), 'torrent-probe', randomUUID())
    fs.mkdirSync(probeDir, { recursive: true })
    const { id } = await toTorrentId(input, signal)
    torrent = instance.add(id, { path: probeDir, destroyStoreOnDestroy: true, deselect: true })
    await waitReady(torrent, signal, timeoutMs)
    const files: TorrentFileInfo[] = (torrent.files as any[]).map((file, index) => ({
      index,
      name: String(file.name || ''),
      path: String(file.path || file.name || ''),
      length: Number(file.length) || 0
    }))
    for (const file of files) safeTorrentPath(probeDir, file.path)
    return { name: String(torrent.name || 'BT 种子'), infoHash: String(torrent.infoHash || ''), files }
  } finally {
    // 客户端/临时目录的创建和 instance.add 都可能抛错，必须全部能在 finally 中释放
    if (instance) {
      if (torrent) await removeTorrent(instance, torrent, true)
      await new Promise<void>((resolve) => {
        try {
          instance.destroy(() => resolve())
        } catch {
          resolve()
        }
      })
    }
    if (probeDir) {
      try {
        fs.rmSync(probeDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

export interface TorrentDownloadResult {
  file: string
  totalBytes: number
}

/** 下载种子里的单个文件（不下完整包、不做种） */
export async function downloadTorrentFile(options: {
  source: string
  fileIndex: number
  savePath: string
  tempDir: string
  signal: AbortSignal
  progress: (received: number, total: number, stage?: string) => void
}): Promise<TorrentDownloadResult> {
  options.progress(0, 0, '等待同种子其它文件…')
  const release = await acquireSource(options.source, options.signal)
  try {
    throwIfAborted(options.signal)
    const instance = await getClient()
    throwIfAborted(options.signal)
    fs.mkdirSync(options.tempDir, { recursive: true })
    const { id } = await toTorrentId(options.source, options.signal)
    throwIfAborted(options.signal)
    const torrent = instance.add(id, { path: options.tempDir, destroyStoreOnDestroy: false, deselect: true })
    try {
      options.progress(0, 0, '读取种子信息…')
      await waitReady(torrent, options.signal, 180000)
      const files = torrent.files as any[]
      const target = files[options.fileIndex]
      if (!target) throw new Error('种子里找不到指定文件')
      safeTorrentPath(options.tempDir, String(target.path || target.name))
      for (const file of files) file.deselect()
      target.select()
      const total = Number(target.length) || 0
      await new Promise<void>((resolve, reject) => {
        let timer: NodeJS.Timeout | null = null
        let lastBytes = Math.round((Number(target.progress) || 0) * total)
        let lastGrow = Date.now()
        const finish = (err?: Error) => {
          if (timer) clearInterval(timer)
          options.signal.removeEventListener('abort', onAbort)
          target.removeListener('done', onDone)
          torrent.removeListener('error', onError)
          err ? reject(err) : resolve()
        }
        const onAbort = () => finish(Object.assign(new Error('ABORTED'), { name: 'AbortError' }))
        const onError = (err: Error) => finish(err)
        const onDone = () => finish()
        options.signal.addEventListener('abort', onAbort, { once: true })
        torrent.once('error', onError)
        target.once('done', onDone)
        timer = setInterval(() => {
          const received = Math.round((Number(target.progress) || 0) * total)
          if (received > lastBytes) {
            lastBytes = received
            lastGrow = Date.now()
          } else if (Date.now() - lastGrow > 60000) {
            finish(new Error('BT 下载 60 秒没有进度，可能没有可用节点'))
            return
          }
          options.progress(received, total, '下载中')
        }, 500)
        if (target.progress === 1) onDone()
      })
      // 用 WebTorrent 的流写文件：种子里带 : ? * 等字符时，磁盘文件名会被 store 改写
      fs.mkdirSync(path.dirname(options.savePath), { recursive: true })
      // 大文件从 BT 缓存复制到目标路径时同样要响应取消/暂停，不能一直写到结束
      await pipeline(target.createReadStream(), fs.createWriteStream(options.savePath), { signal: options.signal })
      const size = fs.statSync(options.savePath).size
      options.progress(size, size, '完成')
      return { file: options.savePath, totalBytes: size }
    } finally {
      // 暂停/失败保留 store，下一次继续或自动重试可续传；完成后的临时文件由队列清理
      await removeTorrent(instance, torrent, false)
    }
  } finally {
    release()
  }
}
