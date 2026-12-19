// 123 云盘适配器（移植自 link-downloader 2.7.0 的 Go 实现：
//   pan/internal/provider/pan123/api.go、share.go、download.go、login.go、transfer.go；
//   分享链接识别参考 pan/internal/share/detect.go，错误处理风格参考 src/main/baidu.ts）
// 纯 Node/TypeScript：不 import electron，也不直接使用 node 网络模块，HTTP 全部走 ./http.ts。
import { Buffer } from 'node:buffer'
import type { NetdiskFileData, NetdiskFileRef, NetdiskItemRef } from '../../shared/netdisk'
import { fetchJson, NETDISK_UA } from './http'
import type { NetdiskAdapter, NetdiskContext, NetdiskListResult, NetdiskResolveResult } from './types'

const PROVIDER = 'pan123' as const
/** 分享、下载、用户信息接口（参考 api.go:14） */
const API_BASE = 'https://www.123pan.cn/b/api'
/** 扫码登录接口（参考 api.go:15） */
const LOGIN_BASE = 'https://login.123pan.com/api'
const REFERER = 'https://www.123pan.com/'

/** 列分享目录时最多列出的文件数（超出部分通过 ctx.note 提示被截断） */
const MAX_LIST_FILES = 500
/** 防止超大分享把内存/请求打爆：最多进入的目录数、最深目录层数、单个目录最多翻页数 */
const MAX_LIST_DIRS = 300
const MAX_LIST_DEPTH = 16
const MAX_PAGES_PER_DIR = 100
/** 遍历时最多缓存的条目数（含目录），超过就截断 */
const MAX_VISITED_ENTRIES = 4000

/** 未登录时的统一提示（参考 share.go:23、download.go:62） */
const NEED_LOGIN_MESSAGE =
  '123云盘下载需要先登录：请在应用内完成 123云盘扫码登录后重试（浏览器 Cookie 无法用于下载接口）'
/** 临时转存目录名（参考 transfer.go:22，沿用原项目名字便于识别与清理） */
const TEMP_DIR_NAME = 'PanDL临时转存（可删除）'
/** 临时转存文件保留 2 小时后由 sweepPan123TempFiles 清理（参考 transfer.go:25） */
const TEMP_SWEEP_AGE_MS = 2 * 60 * 60 * 1000
/** 扫码状态（参考 login.go:18-23） */
const QR_WAITING = 0
const QR_SCANNED = 1
const QR_REJECTED = 2
const QR_ALLOWED = 3
const QR_EXPIRED = 4
/** 微信扫码平台编号（参考 login.go:26） */
const PLATFORM_WECHAT = 4
/** 分享者提取流量不足的错误码（参考 transfer.go:28） */
const CODE_NO_TRAFFIC = 5113
/** 提取码错误的错误码（参考 share.go:111） */
const CODE_WRONG_PASSWORD = 5103

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

/** 123 接口的通用返回结构（参考 api.go:20-24；字段类型未知时按 unknown 处理，解析时校验） */
interface Pan123ApiEnvelope<T> {
  code?: unknown
  message?: unknown
  data?: T | null
}

interface Pan123ApiResult<T> {
  code: number
  message: string
  data: T | undefined
}

/** 123 接口返回的业务错误码（需要区分 5113 时用） */
class Pan123CodeError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(message)
    this.name = 'Pan123CodeError'
    this.code = code
  }
}

/** 把接口里的数字/字符串统一成字符串（FileId 在 JSON 里可能是数字，也可能是字符串） */
function scalarText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function numberOr(value: unknown, fallback: number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return fallback
}

/** 发给 123 接口的 fileId：安全整数用 number（和 Go 的 int64 对齐），否则原样发字符串 */
function numericId(id: string): number | string {
  if (/^\d{1,15}$/.test(id)) {
    const value = Number(id)
    if (Number.isSafeInteger(value)) return value
  }
  return id
}

/** 依次尝试大小写不敏感的字段名取值（123 不同接口字段大小写不一致） */
function readFold(source: Record<string, unknown>, names: string[]): unknown {
  const wanted = new Set(names.map((name) => name.toLowerCase()))
  for (const [key, value] of Object.entries(source)) {
    if (wanted.has(key.toLowerCase())) return value
  }
  return undefined
}

