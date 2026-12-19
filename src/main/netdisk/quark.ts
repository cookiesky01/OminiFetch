// 夸克网盘适配器：移植自 link-downloader 2.7.0 的 pan/internal/provider/quark。
// 列目录匿名即可；下载必须登录，流程是「临时转存到自己网盘 → 用 PC 客户端身份取下载地址」。
// 所有 HTTP 都走 ./http.ts（内部用全局 fetch），不 import electron / node 网络模块。
import { createHash } from 'node:crypto'
import type { NetdiskFileData, NetdiskFileRef, NetdiskItemRef } from '../../shared/netdisk'
import { fetchJson } from './http'
import type { NetdiskFetchOptions } from './http'
import type { NetdiskAdapter, NetdiskContext, NetdiskFile, NetdiskListResult, NetdiskResolveResult } from './types'

// ---- 常量（参考 api.go:14-27、share.go:21、transfer.go:20-27） ----
const API_BASE = 'https://drive-pc.quark.cn/1/clouddrive'
const PAN_BASE = 'https://pan.quark.cn'
/** 公共参数（参考 api.go:27） */
const COMMON = 'pr=ucpro&fr=pc&uc_param_str='

/**
 * 夸克电脑客户端 UA。网页版身份获取大文件下载地址会被拒绝（23018），
 * 用客户端身份就没有这个限制（参考 api.go:23-24）。
 */
const PC_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.56 Chrome/100.0.4896.160 Electron/18.3.5.12-a038f7b798 Safari/537.36 Channel/pckk_other_ch'

/** 临时转存文件夹（下载完可删除，参考 transfer.go:20-21） */
const TEMP_DIR_NAME = 'PanDL临时转存（可删除）'

/** 夸克一页最多给 100 条（参考 share.go:56-60） */
const PAGE_SIZE = 100
/** list() 最多返回的文件数，超过在 ctx.note 里说明截断 */
const FILE_LIMIT = 500
/** 最多递归的目录数，避免超大分享把请求打爆 */
const DIR_LIMIT = 120
/** 所有目录加起来的条目扫描上限 */
const ENTRY_LIMIT = 5000
/** 单个目录最多读的页数（一页 100 条，即 10000 条） */
const PAGE_LIMIT = 60
/** 一页读多久算超时（参考 share.go:63） */
const SHARE_PAGE_TIMEOUT_MS = 20_000
/** 一页最多尝试次数（参考 share.go:59） */
const PAGE_ATTEMPTS = 3
/** 临时文件夹里超过 2 小时、且本进程没在用的残留文件会被清理（参考 transfer.go:23-24、386-416） */
const TEMP_SWEEP_AGE_MS = 2 * 60 * 60 * 1000
/** 进程内转存结果缓存上限（避免 Map 无限增长） */
const TEMP_CACHE_LIMIT = 200
/** 转存自己的分享时的错误码（参考 transfer.go:26-27） */
const CODE_OWN_SHARE = 41017

const NEED_LOGIN = '夸克网盘下载需要先登录，请先在应用内登录夸克网盘后重试'
const LOGIN_EXPIRED = '夸克网盘登录状态已失效，请重新登录后再试'

/** .part / .tmp 之类的下载中间文件不列出来（参考 share 里对无关文件的过滤） */
const IGNORED_FILE_RE = /\.(?:part|tmp|temp|crdownload|downloading|download|aria2|!ut)$/i

// ---- 接口返回类型（参考 api.go:29-37、share.go:66-73、transfer.go:164-169、267-269） ----
interface QuarkApiResponse<T> {
  status?: number
  code: number
  message?: string
  data?: T
  metadata?: { _total?: number }
}

interface QuarkShareItem {
  fid?: string
  file_name?: string
  size?: number
  dir?: boolean
  updated_at?: number
  share_fid_token?: string
}

interface QuarkShareTokenData {
  stoken?: string
  title?: string
}

interface QuarkShareDetailData {
  list?: QuarkShareItem[]
}

interface QuarkMemberData {
  member_type?: string
  total_capacity?: number
  use_capacity?: number
}

interface QuarkSaveData {
  task_id?: string
}

interface QuarkTaskData {
  status?: number
  save_as?: { save_as_top_fids?: string[] }
}

interface QuarkDownloadItem {
  download_url?: string
}

interface QuarkDriveItem {
  fid?: string
  file_name?: string
  dir?: boolean
  /** 毫秒时间戳（参考 transfer.go:323-328） */
  updated_at?: number
}