function abortReason(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('已取消')
  error.name = 'AbortError'
  return error
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = (): void => {
      cleanup()
      reject(abortReason(signal))
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 调用 123 接口（参考 api.go:27-64：带 platform / App-Version / Referer，登录后带 Bearer 令牌） */
async function callApi<T>(
  ctx: NetdiskContext,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
  token?: string
): Promise<Pan123ApiResult<T>> {
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = 'Bearer ' + token
  const envelope = await fetchJson<Pan123ApiEnvelope<T>>(ctx, PROVIDER, url, {
    method,
    headers,
    ...(body === undefined ? {} : { json: body })
  })
  if (!envelope || typeof envelope !== 'object') throw new Error('123云盘返回了无法识别的数据')
  const code = numberOr(envelope.code, Number.NaN)
  if (!Number.isFinite(code)) throw new Error('123云盘返回了无法识别的数据（缺少错误码）')
  return {
    code,
    message: typeof envelope.message === 'string' ? envelope.message : '',
    data: envelope.data === null ? undefined : envelope.data
  }
}

/** 把 123 的「没找到下载地址」统一成可读错误 */
function downloadUrlFromData(data: unknown): string {
  if (typeof data === 'string' && /^https?:\/\//i.test(data)) return data
  if (data && typeof data === 'object') {
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (typeof value === 'string' && value && key.toLowerCase() === 'downloadurl') return value
    }
  }
  throw new Error('123云盘没有返回下载地址，请稍后重试或重新解析分享')
}

function loginExpiredError(): Error {
  return new Error('123云盘登录已过期，请重新扫码登录后重试')
}

// ---------------------------------------------------------------------------
// 分享链接解析（参考 share/detect.go:35-36、share.go:69-85）
// ---------------------------------------------------------------------------

function shareKeyOf(ref: NetdiskItemRef): string {
  const direct = scalarText(ref.shareId)
  if (direct) return direct
  const url = typeof ref.shareUrl === 'string' ? ref.shareUrl : ''
  const old = /(?:123pan\.com|123pan\.cn|123684\.com|123865\.com|123912\.com|123592\.com)\/s\/([A-Za-z0-9_.-]+)/i.exec(url)
  if (old) return old[1].replace(/\.html?$/i, '')
  const fresh = /share\.123pan\.cn\/123pan\/([A-Za-z0-9_-]+)/i.exec(url)
  return fresh ? fresh[1] : ''
}

function sharePwdOf(ref: NetdiskItemRef): string {
  const direct = typeof ref.pwd === 'string' ? ref.pwd.trim() : ''
  if (direct) return direct
  const fromData = typeof ref.file?.data?.sharePwd === 'string' ? ref.file.data.sharePwd.trim() : ''
  if (fromData) return fromData
  try {
    const url = new URL(/^https?:\/\//i.test(ref.shareUrl || '') ? ref.shareUrl : 'https://' + (ref.shareUrl || ''))
    for (const name of ['pwd', 'password', 'passcode']) {
      const value = url.searchParams.get(name)
      if (value?.trim()) return value.trim()
    }
  } catch {
    /* 分享链接不合法时按无提取码处理 */
  }
  return ''
}

// ---------------------------------------------------------------------------
// 分享目录列表（参考 share.go:36-156）
// ---------------------------------------------------------------------------

/** 分享目录里的原始条目（保留目录，递归时要用；对外只输出文件） */
interface RawShareEntry {
  id: string
  name: string
  isDir: boolean
  size: number
  etag: string
  s3KeyFlag: string
  parentId: string
  relPath: string
}

interface Pan123ShareItem {
  FileId?: unknown
  FileName?: unknown
  Type?: unknown
  Size?: unknown
  Etag?: unknown
  S3KeyFlag?: unknown
  UpdateAt?: unknown
}

interface Pan123ShareListData {
  Next?: unknown
  Expired?: unknown
  InfoList?: unknown
}

/** 单个目录翻页到底（参考 share.go:95-154） */
async function fetchShareDir(
  ctx: NetdiskContext,
  shareKey: string,
  pwd: string,
  parentId: string
): Promise<unknown[]> {
  const items: unknown[] = []
  for (let page = 1; page <= MAX_PAGES_PER_DIR; page++) {
    const params = new URLSearchParams({
      limit: '100',
      next: '1',
      orderBy: 'file_name',
      orderDirection: 'asc',
      shareKey,
      SharePwd: pwd,
      ParentFileId: parentId,
      Page: String(page),
      event: 'homeListFile',
      operateType: '1'
    })
    const result = await callApi<Pan123ShareListData>(ctx, 'GET', API_BASE + '/share/get?' + params.toString())
    if (result.code === CODE_WRONG_PASSWORD) {
      throw new Error(
        pwd
          ? '123云盘提取码错误，请检查分享链接里的提取码后重试'
          : '该 123 云盘分享需要提取码，请在分享链接后面加上 ?pwd=提取码 后重试'
      )
    }
    if (result.code !== 0) {
      const message = result.message
      if (/不存在|失效|取消|删除/.test(message)) {
        throw new Error('123云盘分享不存在、已取消或已过期' + (message ? '（' + message + '）' : ''))
      }
      throw new Error('123云盘读取文件列表失败：' + (message || '未知错误') + '（' + result.code + '）')
    }
    const data = result.data
    if (!data || typeof data !== 'object') throw new Error('123云盘返回的文件列表无法识别')
    if (data.Expired === true || String(data.Expired) === 'true') {
      throw new Error('123云盘分享已过期，请让分享者重新生成分享链接')
    }
    const list = Array.isArray(data.InfoList) ? data.InfoList : []
    for (const raw of list) items.push(raw)
    if (list.length === 0 || shareListEnded(data.Next)) break
  }
  return items
}

/** Next 为 -1 或空表示没有了（参考 share.go:145） */
function shareListEnded(next: unknown): boolean {
  if (next === undefined || next === null) return true
  const text = String(next).trim()
  return text === '' || text === '-1'
}

function toRawShareEntry(raw: unknown, parentId: string, parentRel: string): RawShareEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Pan123ShareItem
  const id = scalarText(item.FileId)
  const name = typeof item.FileName === 'string' ? item.FileName : ''
  if (!id || !name) return null
  const isDir = Number(item.Type) === 1
  const size = isDir ? -1 : numberOr(item.Size, 0)
  return {
    id,
    name,
    isDir,
    size,
    etag: typeof item.Etag === 'string' ? item.Etag : '',
    s3KeyFlag: typeof item.S3KeyFlag === 'string' ? item.S3KeyFlag : '',
    parentId,
    relPath: parentRel ? parentRel + '/' + name : name
  }
}

/** 跳过下载器临时文件 / 系统垃圾文件（需求：跳过 .part 之类无关文件） */
const IGNORED_FILE_SUFFIX_RE = /\.(part|part\d+|crdownload|aria2|tmp|temp|download|!ut)$/i

function isIgnoredShareFile(name: string): boolean {
  // macOS 的资源分叉文件（._xxx）不是用户要下载的内容
  if (name.startsWith('._')) return true
  return IGNORED_FILE_SUFFIX_RE.test(name)
}

interface WalkedShare {
  entries: RawShareEntry[]
  rootCount: number
  rootFirst: string
  /** 因为达到 500 个文件上限而截断 */
  fileLimitHit: boolean
  /** 因为目录层数/数量/翻页上限而截断 */
  otherLimitHit: boolean
}

/** 深度优先递归列出整个分享（参考 share.go:87-156，把 Go 的按需列目录改成一次列完） */
async function walkShare(ctx: NetdiskContext, shareKey: string, pwd: string): Promise<WalkedShare> {
  const entries: RawShareEntry[] = []
  let rootCount = 0
  let rootFirst = ''
  let fileCount = 0
  let dirCount = 0
  let stopped = false
  let fileLimitHit = false
  let otherLimitHit = false

  const stopForFileLimit = (): void => {
    stopped = true
    fileLimitHit = true
  }

  const visit = async (parentId: string, parentRel: string, depth: number): Promise<void> => {
    if (stopped) return
    const items = await fetchShareDir(ctx, shareKey, pwd, parentId)
    const before = entries.length
    const dirs: RawShareEntry[] = []
    for (const raw of items) {
      if (stopped) return
      const entry = toRawShareEntry(raw, parentId, parentRel)
      if (!entry) continue
      if (parentId === '0') {
        rootCount++
        if (!rootFirst) rootFirst = entry.name
      }
      if (entry.isDir) {
        dirCount++
        if (dirCount > MAX_LIST_DIRS || depth >= MAX_LIST_DEPTH || entries.length >= MAX_VISITED_ENTRIES) {
          otherLimitHit = true
          continue
        }
        entries.push(entry)
        dirs.push(entry)
        continue
      }
      if (isIgnoredShareFile(entry.name)) continue
      if (fileCount >= MAX_LIST_FILES) {
        stopForFileLimit()
        return
      }
      entries.push(entry)
      fileCount++
    }
    const added = entries.slice(before).filter((entry) => !entry.isDir).map((entry) => toNetdiskFile(entry, shareKey, pwd))
    if (added.length) ctx.onFiles?.(added)
    for (const dir of dirs) {
      if (stopped) return
      await visit(dir.id, dir.relPath, depth + 1)
    }
  }

  await visit('0', '', 0)
  return { entries, rootCount, rootFirst, fileLimitHit, otherLimitHit }
}

/** 分享标题（参考 share.go:76-84） */
function shareTitle(rootCount: number, rootFirst: string): string {
  if (rootCount === 0) return '（空分享）'
  if (rootCount === 1) return rootFirst
  return rootFirst + ' 等 ' + rootCount + ' 项'
}

/** 文件条目 → 界面/任务用的 NetdiskFile（私有参数放进 data，随任务持久化） */
function toNetdiskFile(entry: RawShareEntry, shareKey: string, pwd: string) {
  const data: NetdiskFileData = {
    shareKey,
    sharePwd: pwd || undefined,
    fileId: entry.id,
    name: entry.name,
    size: entry.size,
    etag: entry.etag,
    s3KeyFlag: entry.s3KeyFlag,
    parentFileId: entry.parentId,
    inSubdir: entry.relPath.includes('/')
  }
  return {
    fileId: entry.id,
    name: entry.name,
    size: entry.size >= 0 ? entry.size : undefined,
    relPath: entry.relPath,
    data
  }
}

// ---------------------------------------------------------------------------
// 自己网盘里的文件（临时转存用；参考 transfer.go:47-56、242-286）
// ---------------------------------------------------------------------------

interface Pan123OwnFile {
  FileId?: unknown
  FileName?: unknown
  Type?: unknown
  Size?: unknown
  Etag?: unknown
  S3KeyFlag?: unknown
  ParentFileId?: unknown
  UpdateAt?: unknown
}

function ownFileId(file: Pan123OwnFile | undefined): string {
  return scalarText(file?.FileId)
}

function ownFileType(file: Pan123OwnFile | undefined): number {
  return numberOr(file?.Type, 0)
}

function ownFileName(file: Pan123OwnFile | undefined): string {
  return typeof file?.FileName === 'string' ? file.FileName : ''
}

function ownFileEtag(file: Pan123OwnFile | undefined): string {
  return typeof file?.Etag === 'string' ? file.Etag : ''
}

function ownFileS3KeyFlag(file: Pan123OwnFile | undefined): string {
  return typeof file?.S3KeyFlag === 'string' ? file.S3KeyFlag : ''
}

function sameEtag(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase()
}

function compareNumericText(left: string, right: string): number {
  const a = Number(left)
  const b = Number(right)
  if (Number.isFinite(a) && Number.isFinite(b)) return a - b
  return left.localeCompare(right)
}

/** 列出自己网盘的一个目录（参考 transfer.go:243-272） */
async function listOwnFiles(
  ctx: NetdiskContext,
  token: string,
  parentId: string
): Promise<Pan123OwnFile[]> {
  const files: Pan123OwnFile[] = []
  for (let page = 1; page <= MAX_PAGES_PER_DIR; page++) {
    const params = new URLSearchParams({
      driveId: '0',
      limit: '100',
      next: '0',
      orderBy: 'file_id',
      orderDirection: 'desc',
      parentFileId: parentId,
      trashed: 'false',
      SearchData: '',
      Page: String(page),
      OnlyLookAbnormalFile: '0',
      event: 'homeListFile',
      operateType: '4',
      inDirectSpace: 'false'
    })
    const result = await callApi<{ Next?: unknown; InfoList?: unknown }>(
      ctx,
      'GET',
      API_BASE + '/file/list/new?' + params.toString(),
      undefined,
      token
    )
    if (result.code === 401) throw loginExpiredError()
    if (result.code !== 0) {
      throw new Error('读取 123 云盘文件列表失败：' + (result.message || '未知错误') + '（' + result.code + '）')
    }
    const list = Array.isArray(result.data?.InfoList) ? result.data.InfoList : []
    for (const raw of list) {
      if (raw && typeof raw === 'object') files.push(raw as Pan123OwnFile)
    }
    if (list.length === 0 || shareListEnded(result.data?.Next)) break
  }
  return files
}

/** 找到（或创建）临时转存文件夹，返回目录 ID；create=false 且不存在时返回空字符串（参考 transfer.go:198-240） */
let tempDirCache: { token: string; id: string } | null = null

async function ensureTempDir(ctx: NetdiskContext, token: string, create: boolean): Promise<string> {
  if (tempDirCache && tempDirCache.token === token) return tempDirCache.id
  const root = await listOwnFiles(ctx, token, '0')
  const existing = root.find((file) => ownFileType(file) === 1 && ownFileName(file) === TEMP_DIR_NAME)
  if (existing) {
    const id = ownFileId(existing)
    tempDirCache = { token, id }
    return id
  }
  if (!create) return ''
  const result = await callApi<{ Info?: Pan123OwnFile }>(ctx, 'POST', API_BASE + '/file/upload_request', {
    driveId: 0,
    etag: '',
    fileName: TEMP_DIR_NAME,
    parentFileId: 0,
    size: 0,
    type: 1,
    duplicate: 1,
    NotReuse: true,
    event: 'newCreateFolder'
  }, token)
  if (result.code === 401) throw loginExpiredError()
  if (result.code !== 0) {
    throw new Error('在 123 云盘创建临时转存文件夹失败：' + (result.message || '未知错误') + '（' + result.code + '）')
  }
  const id = ownFileId(result.data?.Info)
  if (!id) throw new Error('在 123 云盘创建临时转存文件夹失败：没有返回文件夹信息')
  tempDirCache = { token, id }
  return id
}

interface DownloadMeta {
  fileId: string
  name: string
  size: number
  etag: string
  s3KeyFlag: string
  parentId: string
  inSubdir: boolean
}

/** 转存任务（参考 transfer.go:128-159） */
async function copySaveToTemp(
  ctx: NetdiskContext,
  token: string,
  shareKey: string,
  pwd: string,
  meta: DownloadMeta,
  dirId: string,
  level: number
): Promise<string> {
  const result = await callApi<{ taskID?: unknown }>(
    ctx,
    'POST',
    API_BASE + '/restful/goapi/v1/file/copy/save',
    {
      fileList: [
        {
          fileID: numericId(meta.fileId),
          size: meta.size,
          etag: meta.etag,
          type: 0,
          parentFileID: numericId(dirId),
          fileName: meta.name,
          driveID: 0
        }
      ],
      shareKey,
      sharePwd: pwd || null,
      currentLevel: level,
      superAdmin: null
    },
    token
  )
  if (result.code === 401) throw loginExpiredError()
  if (result.code !== 0) {
    throw new Pan123CodeError(
      result.code,
      '123云盘转存失败：' + (result.message || '未知错误') + '（' + result.code + '）'
    )
  }
  const taskId = scalarText(result.data?.taskID)
  if (!taskId) throw new Error('123云盘转存没有返回任务编号')
  return taskId
}

/** 等转存任务完成（参考 transfer.go:162-195，最多 2 分钟） */
async function waitSaveTask(ctx: NetdiskContext, token: string, taskId: string): Promise<void> {
  const deadline = Date.now() + 2 * 60 * 1000
  while (Date.now() < deadline) {
    const result = await callApi<{ status?: unknown; reason?: unknown }>(
      ctx,
      'GET',
      API_BASE + '/restful/goapi/v1/file/copy/save/get?taskID=' + encodeURIComponent(taskId),
      undefined,
      token
    )
    if (result.code === 401) throw loginExpiredError()
    if (result.code !== 0) {
      throw new Error('查询 123 云盘转存进度失败：' + (result.message || '未知错误') + '（' + result.code + '）')
    }
    const status = numberOr(result.data?.status, 0)
    if (status === 2) return
    if (status !== 0 && status !== 1) {
      const reason = typeof result.data?.reason === 'string' && result.data.reason ? result.data.reason : '状态 ' + status
      throw new Error('123云盘转存失败：' + reason)
    }
    await sleep(1000, ctx.signal)
  }
  throw new Error('123云盘转存超时（2 分钟），请稍后重试')
}

interface TempCloudFile {
  fileId: string
  s3KeyFlag: string
  etag: string
  size: number
}

/** 把分享文件临时转存到本人网盘的临时目录（参考 transfer.go:66-126） */
async function transferToCloud(
  ctx: NetdiskContext,
  token: string,
  shareKey: string,
  pwd: string,
  meta: DownloadMeta
): Promise<TempCloudFile> {
  const dirId = await ensureTempDir(ctx, token, true)
  const before = await listOwnFiles(ctx, token, dirId)
  const beforeIds = new Set(before.map((file) => ownFileId(file)))
  // 网页版按「是否在子文件夹里」传 currentLevel；第一次传错时换另一个值再试（参考 transfer.go:87-97）
  const level = meta.inSubdir ? 1 : 0
  let taskId: string
  try {
    taskId = await copySaveToTemp(ctx, token, shareKey, pwd, meta, dirId, level)
  } catch (firstError) {
    try {
      taskId = await copySaveToTemp(ctx, token, shareKey, pwd, meta, dirId, 1 - level)
    } catch {
      throw firstError
    }
  }
  ctx.note?.('正在等待 123 云盘转存完成…')
  await waitSaveTask(ctx, token, taskId)
  const after = await listOwnFiles(ctx, token, dirId)
  let found: Pan123OwnFile | undefined
  for (const file of after) {
    const id = ownFileId(file)
    if (!id || beforeIds.has(id) || ownFileType(file) !== 0) continue
    if (!sameEtag(ownFileEtag(file), meta.etag)) continue
    if (!found || compareNumericText(id, ownFileId(found)) > 0) found = file
  }
  if (!found) {
    throw new Error('123 云盘转存没有产生可独立清理的新文件，可能有同内容文件正在下载，请稍后重试')
  }
  return {
    fileId: ownFileId(found),
    s3KeyFlag: ownFileS3KeyFlag(found),
    etag: ownFileEtag(found) || meta.etag,
    size: numberOr(found.Size, meta.size)
  }
}

// ---------------------------------------------------------------------------
// 下载地址解析（参考 download.go）
// ---------------------------------------------------------------------------

/** 从接口返回里取出下载地址；按 DownloadURL / DownloadUrl 大小写不敏感匹配（参考 download.go:154-163） */
async function shareDownloadUrl(
  ctx: NetdiskContext,
  token: string,
  shareKey: string,
  pwd: string,
  meta: DownloadMeta
): Promise<string> {
  const result = await callApi<unknown>(
    ctx,
    'POST',
    API_BASE + '/share/download/info',
    {
      shareKey,
      SharePwd: pwd,
      etag: meta.etag,
      fileId: numericId(meta.fileId),
      s3keyFlag: meta.s3KeyFlag,
      size: meta.size
    },
    token
  )
  if (result.code === 0) return downloadUrlFromData(result.data)
  if (result.code === 401) throw loginExpiredError()
  if (result.code === CODE_NO_TRAFFIC) {
    throw new Pan123CodeError(CODE_NO_TRAFFIC, '分享者的提取流量包已用完（5113）')
  }
  throw new Pan123CodeError(
    result.code,
    '123云盘：' + (result.message || '未知错误') + '（' + result.code + '）'
  )
}

/** 下载自己网盘里的文件（参考 download.go:124-129） */
async function ownDownloadUrl(
  ctx: NetdiskContext,
  token: string,
  file: DownloadMeta
): Promise<string> {
  const result = await callApi<unknown>(
    ctx,
    'POST',
    API_BASE + '/file/download_info',
    {
      driveId: 0,
      etag: file.etag,
      fileId: numericId(file.fileId),
      fileName: file.name,
      s3keyFlag: file.s3KeyFlag,
      size: file.size,
      type: 0
    },
    token
  )
  if (result.code === 0) return downloadUrlFromData(result.data)
  if (result.code === 401) throw loginExpiredError()
  throw new Pan123CodeError(
    result.code,
    '123云盘下载自己的文件失败：' + (result.message || '未知错误') + '（' + result.code + '）'
  )
}

/** 下载地址的 params 是 base64 编码的真实地址（参考 download.go:175-193） */
function unwrapDownloadParams(raw: string): string {
  try {
    const outer = new URL(raw)
    const params = outer.searchParams.get('params')
    if (!params) return raw
    // 同时兼容标准 base64 与 URL-safe base64（Go 里会依次尝试四种编码）
    const normalized = params.replace(/-/g, '+').replace(/_/g, '/')
    const decoded = Buffer.from(normalized, 'base64').toString('utf8').trim()
    if (!/^https?:\/\//i.test(decoded)) return raw
    const inner = new URL(decoded)
    if (!inner.host) return raw
    return inner.toString()
  } catch {
    return raw
  }
}

/** 下载直链要带 UA 和「下载地址所在站点」的 Referer（参考 download.go:111-114） */
function downloadHeaders(url: string): Record<string, string> {
  let referer = REFERER
  try {
    const parsed = new URL(url)
    referer = parsed.protocol + '//' + parsed.host + '/'
  } catch {
    /* 地址异常时用 123 的 Referer 兜底 */
  }
  return { 'User-Agent': NETDISK_UA, Referer: referer }
}

// ---------------------------------------------------------------------------
// 登录（参考 login.go）
// ---------------------------------------------------------------------------

export interface Pan123Account {
  uid: string
  nickname: string
  vip: boolean
  vipLabel: string
}

export interface Pan123LoginQr {
  /** 二维码编号，轮询结果时用 */
  uniId: string
  /** 二维码内容（123 的登录页地址） */
  qrUrl: string
  hint: string
}

export type Pan123LoginStatus = 'waiting' | 'scanned' | 'rejected' | 'expired' | 'confirmed'

export interface Pan123LoginPoll {
  status: Pan123LoginStatus
  /** status=confirmed 时返回 */
  token?: string
  /** status=confirmed 时返回的账号信息 */
  account?: Pan123Account
}

interface Pan123QrResult {
  loginStatus?: unknown
  scanPlatform?: unknown
  login_type?: unknown
  token?: unknown
}

/** 当前进程内保存的 123 登录令牌（扫码登录成功 / 手动设置后由 resolve 使用） */
let pan123Token = ''

function normalizeToken(token: string): string {
  return token
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .trim()
}

/** 设置当前 123 云盘登录令牌；传空字符串 / null 表示退出登录（供应用登录成功后调用） */
export function setPan123Token(token: string | null): void {
  pan123Token = normalizeToken(token ?? '')
}

export function getPan123Token(): string {
  return pan123Token
}

/** 生成登录二维码（参考 login.go:40-60） */
export async function startPan123Login(ctx: NetdiskContext = {}): Promise<Pan123LoginQr> {
  const result = await callApi<{ url?: unknown; uniID?: unknown }>(
    ctx,
    'GET',
    LOGIN_BASE + '/user/qr-code/generate'
  )
  if (result.code !== 0) {
    throw new Error('生成 123 云盘登录二维码失败：' + (result.message || '未知错误'))
  }
  const uniId = scalarText(result.data?.uniID)
  if (!uniId) throw new Error('生成 123 云盘登录二维码失败：返回数据不完整')
  const base =
    typeof result.data?.url === 'string' && result.data.url
      ? result.data.url
      : 'https://yun.123pan.cn/wx-app-login.html'
  const separator = base.includes('?') ? '&' : '?'
  const qrUrl =
    base + separator + 'env=production&uniID=' + encodeURIComponent(uniId) + '&source=123pan&type=login'
  return { uniId, qrUrl, hint: '请用 123云盘 App 或微信扫码登录' }
}

/** 微信扫码：先用 uniID 换微信授权码，再用授权码登录拿令牌（参考 login.go:121-145） */
async function wechatLoginToken(ctx: NetdiskContext, uniId: string): Promise<string> {
  const wx = await callApi<{ wxCode?: unknown }>(
    ctx,
    'POST',
    LOGIN_BASE + '/user/qr-code/wx_code',
    { uniID: uniId }
  )
  const wxCode = scalarText(wx.data?.wxCode)
  if (wx.code !== 0 || !wxCode) {
    throw new Error('123 云盘微信登录失败：' + (wx.message || '没有拿到微信授权码'))
  }
  const sign = await callApi<{ token?: unknown }>(ctx, 'POST', LOGIN_BASE + '/user/sign_in', {
    from: 'web',
    wechat_code: wxCode,
    type: PLATFORM_WECHAT,
    remember: true,
    gray: true
  })
  const token = scalarText(sign.data?.token)
  if (sign.code !== 200 || !token) {
    throw new Error('123 云盘微信登录失败：' + (sign.message || '没有拿到登录令牌'))
  }
  return token
}

/** 用令牌验证登录并取账号信息（参考 login.go:162-206） */
export async function loginPan123WithToken(
  token: string,
  ctx: NetdiskContext = {}
): Promise<Pan123Account> {
  const value = normalizeToken(token)
  if (!value) throw new Error('123 云盘登录令牌不能为空')
  const result = await callApi<Record<string, unknown>>(
    ctx,
    'GET',
    API_BASE + '/user/info',
    undefined,
    value
  )
  if (result.code === 401) throw loginExpiredError()
  if (result.code !== 0) {
    throw new Error('获取 123 云盘账号信息失败：' + (result.message || '未知错误') + '（' + result.code + '）')
  }
  const info = result.data
  if (!info || typeof info !== 'object') throw new Error('123 云盘账号信息无法识别')
  const vip = readFold(info, ['Vip', 'vip']) === true
  let vipLabel = ''
  if (vip) {
    vipLabel = 'VIP'
    const explain = readFold(info, ['VipExplain', 'vipexplain'])
    const expire = readFold(info, ['VipExpire', 'vipexpire'])
    if (typeof explain === 'string' && explain) vipLabel = explain
    else if (typeof expire === 'string' && expire) vipLabel = 'VIP（' + expire + ' 到期）'
  }
  const nickname = readFold(info, ['Nickname', 'nickname'])
  const account: Pan123Account = {
    uid: scalarText(readFold(info, ['UID', 'uid'])),
    nickname: typeof nickname === 'string' ? nickname : '',
    vip,
    vipLabel
  }
  setPan123Token(value)
  return account
}

/** 查询扫码结果（参考 login.go:62-118） */
export async function pollPan123Login(
  uniId: string,
  ctx: NetdiskContext = {}
): Promise<Pan123LoginPoll> {
  const id = uniId.trim()
  if (!id) throw new Error('缺少 123 云盘登录二维码编号')
  const result = await callApi<Pan123QrResult>(
    ctx,
    'GET',
    LOGIN_BASE + '/user/qr-code/result?uniID=' + encodeURIComponent(id) + '&remember=true&gray=true'
  )
  // 和 123 网页一致：code 0 = 等待/已扫码（看 loginStatus），code 200 = 手机已确认
  if (result.code !== 0 && result.code !== 200) {
    throw new Error('查询 123 云盘扫码结果失败：' + (result.message || '未知错误') + '（' + result.code + '）')
  }
  const data = result.data ?? {}
  let loginStatus = numberOr(data.loginStatus, QR_WAITING)
  let scanPlatform = numberOr(data.scanPlatform, 0)
  if (result.code === 200) {
    loginStatus = QR_ALLOWED
    const loginType = numberOr(data.login_type, 0)
    if (loginType !== 0) scanPlatform = loginType
  }
  switch (loginStatus) {
    case QR_WAITING:
      return { status: 'waiting' }
    case QR_SCANNED:
      return { status: 'scanned' }
    case QR_REJECTED:
      return { status: 'rejected' }
    case QR_EXPIRED:
      return { status: 'expired' }
    case QR_ALLOWED:
      break
    default:
      return { status: 'waiting' }
  }
  let token = scalarText(data.token)
  if (!token && scanPlatform === PLATFORM_WECHAT) token = await wechatLoginToken(ctx, id)
  if (!token) throw new Error('123 云盘扫码成功但没有拿到登录令牌，请重新扫码')
  const account = await loginPan123WithToken(token, ctx)
  return { status: 'confirmed', token, account }
}

/** 清理临时转存文件夹里超过 2 小时的文件（参考 transfer.go:303-335，需登录） */
export async function sweepPan123TempFiles(
  ctx: NetdiskContext = {},
  token = getPan123Token()
): Promise<number> {
  const value = normalizeToken(token)
  if (!value) throw new Error(NEED_LOGIN_MESSAGE)
  const dirId = await ensureTempDir(ctx, value, false)
  if (!dirId) return 0
  const files = await listOwnFiles(ctx, value, dirId)
  const cutoff = Date.now() - TEMP_SWEEP_AGE_MS
  const old = files.filter((file) => {
    if (ownFileType(file) !== 0) return false
    if (typeof file.UpdateAt !== 'string') return false
    const time = Date.parse(file.UpdateAt)
    return Number.isFinite(time) && time < cutoff
  })
  if (old.length === 0) return 0
  const result = await callApi<unknown>(
    ctx,
    'POST',
    API_BASE + '/file/trash',
    { driveId: 0, operation: true, fileTrashInfoList: old },
    value
  )
  if (result.code !== 0) {
    throw new Error('清理 123 云盘临时文件失败：' + (result.message || '未知错误') + '（' + result.code + '）')
  }
  return old.length
}

// ---------------------------------------------------------------------------
// 适配器实现
// ---------------------------------------------------------------------------

/** 当前进程内已转存过的临时文件（接口没有持久化字段，只能进程内复用，避免重复转存） */
const transferCache = new Map<string, TempCloudFile>()

function tokenOf(ref: NetdiskItemRef, file: NetdiskFileRef): string {
  if (pan123Token) return pan123Token
  const fromFile = typeof file.data?.token === 'string' ? file.data.token : ''
  if (fromFile) return normalizeToken(fromFile)
  const fromExtra = typeof ref.extra?.token === 'string' ? ref.extra.token : ''
  return fromExtra ? normalizeToken(fromExtra) : ''
}

/** 从 file.data 组装解析下载地址需要的参数（data 为空时会在后面重新列一遍分享） */
function metaFromFile(file: NetdiskFileRef): DownloadMeta {
  const data = file.data ?? {}
  return {
    fileId: scalarText(file.fileId) || scalarText(data.fileId),
    name: file.name || (typeof data.name === 'string' ? data.name : ''),
    size: typeof file.size === 'number' ? file.size : numberOr(data.size, -1),
    etag: typeof data.etag === 'string' ? data.etag : '',
    s3KeyFlag: typeof data.s3KeyFlag === 'string' ? data.s3KeyFlag : '',
    parentId: typeof data.parentFileId === 'string' ? data.parentFileId : '',
    inSubdir: data.inSubdir === true
  }
}

/** 缺 etag / s3KeyFlag 时重新列一次分享，把文件信息补全（参考 share.go:175-185 的「找不到文件」提示） */
async function ensureDownloadMeta(
  ctx: NetdiskContext,
  ref: NetdiskItemRef,
  file: NetdiskFileRef
): Promise<DownloadMeta> {
  const meta = metaFromFile(file)
  if (!meta.fileId) throw new Error('123云盘文件信息缺失，请重新解析分享链接')
  if (meta.etag && meta.s3KeyFlag) return meta
  const shareKey = shareKeyOf(ref)
  if (!shareKey) throw new Error('无法识别 123 云盘分享 ID，请重新粘贴分享链接')
  const pwd = sharePwdOf(ref)
  let found: RawShareEntry | undefined
  if (meta.parentId) {
    const items = await fetchShareDir(ctx, shareKey, pwd, meta.parentId)
    for (const raw of items) {
      const entry = toRawShareEntry(raw, meta.parentId, '')
      if (entry && !entry.isDir && entry.id === meta.fileId) {
        found = entry
        break
      }
    }
  }
  if (!found) {
    const walked = await walkShare(ctx, shareKey, pwd)
    found = walked.entries.find((entry) => !entry.isDir && entry.id === meta.fileId)
  }
  if (!found) throw new Error('123云盘里找不到这个文件的信息，请重新解析分享链接')
  return {
    fileId: found.id,
    name: meta.name || found.name,
    size: meta.size >= 0 ? meta.size : found.size,
    etag: found.etag,
    s3KeyFlag: found.s3KeyFlag,
    parentId: found.parentId,
    inSubdir: found.relPath.includes('/')
  }
}

export const pan123Adapter: NetdiskAdapter = {
  provider: PROVIDER,
  label: '123云盘',
  loginUrl: 'https://www.123pan.com',
  needsLogin: true,

  async list(ref: NetdiskItemRef, ctx: NetdiskContext): Promise<NetdiskListResult> {
    if (ref.provider !== PROVIDER) throw new Error('不是 123 云盘分享链接')
    const shareKey = shareKeyOf(ref)
    if (!shareKey) throw new Error('无法识别 123 云盘分享 ID，请重新粘贴分享链接')
    const pwd = sharePwdOf(ref)
    const walked = await walkShare(ctx, shareKey, pwd)
    if (walked.fileLimitHit) {
      ctx.note?.(
        '该 123 云盘分享文件超过 ' +
          MAX_LIST_FILES +
          ' 个，最多只列出前 ' +
          MAX_LIST_FILES +
          ' 个文件（其余文件请在浏览器里分批下载）'
      )
    } else if (walked.otherLimitHit) {
      ctx.note?.('该 123 云盘分享目录过多或层级过深，只列出了部分文件（其余文件请在浏览器里分批下载）')
    }
    return {
      title: shareTitle(walked.rootCount, walked.rootFirst),
      files: walked.entries.filter((entry) => !entry.isDir).map((entry) => toNetdiskFile(entry, shareKey, pwd))
    }
  },

  async resolve(
    ref: NetdiskItemRef,
    file: NetdiskFileRef,
    ctx: NetdiskContext
  ): Promise<NetdiskResolveResult> {
    if (ref.provider !== PROVIDER) throw new Error('不是 123 云盘分享链接')
    const token = tokenOf(ref, file)
    if (!token) throw new Error(NEED_LOGIN_MESSAGE)
    const shareKey = shareKeyOf(ref)
    if (!shareKey) throw new Error('无法识别 123 云盘分享 ID，请重新粘贴分享链接')
    const pwd = sharePwdOf(ref)
    const meta = await ensureDownloadMeta(ctx, ref, file)
    ctx.note?.('正在获取 123 云盘下载地址…')

    let wrapped: string
    try {
      wrapped = await shareDownloadUrl(ctx, token, shareKey, pwd, meta)
    } catch (error) {
      if (error instanceof Pan123CodeError && error.code === CODE_NO_TRAFFIC) {
        // 分享者的提取流量不足：临时转存到本人网盘再按「下载自己的文件」下载（参考 download.go:88-98）
        ctx.note?.('分享者的提取流量不够，正在临时转存到你的网盘…')
        const cacheKey = [token, shareKey, meta.fileId, meta.etag].join('|')
        let temp = transferCache.get(cacheKey)
        if (!temp) {
          temp = await transferToCloud(ctx, token, shareKey, pwd, meta)
          transferCache.set(cacheKey, temp)
        }
        try {
          wrapped = await ownDownloadUrl(ctx, token, { ...meta, ...temp })
        } catch (ownError) {
          // 缓存的临时文件可能已被用户删掉，下次重新转存
          transferCache.delete(cacheKey)
          throw ownError
        }
      } else {
        throw error
      }
    }

    const url = unwrapDownloadParams(wrapped)
    if (!/^https?:\/\//i.test(url)) throw new Error('123云盘返回的下载地址无效，请稍后重试')
    ctx.note?.('已获取 123 云盘下载地址')
    return {
      url,
      headers: downloadHeaders(url),
      filename: meta.name || file.name || '123pan-file',
      size: meta.size >= 0 ? meta.size : undefined
    }
  }
}

// ---------------------------------------------------------------------------
// 实现说明（移植自 link-downloader 2.7.0）
// ---------------------------------------------------------------------------
// 已实现能力：
// 1. list()：匿名列出 123 云盘分享（/share/get），自动递归子目录、按 Page 翻页；
//    提取码随请求传递，5103 转成中文「提取码错误/需要提取码」；跳过 .part/.aria2 等临时文件；
//    超过 500 个文件截断并通过 ctx.note 提示，另外限制目录数/层级/翻页数防止超大分享刷爆内存。
// 2. resolve()：用登录令牌调用 /share/download/info 获取下载地址，解析 URL 里 base64(params) 一层
//    包装（download.go:175-193），返回带 UA/Referer 的直链；检查 401（登录过期）、5113（提取流量不足）、
//    404/删除/会员等错误并给出中文提示。
// 3. 临时转存：分享者提取流量不足（5113）时，把文件转存到本人网盘的「PanDL临时转存（可删除）」目录，
//    再按「下载自己的文件」取直链（download.go:75-99、transfer.go）；同一进程内缓存临时文件避免重复转存。
// 4. 登录：startPan123Login / pollPan123Login / loginPan123WithToken（123 App 扫码 + 微信扫码换取令牌）；
//    setPan123Token / getPan123Token 供应用登录成功后注入令牌（resolve 也接受 file.data.token、ref.extra.token）。
// 5. sweepPan123TempFiles：清理临时转存目录里超过 2 小时的文件（对应 transfer.go 的 Sweep）。
//
// 已知限制：
// - 123 的下载接口只认扫码登录 API 拿到的 Bearer 令牌，浏览器 Cookie 换不到令牌；未扫码登录（或应用没有
//   调用 setPan123Token）时 resolve 直接抛「需要登录」，这是预期行为。
// - NetdiskResolveResult 没有 data 字段，临时转存得到的文件 ID 无法持久化到任务里，只能在当前进程内复用；
//   进程重启后重试会重新转存。下载结束后也没有回调清理临时文件，需要定期调用 sweepPan123TempFiles（2 小时）。
// - 适配器只解开下载地址里 params(base64) 这一层；若 123 的地址还要再 302 一次，交给下载引擎（Electron net）
//   跟随跳转。resolve 里不会为了拿跳转地址去 GET 整个文件。
// - 没有实现 MD5 校验（适配器接口没有校验字段）；5113 转存、微信扫码、扫码登录接口均按 Go 2.7.0 源码移植，
//   未在真实账号上验证，123 改接口后需要同步调整字段名（尤其是 Next/InfoList/DownloadURL 的大小写）。
// - fileId 理论上可能超过 JS 安全整数范围；当前按 number（<=15 位）或字符串透传，超公众号会保留字符串。