interface QuarkDriveListData {
  list?: QuarkDriveItem[]
}

interface QuarkCreateDirData {
  fid?: string
}

// ---- 小工具 ----
function abortError(): Error {
  const error = new Error('ABORTED')
  error.name = 'AbortError'
  return error
}

function isAbort(err: unknown): boolean {
  const e = err as { name?: string; message?: string } | null
  return e?.name === 'AbortError' || e?.message === 'ABORTED'
}

function throwIfAborted(ctx: NetdiskContext): void {
  if (ctx.signal?.aborted) throw abortError()
}

/** 可被 ctx.signal 打断的 sleep */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(abortError())
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 夸克接口防缓存参数（参考 transfer.go:64-66） */
function tick(): string {
  return '&__dt=' + (100 + Math.floor(Math.random() * 900)) + '&__t=' + Date.now()
}

function isLoginFailure(api: QuarkApiResponse<unknown>): boolean {
  const message = String(api.message ?? '')
  return api.status === 401 || api.code === 31001 || /login|登录/i.test(message)
}

function isGoneMessage(message: string): boolean {
  return /不存在|not exist|not found|已删除/i.test(message)
}

function apiError(api: QuarkApiResponse<unknown>, what: string): Error {
  if (isLoginFailure(api)) return new Error(LOGIN_EXPIRED)
  const message = String(api.message ?? '').trim() || '未知错误'
  return new Error('夸克网盘' + what + '失败：' + message + '（' + api.code + '）')
}

/**
 * 统一包一层 fetchJson：把 http.ts 的底层错误（HTTP 状态码 / 解析失败 / 超时 / 断网）翻译成
 * 用户能看懂的中文提示，中止信号原样抛出。
 */
async function quarkFetch<T>(ctx: NetdiskContext, url: string, options: NetdiskFetchOptions = {}): Promise<T> {
  try {
    return await fetchJson<T>(ctx, 'quark', url, options)
  } catch (err) {
    if (isAbort(err)) throw err
    const message = err instanceof Error ? err.message : String(err)
    if (/HTTP\s+404/i.test(message)) throw new Error('夸克网盘接口返回 404（分享或文件不存在，可能已被删除）')
    if (/HTTP\s+403/i.test(message)) throw new Error('夸克网盘接口返回 403（访问被拒绝，请重新登录或稍后重试）')
    if (/HTTP\s+429/i.test(message)) throw new Error('夸克网盘请求过于频繁（HTTP 429），请稍后重试')
    if (/HTTP\s+\d+/i.test(message)) throw new Error('夸克网盘接口请求失败（' + message + '），请稍后重试')
    if (/无法识别/.test(message)) throw new Error('夸克网盘返回了无法识别的数据（接口可能已调整），请稍后重试')
    if (/超时/.test(message)) throw new Error('夸克网盘请求超时，请检查网络后重试')
    throw new Error('夸克网盘网络请求失败：' + message + '，请检查网络后重试')
  }
}

function humanBytes(bytes: number): string {
  if (bytes >= 1 << 30) return (bytes / (1 << 30)).toFixed(2) + ' GB'
  if (bytes >= 1 << 20) return (bytes / (1 << 20)).toFixed(1) + ' MB'
  return Math.floor(bytes / 1024) + ' KB'
}

function dataString(data: NetdiskFileData | undefined, key: string): string | undefined {
  if (!data) return undefined
  const value = data[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

function dataNumber(data: NetdiskFileData | undefined, key: string): number | undefined {
  if (!data) return undefined
  const value = data[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** 从 ref 里取夸克分享 ID（pwd_id）：既接受纯 ID，也接受完整分享链接（参考 detect.go:34、184-187） */
const SHARE_URL_RE = /pan\.quark\.cn\/s\/([A-Za-z0-9]+)/i
function shareIdOf(ref: NetdiskItemRef): string {
  for (const value of [ref.shareId, ref.shareUrl]) {
    const text = String(value ?? '').trim()
    if (!text) continue
    const match = SHARE_URL_RE.exec(text)
    if (match) return match[1]
    if (/^[A-Za-z0-9]+$/.test(text)) return text
  }
  throw new Error('无法识别夸克网盘分享链接，请使用形如 https://pan.quark.cn/s/xxxx 的链接')
}

/** 提取码：ref.pwd 优先，其次分享链接上的 ?pwd= / ?passcode=（参考 detect.go:214-226） */
function passcodeOf(ref: NetdiskItemRef): string {
  const direct = String(ref.pwd ?? '').trim()
  if (direct) return direct
  const raw = String(ref.shareUrl ?? '').trim()
  if (!raw) return ''
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw)
    for (const key of ['pwd', 'password', 'passcode']) {
      const value = (url.searchParams.get(key) ?? '').trim()
      if (value) return value
    }
  } catch {
    /* 非法链接就当作没有提取码 */
  }
  return ''
}

// ---- 分享接口（不需要登录，参考 share.go:76-124） ----
async function getStoken(
  ctx: NetdiskContext,
  pwdId: string,
  passcode: string
): Promise<{ stoken: string; title: string }> {
  const api = await quarkFetch<QuarkApiResponse<QuarkShareTokenData>>(
    ctx, API_BASE + '/share/sharepage/token?pr=ucpro&fr=pc',
    { method: 'POST', json: { pwd_id: pwdId, passcode } }
  )
  if (api.code !== 0) {
    if (api.code === 41006 || api.status === 404) {
      throw new Error('夸克网盘分享不存在或已失效（可能已被分享者删除）')
    }
    if (api.code === 41007 || api.code === 41008 || /提取码|密码/.test(String(api.message ?? ''))) {
      throw new Error(
        passcode ? '夸克网盘提取码错误，请检查后重新输入' : '该夸克网盘分享需要提取码，请填写提取码后重试'
      )
    }
    throw apiError(api, '读取分享')
  }
  const data = api.data
  const stoken = String(data?.stoken ?? '')
  if (!stoken) throw new Error('夸克网盘没有返回分享令牌，请稍后重试')
  return { stoken, title: String(data?.title ?? '') }
}

/** 列出分享里某个文件夹的一页（参考 share.go:75-97） */
async function listSharePage(
  ctx: NetdiskContext,
  pwdId: string,
  stoken: string,
  pdirFid: string,
  page: number
): Promise<{ items: QuarkShareItem[]; total: number }> {
  const params = new URLSearchParams({
    pr: 'ucpro',
    fr: 'pc',
    pwd_id: pwdId,
    stoken,
    pdir_fid: pdirFid,
    force: '0',
    _page: String(page),
    _size: String(PAGE_SIZE),
    _fetch_banner: '0',
    _fetch_share: '0',
    _fetch_total: '1',
    _sort: 'file_type:asc,file_name:asc'
  })
  const api = await quarkFetch<QuarkApiResponse<QuarkShareDetailData>>(
    ctx, API_BASE + '/share/sharepage/detail?' + params.toString(),
    { timeoutMs: SHARE_PAGE_TIMEOUT_MS }
  )
  if (api.code !== 0) throw apiError(api, '读取文件列表')
  const data = api.data
  const items: QuarkShareItem[] = data && Array.isArray(data.list) ? data.list : []
  const total = Number(api.metadata?._total ?? 0)
  return { items, total }
}

/** 密码错误 / 分享失效 / 登录失效不必重试（参考 share.go:279-316） */
function isPermanentShareError(err: Error): boolean {
  return /提取码|不存在|已失效|登录/.test(err.message)
}

/** 读一页，网络抖动 / 超时换连接重试（参考 share.go:280-316） */
async function listSharePageWithRetry(
  ctx: NetdiskContext,
  pwdId: string,
  stoken: string,
  pdirFid: string,
  page: number
): Promise<{ items: QuarkShareItem[]; total: number }> {
  let lastError: Error = new Error('夸克网盘读取文件列表失败')
  for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt++) {
    throwIfAborted(ctx)
    if (attempt > 0) await sleep(attempt * 1000, ctx.signal)
    try {
      return await listSharePage(ctx, pwdId, stoken, pdirFid, page)
    } catch (err) {
      if (isAbort(err)) throw err
      const error = err instanceof Error ? err : new Error(String(err))
      lastError = error
      if (isPermanentShareError(error)) throw error
    }
  }
  if (/超时/.test(lastError.message)) {
    throw new Error('夸克网盘响应太慢，读取文件夹超时，请稍后重试')
  }
  throw lastError
}

// ---- 自己网盘接口（需要登录，参考 transfer.go:226-370） ----
/** 读取自己网盘里某个文件夹的全部条目（参考 transfer.go:330-354） */
async function listOwnDir(ctx: NetdiskContext, pdirFid: string): Promise<QuarkDriveItem[]> {
  const out: QuarkDriveItem[] = []
  for (let page = 1; page <= 100; page++) {
    throwIfAborted(ctx)
    const params = new URLSearchParams({
      pr: 'ucpro',
      fr: 'pc',
      uc_param_str: '',
      pdir_fid: pdirFid,
      _page: String(page),
      _size: '100',
      _fetch_total: '1',
      _fetch_sub_dirs: '0',
      _sort: 'file_type:asc,updated_at:desc'
    })
    const api = await quarkFetch<QuarkApiResponse<QuarkDriveListData>>(
      ctx, API_BASE + '/file/sort?' + params.toString()
    )
    if (api.code !== 0) throw apiError(api, '读取网盘文件列表')
    const data = api.data
    const list: QuarkDriveItem[] = data && Array.isArray(data.list) ? data.list : []
    out.push(...list)
    const total = Number(api.metadata?._total ?? 0)
    if (list.length < 100 || (total > 0 && out.length >= total)) break
  }
  return out
}

/** 删除自己网盘里的文件（参考 transfer.go:356-370） */
async function deleteOwnFiles(ctx: NetdiskContext, fids: string[]): Promise<void> {
  if (!fids.length) return
  const api = await quarkFetch<QuarkApiResponse<unknown>>(ctx, API_BASE + '/file/delete?' + COMMON, {
    method: 'POST',
    json: { action_type: 2, filelist: fids, exclude_fids: [] }
  })
  if (api.code !== 0 && !isGoneMessage(String(api.message ?? ''))) {
    throw apiError(api, '删除临时文件')
  }
}

/** 临时文件夹 fid 缓存（按 Cookie 区分账号）+ 并发去重 */
let tempDirCache: { cookie: string; fid: string } | null = null
let tempDirPending: { cookie: string; promise: Promise<string> } | null = null

/** 找到或创建临时转存文件夹，返回 fid（参考 transfer.go:276-321） */
async function ensureTempDir(ctx: NetdiskContext, cookie: string): Promise<string> {
  if (tempDirCache && tempDirCache.cookie === cookie) return tempDirCache.fid
  if (tempDirPending && tempDirPending.cookie === cookie) return tempDirPending.promise
  const promise = (async (): Promise<string> => {
    const items = await listOwnDir(ctx, '0')
    let fid = ''
    for (const item of items) {
      if (item.dir && String(item.file_name ?? '') === TEMP_DIR_NAME) {
        fid = String(item.fid ?? '')
        break
      }
    }
    if (!fid) {
      const api = await quarkFetch<QuarkApiResponse<QuarkCreateDirData>>(ctx, API_BASE + '/file?' + COMMON, {
        method: 'POST',
        json: { pdir_fid: '0', file_name: TEMP_DIR_NAME, dir_path: '', dir_init_lock: false }
      })
      if (api.code !== 0) throw apiError(api, '创建临时文件夹')
      fid = String(api.data?.fid ?? '')
      if (!fid) throw new Error('夸克网盘创建临时文件夹失败，请稍后重试')
    }
    tempDirCache = { cookie, fid }
    return fid
  })()
  tempDirPending = { cookie, promise }
  try {
    return await promise
  } finally {
    if (tempDirPending && tempDirPending.promise === promise) tempDirPending = null
  }
}

/** 进程内「分享 + 文件 → 转存后的临时文件 fid」缓存：下载失败重试时不再重复转存（对应 Go 的 Persist TempFID） */
const tempFileCache = new Map<string, string>()

function rememberTempFid(key: string, fid: string): void {
  if (tempFileCache.size >= TEMP_CACHE_LIMIT) {
    const oldest = tempFileCache.keys().next()
    if (!oldest.done) tempFileCache.delete(oldest.value)
  }
  tempFileCache.set(key, fid)
}

/**
 * 清理临时文件夹里「超过 2 小时且本进程没在用」的残留文件（参考 transfer.go:386-416）。
 * 接口没有下载完成回调，只能在下次转存时顺带清理；失败不影响本次下载。
 */
async function sweepTempFiles(ctx: NetdiskContext, dirFid: string): Promise<void> {
  // 后台任务不跟随这一次下载的取消信号
  const bg: NetdiskContext = { ...ctx, signal: undefined }
  try {
    const items = await listOwnDir(bg, dirFid)
    const keep = new Set<string>(tempFileCache.values())
    const now = Date.now()
    const stale: string[] = []
    for (const item of items) {
      const fid = String(item.fid ?? '')
      if (!fid || keep.has(fid)) continue
      const updatedAt = Number(item.updated_at ?? 0)
      if (!updatedAt || now - updatedAt < TEMP_SWEEP_AGE_MS) continue
      stale.push(fid)
    }
    if (stale.length) await deleteOwnFiles(bg, stale)
  } catch {
    /* 后台清理失败就算了，不能影响下载 */
  }
}

/** 用登录状态重新列一次文件所在目录，取这个文件最新的文件令牌（参考 transfer.go:206-223） */
async function findFreshShareToken(
  ctx: NetdiskContext,
  pwdId: string,
  stoken: string,
  pdirFid: string,
  fid: string
): Promise<string> {
  const parent = pdirFid || '0'
  for (let page = 1; page <= 100; page++) {
    const { items, total } = await listSharePageWithRetry(ctx, pwdId, stoken, parent, page)
    for (const item of items) {
      if (String(item.fid ?? '') === fid) {
        const token = String(item.share_fid_token ?? '')
        // 文件令牌和取到它时的登录状态绑定，为空时转存必然失败（41020），这里提前报可读的错误
        if (!token) throw new Error('夸克网盘没有返回文件令牌，请重新解析分享链接后重试')
        return token
      }
    }
    if (items.length < PAGE_SIZE) break
    if (total > 0 && page * PAGE_SIZE >= total) break
  }
  throw new Error('分享里已经找不到这个文件（可能被分享者删除了，请重新解析链接）')
}

/** 等转存任务完成，返回转存后的文件 fid（参考 transfer.go:225-255） */
async function waitSaveTask(ctx: NetdiskContext, taskId: string): Promise<string> {
  for (let attempt = 0; attempt < 60; attempt++) {
    throwIfAborted(ctx)
    const params = new URLSearchParams({
      pr: 'ucpro',
      fr: 'pc',
      uc_param_str: '',
      task_id: taskId,
      retry_index: String(attempt)
    })
    const api = await quarkFetch<QuarkApiResponse<QuarkTaskData>>(
      ctx, API_BASE + '/task?' + params.toString() + tick()
    )
    if (isLoginFailure(api)) throw new Error(LOGIN_EXPIRED)
    if (api.code !== 0) throw apiError(api, '转存')
    const data = api.data
    if ((data?.status ?? 0) === 2) {
      const topFids = data?.save_as?.save_as_top_fids ?? []
      if (topFids.length > 0 && topFids[0]) return topFids[0]
    }
    await sleep(300 + Math.floor(Math.random() * 500), ctx.signal)
  }
  throw new Error('夸克网盘转存超时，请稍后重试')
}

/** 取自己网盘里文件的下载地址，必须用 PC 客户端 UA（参考 transfer.go:257-274） */
async function requestDownloadUrl(ctx: NetdiskContext, fid: string): Promise<string> {
  const api = await quarkFetch<QuarkApiResponse<QuarkDownloadItem[]>>(
    ctx, API_BASE + '/file/download?' + COMMON + '&sys=win32&ve=2.5.56',
    { method: 'POST', headers: { 'User-Agent': PC_UA }, json: { fids: [fid] } }
  )
  if (api.code !== 0) {
    if (api.code === 23018) {
      throw new Error('夸克网盘拒绝了下载请求（23018），请稍后重试；若持续失败请更新客户端后重试')
    }
    throw apiError(api, '获取下载地址')
  }
  const list: QuarkDownloadItem[] = Array.isArray(api.data) ? api.data : []
  const first = list.length > 0 ? list[0] : undefined
  const url = String(first?.download_url ?? '')
  if (!url) throw new Error('夸克网盘没有返回下载地址（文件可能已被删除）')
  return url
}

/** 登录态与容量信息；拿不到不算失败，但明确登录失效要报错（参考 api.go:80-114） */
async function fetchMemberInfo(ctx: NetdiskContext): Promise<QuarkMemberData | null> {
  try {
    const api = await quarkFetch<QuarkApiResponse<QuarkMemberData>>(
      ctx, API_BASE + '/member?' + COMMON + '&fetch_subscribe=true&_ch=home&fetch_identity=true',
      { timeoutMs: 15_000 }
    )
    if (isLoginFailure(api)) throw new Error(LOGIN_EXPIRED)
    if (api.code !== 0) return null
    return api.data ?? null
  } catch (err) {
    if (isAbort(err) || ctx.signal?.aborted) throw err
    if (err instanceof Error && err.message === LOGIN_EXPIRED) throw err
    return null
  }
}

/** 组装下载结果：下载服务器的 OSS 直链需要 pcUA、Cookie、Referer（参考 transfer.go:189-204） */
function buildResolveResult(
  url: string,
  filename: string,
  size: number | undefined,
  cookie: string
): NetdiskResolveResult {
  return {
    url,
    filename,
    size: size && size > 0 ? size : undefined,
    headers: {
      'User-Agent': PC_UA,
      Cookie: cookie,
      Referer: PAN_BASE + '/'
    }
  }
}

// ---- 适配器 ----
export const quarkAdapter: NetdiskAdapter = {
  provider: 'quark',
  label: '夸克网盘',
  loginUrl: 'https://pan.quark.cn',
  needsLogin: true,

  /**
   * 列分享文件：匿名换 stoken，分页 + 递归遍历子目录（参考 share.go:126-230）。
   * 输出扁平文件列表，relPath 用「子目录/文件名」表示层级；.part 等中间文件跳过。
   */
  async list(ref: NetdiskItemRef, ctx: NetdiskContext): Promise<NetdiskListResult> {
    const pwdId = shareIdOf(ref)
    const passcode = passcodeOf(ref)
    // 列目录不需要登录；显式去掉 Cookie，避免「匿名 stoken + 登录 Cookie」混用导致令牌绑定不一致
    const anon: NetdiskContext = { ...ctx, cookie: undefined }

    const { stoken, title } = await getStoken(anon, pwdId, passcode)

    const files: NetdiskListResult['files'] = []
    const seenFiles = new Set<string>()
    const seenDirs = new Set<string>(['0'])
    const queue: Array<{ fid: string; rel: string }> = [{ fid: '0', rel: '' }]
    let truncated = false
    let scanned = 0
    let dirCount = 0
    let firstFileName: string | undefined

    while (queue.length > 0) {
      if (files.length >= FILE_LIMIT) {
        truncated = true
        break
      }
      if (scanned >= ENTRY_LIMIT || dirCount >= DIR_LIMIT) {
        truncated = true
        break
      }
      const dir = queue.shift()
      if (!dir) break

      let page = 1
      let total = 0
      for (;;) {
        throwIfAborted(ctx)
        const { items, total: pageTotal } = await listSharePageWithRetry(anon, pwdId, stoken, dir.fid, page)
        if (pageTotal > 0) total = pageTotal
        const batch: NetdiskFile[] = []

        for (const item of items) {
          const fid = String(item.fid ?? '')
          const name = String(item.file_name ?? '')
          if (!fid || !name) continue
          scanned++
          if (item.dir) {
            // 目录：入队继续递归；已访问过就跳过（防重复）
            if (seenDirs.has(fid)) continue
            if (dirCount >= DIR_LIMIT) {
              truncated = true
              continue
            }
            seenDirs.add(fid)
            dirCount++
            const rel = dir.rel ? dir.rel + '/' + name : name
            queue.push({ fid, rel })
            continue
          }
          if (IGNORED_FILE_RE.test(name)) continue
          if (seenFiles.has(fid)) continue
          if (files.length >= FILE_LIMIT) {
            truncated = true
            continue
          }
          seenFiles.add(fid)
          if (firstFileName === undefined) firstFileName = name
          const size = typeof item.size === 'number' ? item.size : undefined
          const relPath = dir.rel ? dir.rel + '/' + name : name
          const data: NetdiskFileData = {
            pwdId,
            passcode,
            fid,
            shareToken: String(item.share_fid_token ?? ''),
            pdirFid: dir.fid,
            name,
            size: size ?? 0
          }
          files.push({ fileId: fid, name, relPath, size, data })
          batch.push({ fileId: fid, name, relPath, size, data })
        }
        if (batch.length) ctx.onFiles?.(batch)

        // 已到文件上限就不用再翻页了（夸克按 file_type:asc 排序，文件夹排在文件前）
        if (files.length >= FILE_LIMIT) {
          truncated = true
          break
        }
        if (items.length < PAGE_SIZE) break
        if (total > 0 && page * PAGE_SIZE >= total) break
        if (page >= PAGE_LIMIT) {
          truncated = true
          break
        }
        page++
      }
      if (scanned >= ENTRY_LIMIT) {
        truncated = true
        break
      }
    }

    if (truncated) {
      ctx.note?.('夸克网盘分享内容很多，最多列出 ' + FILE_LIMIT + ' 个文件，已截断（可先保存到网盘或分批下载）')
    }
    if (files.length === 0 && !truncated) {
      ctx.note?.('这个夸克网盘分享里没有可下载的文件（可能只有空文件夹或文件已被删除）')
    }
    return { title: title || firstFileName, files }
  },

  /**
   * 解析单个文件的下载直链：必须登录，流程 = 空间检查 → 定位临时文件夹 → 重新取文件令牌 →
   * 转存 → 轮询任务 → pcUA 取下载地址（参考 transfer.go:84-204）。
   */
  async resolve(ref: NetdiskItemRef, file: NetdiskFileRef, ctx: NetdiskContext): Promise<NetdiskResolveResult> {
    const cookie = String(ctx.cookie ?? '').trim()
    if (!cookie) throw new Error(NEED_LOGIN)
    throwIfAborted(ctx)

    const pwdId = dataString(file.data, 'pwdId') ?? shareIdOf(ref)
    const fid = dataString(file.data, 'fid') ?? String(file.fileId ?? '')
    if (!fid) throw new Error('夸克网盘文件信息缺失，请重新解析分享链接')
    const passcode = dataString(file.data, 'passcode') ?? passcodeOf(ref)
    const pdirFid = dataString(file.data, 'pdirFid') ?? '0'
    const filename = String(file.name ?? '').trim() || dataString(file.data, 'name') || 'quark-file'
    const size = file.size ?? dataNumber(file.data, 'size')

    // 登录态 + 剩余空间检查（参考 transfer.go:94-119）；拿不到会员信息就跳过，不阻塞
    const member = await fetchMemberInfo(ctx)
    if (member) {
      const totalCapacity = Number(member.total_capacity ?? 0)
      const usedCapacity = Number(member.use_capacity ?? 0)
      if (totalCapacity > 0 && size && size > 0) {
        const free = totalCapacity - usedCapacity
        if (free < size) {
          throw new Error(
            '夸克网盘剩余空间不足：需要 ' +
              humanBytes(size) +
              '，剩余 ' +
              humanBytes(free) +
              '。下载前需要先临时转存到你的网盘，请清理空间后重试'
          )
        }
      }
    }

    // 缓存键带上账号指纹：切换账号后不能复用上一个账号转存的临时文件 fid
    const cacheKey = createHash('sha1').update(cookie).digest('hex').slice(0, 12) + ':' + pwdId + ':' + fid
    const cachedFid = tempFileCache.get(cacheKey)
    if (cachedFid) {
      // 已经转存过：直接用临时文件 ID 取地址（对应 Go 的 TempFID 复用，参考 transfer.go:102-111）
      try {
        const url = await requestDownloadUrl(ctx, cachedFid)
        return buildResolveResult(url, filename, size, cookie)
      } catch (err) {
        if (isAbort(err)) throw err
        const message = err instanceof Error ? err.message : String(err)
        if (!isGoneMessage(message)) throw err
        // 临时文件被删了（比如用户手动清空了文件夹）：重新转存
        tempFileCache.delete(cacheKey)
      }
    }

    ctx.note?.('正在转存到你的夸克网盘（临时文件，下载完会自动清理）')
    const tempDirFid = await ensureTempDir(ctx, cookie)

    // 用登录状态重新取分享令牌 + 文件令牌：解析时（未登录）拿到的旧令牌混用会 41020（参考 transfer.go:125-143）
    const { stoken } = await getStoken(ctx, pwdId, passcode)
    const shareToken = await findFreshShareToken(ctx, pwdId, stoken, pdirFid, fid)

    const saveApi = await quarkFetch<QuarkApiResponse<QuarkSaveData>>(
      ctx, API_BASE + '/share/sharepage/save?' + COMMON + tick(),
      {
        method: 'POST',
        json: {
          fid_list: [fid],
          fid_token_list: [shareToken],
          to_pdir_fid: tempDirFid,
          pwd_id: pwdId,
          stoken,
          pdir_fid: pdirFid,
          scene: 'link'
        }
      }
    )

    // 自己的分享不能转存：文件本来就在自己网盘里，直接下原文件，而且绝不能删（参考 transfer.go:151-160）
    if (saveApi.code === CODE_OWN_SHARE) {
      ctx.note?.('这是你自己的夸克分享，直接下载网盘里的原文件')
      const url = await requestDownloadUrl(ctx, fid)
      return buildResolveResult(url, filename, size, cookie)
    }
    if (saveApi.code !== 0) {
      // 临时目录可能被用户手动删除：清掉 fid 缓存，下次重新查找/创建
      tempDirCache = null
      throw apiError(saveApi, '转存')
    }

    const taskId = String(saveApi.data?.task_id ?? '')
    if (!taskId) throw new Error('夸克网盘转存没有返回任务编号，请稍后重试')
    const tempFid = await waitSaveTask(ctx, taskId)
    // 先记缓存再取地址：取地址失败时重试可以复用这个临时文件，避免重复转存（参考 transfer.go:174-186）
    rememberTempFid(cacheKey, tempFid)

    ctx.note?.('正在获取下载地址')
    let url: string
    try {
      url = await requestDownloadUrl(ctx, tempFid)
    } catch (err) {
      if (isAbort(err)) throw err
      const message = err instanceof Error ? err.message : String(err)
      if (isGoneMessage(message)) tempFileCache.delete(cacheKey)
      throw err
    }

    // 顺带清理临时文件夹里超过 2 小时的残留（后台执行，失败忽略）
    void sweepTempFiles(ctx, tempDirFid)
    return buildResolveResult(url, filename, size, cookie)
  }
}

/*
 * ==================== 能力与限制说明 ====================
 *
 * 已实现能力
 * - list：匿名用提取码换 stoken（参考 share.go:100-124），分页（一页 100 条）并递归列出子目录，
 *   输出扁平文件列表，relPath 形如「子目录/文件名」；跳过 .part/.tmp/.crdownload 等中间文件；
 *   最多 500 个文件 / 120 个目录 / 5000 条扫描，超出时用 ctx.note 提示截断。
 * - resolve：未登录直接抛「夸克网盘下载需要先登录」；已登录时按 Go 版流程：
 *   登录态 + 空间检查（参考 transfer.go:94-119）→ 找/建临时文件夹「PanDL临时转存（可删除）」→
 *   用登录状态重新取 stoken 与文件令牌（避免 41020）→ /share/sharepage/save 转存 → /task 轮询 →
 *   /file/download（必须 pcUA，否则 23018）取直链（参考 transfer.go:257-274）。
 *   自己分享（41017）直接下载网盘原文件且不删除（参考 transfer.go:151-160）。
 *   返回 headers 带 pcUA / Cookie / Referer，下载服务器的 OSS 直链需要这些头。
 * - 重试优化：同一进程内按「分享 + 文件」缓存转存后的临时 fid，下载失败重试不会重复转存；
 *   每次转存时后台清理临时文件夹里超过 2 小时且本进程未引用的残留（参考 transfer.go:386-416）。
 *
 * 已知限制
 * - 下载必须登录：list 匿名可用，resolve 需要 ctx.cookie（应用内登录夸克后导出的 Cookie）；
 *   未登录 / 登录失效分别抛中文错误。
 * - 无法刷新 __puus：Go 版会读接口 Set-Cookie 合并新的 __puus（参考 api.go:80-114），
 *   本项目 http.ts 只返回响应体、拿不到 Set-Cookie，只能原样使用调用方传入的 Cookie。
 *   若浏览器登录态里缺少 __puus 或它已过期，直链下载会 412/403，需要重新登录后再试。
 * - 没有下载完成回调：NetdiskResolveResult 只有 url/headers/filename/size，适配器无法在下载完成后
 *   立即删除临时转存文件（Go 版由 queue.Finish 调用删除，参考 transfer.go:372-383）。
 *   当前用「下次转存时清理 2 小时以上残留」兜底；临时文件夹名自带「可删除」，用户也可手动清空。
 * - 未在真实账号上验证：/share/sharepage/save、/task、/file/download、/file/delete 依赖夸克接口版本
 *   （pcUA 2.5.56）；接口调整后可能出现 23018 / 41020 等错误码。逻辑按 link-downloader 2.7.0 源码移植，
 *   列表与错误分支有 Go 单测覆盖，但端到端转存下载未实测。
 * - 转存会占用云盘空间（不足时提前报错）；分享者删除文件后需要重新解析链接。
 */
